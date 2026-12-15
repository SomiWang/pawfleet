import type { MqttClient } from 'mqtt';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { COMMAND_RETRY_MS, TERMINAL_ACK, topics, type Command, type CommandAck, type ConfigDesired } from '@pawfleet/protocol';
import type { CommandView } from '@pawfleet/protocol/api';
import { REDIS_KEYS } from '../lib/redisKeys.ts';
import { Reservoir } from '../lib/metrics.ts';
import { COMMAND_COLUMNS, CONFIG_COLUMNS, toCommandView, toConfigView } from './commandStore.ts';

/**
 * 過了有效期之後，再繼續重送一段時間來「問結果」。
 * 機器人先去重再判斷到期：執行過的指令會重發當時的結果，沒收到過的則回 rejected/expired（確定沒執行）。
 * 這樣 timed_out 只代表「這段時間完全聯絡不到機器狗，結果未知」，不會把其實已執行的指令誤判為逾時。
 */
const RESULT_GRACE_MS = 10_000;

type Log = { info: (o: object | string, m?: string) => void; error: (o: object | string, m?: string) => void };

/**
 * 指令派送器（跑在有 MQTT 連線的 ingest 角色）。資料庫是唯一的事實來源：
 *
 *   API 寫入 commands（queued）→ 透過 Redis 叫醒派送器
 *   派送器每 250 ms 掃描「該送或該重送」的指令 → 發布到 fleet/{id}/cmd
 *   ack 進來 → 更新狀態（received → completed／failed／rejected）
 *   過了 expiresAt 還沒有結果 → 繼續重送 10 秒問結果，仍聯絡不到才 timed_out
 *
 * 掃描用 FOR UPDATE SKIP LOCKED，多個實例同時跑也不會重複發送同一輪；
 * 後端重啟後，未完成的指令會被下一個實例接手繼續重送。
 *
 * 機器人以 commandId 去重，所以「重送」永遠安全：
 * - 還沒收到 received：每 2 秒（急停 0.5 秒）重送
 * - 收到 received 但結果 ack 遲遲沒來（可能掉了）：每 2 秒重送一次，機器人會重發上次的結果
 */
export class CommandDispatcher {
  private timer: NodeJS.Timeout | null = null;
  private configTimer: NodeJS.Timeout | null = null;
  private running = false;
  private rerun = false;

  readonly stats = { published: 0, retries: 0, acks: 0, duplicateAcks: 0, timedOut: 0, configPublished: 0 };
  /** 下指令 → 收到結果（completed／rejected／failed）的時間 */
  readonly roundTrip = new Reservoir(5000);

  constructor(
    private readonly db: pg.Pool,
    private readonly mqtt: MqttClient,
    private readonly redis: Redis,
    private readonly sub: Redis,
    private readonly log: Log,
    private readonly opts = { scanIntervalMs: 250, configIntervalMs: 1000, configResendMs: 5000 },
  ) {}

  async start(): Promise<void> {
    this.sub.on('message', (channel) => {
      if (channel === REDIS_KEYS.commandsKick) void this.tick();
    });
    await this.sub.subscribe(REDIS_KEYS.commandsKick);
    this.timer = setInterval(() => void this.tick(), this.opts.scanIntervalMs);
    this.configTimer = setInterval(() => void this.syncConfig(), this.opts.configIntervalMs);
    await this.tick();
  }

  /** 一輪：先判定逾時，再送出該送的。同時間只跑一輪，期間又被叫醒就結束後再跑一次 */
  async tick(): Promise<void> {
    if (this.running) {
      this.rerun = true;
      return;
    }
    this.running = true;
    try {
      do {
        this.rerun = false;
        await this.expire();
        await this.dispatch();
        await this.syncConfig();
      } while (this.rerun);
    } catch (err) {
      this.log.error({ err }, 'command dispatch failed');
    } finally {
      this.running = false;
    }
  }

  private async dispatch(): Promise<void> {
    const { rows } = await this.db.query(
      `WITH due AS (
         SELECT id AS due_id FROM commands
         WHERE status IN ('queued', 'sent', 'received')
           AND expires_at + make_interval(secs => $3 / 1000.0) > now()
           AND (last_sent_at IS NULL OR last_sent_at < now() - CASE
                  WHEN status = 'received' THEN make_interval(secs => $1 / 1000.0)
                  WHEN priority = 'emergency' THEN make_interval(secs => $2 / 1000.0)
                  ELSE make_interval(secs => $1 / 1000.0) END)
         ORDER BY (priority = 'emergency') DESC, issued_at
         LIMIT 500
         FOR UPDATE SKIP LOCKED)
       UPDATE commands c SET
         attempts = c.attempts + 1,
         last_sent_at = now(),
         status = CASE WHEN c.status = 'queued' THEN 'sent'::command_status ELSE c.status END
       FROM due WHERE c.id = due.due_id
       RETURNING ${COMMAND_COLUMNS}`,
      [COMMAND_RETRY_MS.normal, COMMAND_RETRY_MS.emergency, RESULT_GRACE_MS],
    );
    if (rows.length === 0) return;
    const views = rows.map(toCommandView).sort((a, b) => (a.priority === 'emergency' ? -1 : 0) - (b.priority === 'emergency' ? -1 : 0));
    for (const c of views) {
      const msg: Command = {
        v: 1,
        commandId: c.id,
        type: c.type,
        issuedAt: c.issuedAt,
        expiresAt: c.expiresAt,
        priority: c.priority,
        attempt: c.attempts,
      };
      if (Object.keys(c.params).length > 0) msg.params = c.params;
      this.mqtt.publish(topics.cmd(c.robotId), JSON.stringify(msg), { qos: 1 });
      this.stats.published++;
      if (c.attempts > 1) this.stats.retries++;
    }
    // 只有第一次送出（queued → sent）才需要通知畫面；重送只是次數加一
    await this.broadcast(views.filter((c) => c.attempts === 1));
  }

