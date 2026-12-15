import type { MqttClient } from 'mqtt';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { parseTopic, shared, wildcard } from '@pawfleet/protocol';
import type { RobotLive } from '@pawfleet/protocol/api';
import type { Config } from '../config.ts';
import { Rate, Reservoir } from '../lib/metrics.ts';
import { isCommandAck, isConfigReported, isEvent, isStatus, isTelemetry } from '../lib/validate.ts';
import { publishConfig, type CommandDispatcher } from '../commands/dispatcher.ts';
import { REDIS_KEYS } from '../lib/redisKeys.ts';
import { applyStatus, applyTelemetry, emptyLive } from './liveState.ts';
import { TelemetryWriter, type TelemetryRow } from './telemetryWriter.ts';

const SNAPSHOT_SUB_ID = 1;
/** 前端 15 秒沒消息顯示「失聯」，後端 60 秒沒消息判定離線 */
const SILENT_OFFLINE_MS = 60_000;

type Log = { info: (o: object | string, m?: string) => void; warn: (o: object | string, m?: string) => void; error: (o: object | string, m?: string) => void };

/**
 * 遙測接收服務：
 *   MQTT（shared subscription）→ 驗證 → 遙測批次寫入 TimescaleDB
 *                                      → 最新狀態放記憶體，每 250 ms 批次寫入 Redis 並廣播
 *   status／event／config/reported → 直接寫資料庫（低頻）
 *
 * 多個實例用同一個 shared subscription 群組時，遙測會被 broker 分攤到各實例；
 * 最新狀態以 Redis 為準，所以哪個實例收到都一樣。
 */
export class IngestService {
  readonly writer: TelemetryWriter;
  private readonly live = new Map<string, RobotLive>();
  private readonly dirty = new Set<string>();
  private readonly knownRobots = new Set<string>();
  private readonly registering = new Map<string, Promise<void>>();
  private stateTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;

  readonly counters = {
    received: 0,
    invalid: 0,
    telemetry: 0,
    staleTelemetry: 0,
    status: 0,
    events: 0,
    duplicateEvents: 0,
    configReported: 0,
    acks: 0,
  };
  /** 由 index.ts 接上；ingest 收到 ack 交給派送器處理 */
  dispatcher: CommandDispatcher | null = null;
  readonly msgRate = new Rate(10);
  /** 端到端延遲：機器人送出（ts）→ 後端收到，毫秒 */
  readonly latency = new Reservoir(10_000);

  constructor(
    private readonly cfg: Config,
    private readonly mqtt: MqttClient,
    private readonly db: pg.Pool,
    private readonly redis: Redis,
    private readonly log: Log,
  ) {
    this.writer = new TelemetryWriter((rows) => this.insertTelemetry(rows), cfg.ingest, (err) =>
      this.log.error({ err }, 'telemetry batch insert failed; will retry'),
    );
  }

  async start(): Promise<void> {
    const { rows } = await this.db.query<{ id: string }>('SELECT id FROM robots');
    rows.forEach((r) => this.knownRobots.add(r.id));

    // 從 Redis 還原上次的狀態，重啟後畫面不會一片空白
    const saved = await this.redis.hgetall(REDIS_KEYS.state);
    for (const [id, json] of Object.entries(saved)) this.live.set(id, JSON.parse(json) as RobotLive);

    this.mqtt.on('message', (topic, payload, packet) => {
      const subId = packet.properties?.subscriptionIdentifier;
      const fromSnapshot = Array.isArray(subId) ? subId.includes(SNAPSHOT_SUB_ID) : subId === SNAPSHOT_SUB_ID;
      // 快照訂閱只用來拿 retained；同時間的即時訊息會從 shared 訂閱再收到一次，這裡丟掉避免重複處理
      if (fromSnapshot && !packet.retain) return;
      void this.onMessage(topic, payload, packet.retain === true).catch((err) =>
        this.log.error({ err, topic }, 'ingest handler failed'),
      );
    });
    const g = this.cfg.mqtt.shareGroup;
    // 所有即時訊息走 shared subscription：多個實例時每則訊息只有一個實例處理
    await this.mqtt.subscribeAsync({
      [shared(g, wildcard.telemetry)]: { qos: 0 },
      [shared(g, wildcard.status)]: { qos: 1 },
      [shared(g, wildcard.event)]: { qos: 1 },
      [shared(g, wildcard.configReported)]: { qos: 1 },
      [shared(g, wildcard.cmdAck)]: { qos: 1 },
    });
    // MQTT 5 規定 shared subscription 不送 retained 訊息，所以啟動時另外用一般訂閱
    // 讀一次 retained 的上線狀態與參數快照，讀完就退訂
    const snapshotTopics = [wildcard.status, wildcard.configReported];
    await this.mqtt.subscribeAsync(snapshotTopics, {
      qos: 1,
      properties: { subscriptionIdentifier: SNAPSHOT_SUB_ID },
    });
    setTimeout(() => void this.mqtt.unsubscribeAsync(snapshotTopics).catch(() => {}), 3000);

    this.writer.start();
    this.stateTimer = setInterval(() => void this.flushState(), this.cfg.ingest.stateFlushMs);
    this.sweepTimer = setInterval(() => void this.sweepSilent().catch((err) => this.log.error({ err }, 'sweep failed')), 10_000);
    this.log.info({ robots: this.knownRobots.size }, 'ingest started');
  }