  private async expire(): Promise<void> {
    const { rows } = await this.db.query(
      `UPDATE commands SET status = 'timed_out', finished_at = now()
       WHERE status IN ('queued', 'sent', 'received')
         AND expires_at + make_interval(secs => $1 / 1000.0) <= now()
       RETURNING ${COMMAND_COLUMNS}`,
      [RESULT_GRACE_MS],
    );
    this.stats.timedOut += rows.length;
    await this.broadcast(rows.map(toCommandView));
  }

  /** ingest 收到 cmd/ack 時呼叫 */
  async handleAck(robotId: string, ack: CommandAck): Promise<void> {
    this.stats.acks++;
    let rows: unknown[] = [];
    if (ack.status === 'received') {
      ({ rows } = await this.db.query(
        `UPDATE commands SET status = 'received', received_at = COALESCE(received_at, now())
         WHERE id = $1 AND robot_id = $2 AND status IN ('queued', 'sent')
         RETURNING ${COMMAND_COLUMNS}`,
        [ack.commandId, robotId],
      ));
    } else if (TERMINAL_ACK.has(ack.status)) {
      // 逾時之後才到的真實結果也接受：以機器人實際回報為準
      ({ rows } = await this.db.query(
        `UPDATE commands SET status = $3::command_status, reject_reason = $4, finished_at = now(),
                received_at = COALESCE(received_at, now())
         WHERE id = $1 AND robot_id = $2 AND status IN ('queued', 'sent', 'received', 'timed_out')
         RETURNING ${COMMAND_COLUMNS}`,
        [ack.commandId, robotId, ack.status, ack.reason ?? null],
      ));
    }
    if (rows.length === 0) {
      // 重複的 ack（例如重送後機器人重發結果）：只記數
      this.stats.duplicateAcks++;
      await this.db.query('UPDATE commands SET duplicate_acks = duplicate_acks + 1 WHERE id = $1 AND robot_id = $2', [
        ack.commandId,
        robotId,
      ]);
      return;
    }
    const views = (rows as Parameters<typeof toCommandView>[0][]).map(toCommandView);
    for (const v of views) if (v.finishedAt) this.roundTrip.add(v.finishedAt - v.issuedAt);
    await this.broadcast(views);
  }

  /**
   * 參數下發：desired 比 reported 新、而且還沒發布過或太久沒回應，就發布 retained desired。
   * 機器人離線時只發一次（retained，上線就會拿到），不反覆重送。
   */
  private async syncConfig(): Promise<void> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT c.robot_id AS "robotId", c.desired_version AS version, c.desired AS config
         FROM robot_config c JOIN robots r ON r.id = c.robot_id
         WHERE c.desired_version > c.reported_version
           AND (c.desired_sent_at IS NULL
                OR (r.online AND c.desired_sent_at < now() - make_interval(secs => $1 / 1000.0)))
         LIMIT 200
         FOR UPDATE OF c SKIP LOCKED`,
        [this.opts.configResendMs],
      );
      if (rows.length > 0) {
        await client.query('UPDATE robot_config SET desired_sent_at = now() WHERE robot_id = ANY($1)', [
          rows.map((r) => r.robotId),
        ]);
      }
      await client.query('COMMIT');
      for (const r of rows) {
        const msg: ConfigDesired = { v: 1, version: r.version, ts: Date.now(), config: r.config };
        this.mqtt.publish(topics.configDesired(r.robotId), JSON.stringify(msg), { qos: 1, retain: true });
        this.stats.configPublished++;
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      this.log.error({ err }, 'config sync failed');
    } finally {
      client.release();
    }
  }

  private async broadcast(views: CommandView[]): Promise<void> {
    if (views.length === 0) return;
    const pipeline = this.redis.pipeline();
    for (const v of views) pipeline.publish(REDIS_KEYS.commandsChannel, JSON.stringify(v));
    await pipeline.exec();
  }

  metrics() {
    return { ...this.stats, roundTripMs: { ...this.roundTrip.percentiles([50, 95, 99]), samples: this.roundTrip.count } };
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.configTimer) clearInterval(this.configTimer);
  }
}

/** API 端：config 變更後發布給畫面 */
export async function publishConfig(db: pg.Pool, redis: Redis, robotId: string): Promise<void> {
  const { rows } = await db.query(`SELECT ${CONFIG_COLUMNS} FROM robot_config WHERE robot_id = $1`, [robotId]);
  if (rows[0]) await redis.publish(REDIS_KEYS.configChannel, JSON.stringify(toConfigView(rows[0])));
}