  private async onMessage(topic: string, payload: Buffer, retained: boolean): Promise<void> {
    const now = Date.now();
    this.counters.received++;
    this.msgRate.add(1, now);
    const t = parseTopic(topic);
    if (!t) return;

    let msg: unknown;
    try {
      msg = JSON.parse(payload.toString('utf8'));
    } catch {
      this.counters.invalid++;
      return;
    }
    // 防冒用：payload 裡的 robotId 必須與 topic 一致（topic 已由 broker ACL 綁定 clientId）
    if (typeof msg === 'object' && msg !== null && 'robotId' in msg && msg.robotId !== t.robotId) {
      this.counters.invalid++;
      return;
    }

    switch (t.kind) {
      case 'telemetry': {
        if (!isTelemetry(msg)) return void this.counters.invalid++;
        this.counters.telemetry++;
        this.latency.add(Math.max(0, now - msg.ts));
        const live = this.liveOf(t.robotId, now);
        if (!applyTelemetry(live, msg, now)) {
          this.counters.staleTelemetry++;
        } else {
          this.dirty.add(t.robotId);
        }
        // 舊資料仍然寫入資料庫（歷史是完整的），只是不更新「最新狀態」
        this.writer.push({ t: msg, receivedAt: now });
        return;
      }
      case 'status': {
        if (payload.length === 0) return; // 清除 retained 的空訊息
        if (!isStatus(msg)) return void this.counters.invalid++;
        this.counters.status++;
        await this.ensureRobot(t.robotId, msg.model, msg.firmware);
        applyStatus(this.liveOf(t.robotId, now), msg, now);
        this.dirty.add(t.robotId);
        await this.db.query(
          `UPDATE robots SET online = $2, last_seen_at = to_timestamp($3 / 1000.0),
             model = COALESCE($4, model), firmware = COALESCE($5, firmware)
           WHERE id = $1`,
          [t.robotId, msg.online, now, msg.model ?? null, msg.firmware ?? null],
        );
        // retained 訊息是「訂閱時的快照」，不是剛發生的上下線，不寫進歷史
        if (!retained) {
          await this.db.query(
            `INSERT INTO robot_connectivity (robot_id, ts, online, reason)
             VALUES ($1, to_timestamp($2 / 1000.0), $3, $4) ON CONFLICT DO NOTHING`,
            [t.robotId, now, msg.online, msg.reason],
          );
        }
        return;
      }
      case 'event': {
        if (!isEvent(msg)) return void this.counters.invalid++;
        await this.ensureRobot(t.robotId);
        // QoS 1 可能重複送達：以 eventId 去重，只有第一次寫入成功才廣播
        const r = await this.db.query(
          `INSERT INTO robot_events (event_id, robot_id, ts, type, severity, data, received_at)
           VALUES ($1, $2, to_timestamp($3 / 1000.0), $4, $5, $6, to_timestamp($7 / 1000.0))
           ON CONFLICT (event_id) DO NOTHING`,
          [msg.eventId, t.robotId, msg.ts, msg.type, msg.severity, msg.data ?? {}, now],
        );
        if (r.rowCount === 0) {
          this.counters.duplicateEvents++;
          return;
        }
        this.counters.events++;
        await this.redis.publish(REDIS_KEYS.eventsChannel, JSON.stringify(msg));
        return;
      }
      case 'configReported': {
        if (payload.length === 0) return;
        if (!isConfigReported(msg)) return void this.counters.invalid++;
        this.counters.configReported++;
        await this.ensureRobot(t.robotId);
        await this.db.query(
          `INSERT INTO robot_config (robot_id, reported_version, reported, reported_rejected, reported_at)
           VALUES ($1, $2, $3, $4, to_timestamp($5 / 1000.0))
           ON CONFLICT (robot_id) DO UPDATE SET
             reported_version = EXCLUDED.reported_version, reported = EXCLUDED.reported,
             reported_rejected = EXCLUDED.reported_rejected, reported_at = EXCLUDED.reported_at
           WHERE robot_config.reported_version <= EXCLUDED.reported_version`,
          [t.robotId, msg.version, msg.config, msg.rejected ?? [], msg.ts],
        );
        if (!retained) await publishConfig(this.db, this.redis, t.robotId);
        return;
      }
      case 'cmdAck': {
        if (!isCommandAck(msg)) return void this.counters.invalid++;
        this.counters.acks++;
        await this.dispatcher?.handleAck(t.robotId, msg);
        return;
      }
    }
  }

  private liveOf(id: string, now: number): RobotLive {
    let l = this.live.get(id);
    if (!l) {
      l = emptyLive(id, now);
      this.live.set(id, l);
    }
    return l;
  }

  /**
   * 第一次看到的機器人自動登記（開發與壓測方便）。
   * 正式環境機器人由管理介面先登記、發憑證才連得上 broker，這裡就只是保險。
   */
  private async ensureRobot(id: string, model?: string, firmware?: string): Promise<void> {
    if (this.knownRobots.has(id)) return;
    let p = this.registering.get(id);
    if (!p) {
      p = this.db
        .query(
          `INSERT INTO robots (id, name, model, firmware) VALUES ($1, $1, $2, $3) ON CONFLICT (id) DO NOTHING`,
          [id, model ?? null, firmware ?? null],
        )
        .then(() => {
          this.knownRobots.add(id);
          this.log.info({ robotId: id }, 'robot auto-registered');
        })
        .finally(() => this.registering.delete(id));
      this.registering.set(id, p);
    }
    await p;
  }

  /** 一次 INSERT 寫一整批：unnest 把陣列參數展開成多列 */
  private async insertTelemetry(rows: TelemetryRow[]): Promise<void> {
    const cols = {
      ts: [] as number[], id: [] as string[], seq: [] as number[], x: [] as number[], y: [] as number[],
      heading: [] as number[], battery: [] as number[], speed: [] as number[], state: [] as string[],
      mission: [] as (string | null)[], recv: [] as number[],
    };
    for (const { t, receivedAt } of rows) {
      cols.ts.push(t.ts / 1000);
      cols.id.push(t.robotId);
      cols.seq.push(t.seq);
      cols.x.push(t.pos.x);
      cols.y.push(t.pos.y);
      cols.heading.push(t.heading);
      cols.battery.push(t.battery);
      cols.speed.push(t.speed);
      cols.state.push(t.state);
      cols.mission.push(t.missionId ?? null);
      cols.recv.push(receivedAt / 1000);
    }
    await this.db.query(
      `INSERT INTO telemetry (ts, robot_id, seq, x, y, heading, battery, speed, state, mission_id, received_at)
       SELECT to_timestamp(ts), id, seq, x, y, heading, battery, speed, state, mission, to_timestamp(recv)
       FROM unnest($1::float8[], $2::text[], $3::bigint[], $4::real[], $5::real[], $6::real[],
                   $7::real[], $8::real[], $9::text[], $10::text[], $11::float8[])
            AS u(ts, id, seq, x, y, heading, battery, speed, state, mission, recv)`,
      [cols.ts, cols.id, cols.seq, cols.x, cols.y, cols.heading, cols.battery, cols.speed, cols.state, cols.mission, cols.recv],
    );
  }

  /** 把有變動的狀態批次寫進 Redis，並廣播給所有 API 實例的 WebSocket hub */
  private async flushState(): Promise<void> {
    if (this.dirty.size === 0) return;
    const changed: RobotLive[] = [];
    for (const id of this.dirty) {
      const l = this.live.get(id);
      if (l) changed.push(l);
    }
    this.dirty.clear();
    const fields: string[] = [];
    for (const l of changed) fields.push(l.id, JSON.stringify(l));
    try {
      await this.redis
        .multi()
        .hset(REDIS_KEYS.state, ...fields)
        .publish(REDIS_KEYS.stateChannel, JSON.stringify(changed))
        .exec();
    } catch (err) {
      changed.forEach((l) => this.dirty.add(l.id));
      this.log.error({ err }, 'redis state flush failed');
    }
  }

  /**
   * Last Will 的漏網之魚：broker 本身當掉或重啟失去 session 時，不會有人送出 Last Will，
   * 機器狗會一直顯示「在線」。超過 SILENT_OFFLINE_MS 沒有任何訊息就由後端判定離線。
   */
  private async sweepSilent(now = Date.now()): Promise<void> {
    const silent: string[] = [];
    for (const l of this.live.values()) {
      if (l.online && now - l.lastSeen > SILENT_OFFLINE_MS) {
        l.online = false;
        l.speed = 0;
        this.dirty.add(l.id);
        silent.push(l.id);
      }
    }
    if (silent.length === 0) return;
    this.log.info({ robots: silent }, 'marked offline after silence');
    await this.db.query(`UPDATE robots SET online = false WHERE id = ANY($1)`, [silent]);
    await this.db.query(
      `INSERT INTO robot_connectivity (robot_id, ts, online, reason)
       SELECT id, now(), false, 'timeout' FROM unnest($1::text[]) AS id ON CONFLICT DO NOTHING`,
      [silent],
    );
  }

  metrics() {
    return {
      counters: { ...this.counters },
      messagesPerSec: this.msgRate.perSecond(),
      latencyMs: { ...this.latency.percentiles([50, 95, 99]), samples: this.latency.count },
      writer: { ...this.writer.stats },
      trackedRobots: this.live.size,
    };
  }

  async stop(): Promise<void> {
    if (this.stateTimer) clearInterval(this.stateTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    await this.flushState();
    await this.writer.stop();
  }
}
