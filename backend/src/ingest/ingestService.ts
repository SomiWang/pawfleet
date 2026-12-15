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
import { applyMissionEvent } from '../missions/missionEvents.ts';

const SNAPSHOT_SUB_ID = 1;
/** The frontend shows "Stale" after 15 s of silence; the backend marks a robot offline after 60 s */
const SILENT_OFFLINE_MS = 60_000;

type Log = { info: (o: object | string, m?: string) => void; warn: (o: object | string, m?: string) => void; error: (o: object | string, m?: string) => void };

/**
 * Telemetry ingest service:
 *   MQTT (shared subscription) -> validate -> telemetry batch-written to TimescaleDB
 *                                      -> latest state kept in memory, batch-written to Redis and broadcast every 250 ms
 *   status / event / config/reported -> written straight to the database (low rate)
 *
 * When several instances share one shared-subscription group, the broker spreads telemetry across them;
 * Redis holds the latest state, so it does not matter which instance received a message.
 */
export class IngestService {
  readonly writer: TelemetryWriter;
  private readonly live = new Map<string, RobotLive>();
  /**
   * Robots taken out of the fleet. Late messages (e.g. telemetry held up by network latency) must not bring them
   * back as a ghost that later turns "offline"; only a fresh online status does.
   */
  private readonly removed = new Set<string>();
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
    removed: 0,
  };
  /** Wired up by index.ts; ingest hands acks to the dispatcher */
  dispatcher: CommandDispatcher | null = null;
  readonly msgRate = new Rate(10);
  /** End-to-end latency: robot sends (ts) -> backend receives, in ms */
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

    // Restore the last state from Redis so the UI is not empty after a restart
    const saved = await this.redis.hgetall(REDIS_KEYS.state);
    for (const [id, json] of Object.entries(saved)) this.live.set(id, JSON.parse(json) as RobotLive);

    this.mqtt.on('message', (topic, payload, packet) => {
      const subId = packet.properties?.subscriptionIdentifier;
      const fromSnapshot = Array.isArray(subId) ? subId.includes(SNAPSHOT_SUB_ID) : subId === SNAPSHOT_SUB_ID;
      // The snapshot subscription is only for retained messages; live messages arriving meanwhile also come through the shared subscription, so drop them here to avoid double processing
      if (fromSnapshot && !packet.retain) return;
      void this.onMessage(topic, payload, packet.retain === true).catch((err) =>
        this.log.error({ err, topic }, 'ingest handler failed'),
      );
    });
    const g = this.cfg.mqtt.shareGroup;
    // All live messages go through the shared subscription: with several instances, each message is handled by exactly one
    await this.mqtt.subscribeAsync({
      [shared(g, wildcard.telemetry)]: { qos: 0 },
      [shared(g, wildcard.status)]: { qos: 1 },
      [shared(g, wildcard.event)]: { qos: 1 },
      [shared(g, wildcard.configReported)]: { qos: 1 },
      [shared(g, wildcard.cmdAck)]: { qos: 1 },
    });
    // MQTT 5 does not deliver retained messages to shared subscriptions, so on startup a normal subscription
    // reads the retained online status and config snapshots once, then unsubscribes
    if (this.cfg.mqtt.retainedSnapshot) {
      const snapshotTopics = [wildcard.status, wildcard.configReported];
      await this.mqtt.subscribeAsync(snapshotTopics, {
        qos: 1,
        properties: { subscriptionIdentifier: SNAPSHOT_SUB_ID },
      });
      setTimeout(() => void this.mqtt.unsubscribeAsync(snapshotTopics).catch(() => {}), 3000);
    }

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

    // An empty message clears a retained one. A robot taken out of the fleet clears its own retained status:
    // drop it from the live view (its history stays in the database)
    if (payload.length === 0) {
      if (t.kind === 'status' && !retained) await this.removeRobot(t.robotId);
      return;
    }

    let msg: unknown;
    try {
      msg = JSON.parse(payload.toString('utf8'));
    } catch {
      this.counters.invalid++;
      return;
    }
    // Anti-spoofing: robotId in the payload must match the topic (the broker ACL already binds the topic to the clientId)
    if (typeof msg === 'object' && msg !== null && 'robotId' in msg && msg.robotId !== t.robotId) {
      this.counters.invalid++;
      return;
    }

    switch (t.kind) {
      case 'telemetry': {
        if (!isTelemetry(msg)) return void this.counters.invalid++;
        this.counters.telemetry++;
        this.latency.add(Math.max(0, now - msg.ts));
        if (this.removed.has(t.robotId)) {
          this.writer.push({ t: msg, receivedAt: now });
          return;
        }
        const live = this.liveOf(t.robotId, now);
        if (!applyTelemetry(live, msg, now)) {
          this.counters.staleTelemetry++;
        } else {
          this.dirty.add(t.robotId);
        }
        // Stale data is still written to the database (history stays complete); it just does not update the latest state
        this.writer.push({ t: msg, receivedAt: now });
        return;
      }
      case 'status': {
        if (payload.length === 0) return; // empty message that clears a retained one
        if (!isStatus(msg)) return void this.counters.invalid++;
        this.counters.status++;
        if (this.removed.has(t.robotId)) {
          if (!msg.online || retained) return;
          this.removed.delete(t.robotId); // back in the fleet
        }
        await this.ensureRobot(t.robotId, msg.model, msg.firmware);
        applyStatus(this.liveOf(t.robotId, now), msg, now);
        this.dirty.add(t.robotId);
        await this.db.query(
          `UPDATE robots SET online = $2, last_seen_at = to_timestamp($3 / 1000.0),
             model = COALESCE($4, model), firmware = COALESCE($5, firmware), dock = COALESCE($6, dock)
           WHERE id = $1`,
          [t.robotId, msg.online, now, msg.model ?? null, msg.firmware ?? null, msg.dock ? JSON.stringify(msg.dock) : null],
        );
        // A retained message is a snapshot at subscribe time, not a fresh connect/disconnect, so it is not written to history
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
        // QoS 1 may deliver duplicates: dedup by eventId and only broadcast when the first insert succeeds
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
        if (msg.type.startsWith('mission_')) await applyMissionEvent(this.db, t.robotId, msg.type, msg.data, msg.ts);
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
   * Auto-register robots seen for the first time (convenient for development and load tests).
   * In production a robot is registered in the admin UI and issued credentials before it can reach the broker, so this is only a safety net.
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

  /** Write a whole batch in one INSERT: unnest expands the array parameters into rows */
  private async insertTelemetry(rows: TelemetryRow[]): Promise<void> {
    const cols = {
      ts: [] as number[], id: [] as string[], seq: [] as number[], x: [] as number[], y: [] as number[],
      heading: [] as number[], battery: [] as number[], speed: [] as number[], state: [] as string[],
      mission: [] as (string | null)[], recv: [] as number[], floor: [] as number[],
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
      cols.floor.push(t.floor ?? 1);
    }
    await this.db.query(
      `INSERT INTO telemetry (ts, robot_id, seq, x, y, heading, battery, speed, state, mission_id, received_at, floor)
       SELECT to_timestamp(ts), id, seq, x, y, heading, battery, speed, state, mission, to_timestamp(recv), floor
       FROM unnest($1::float8[], $2::text[], $3::bigint[], $4::real[], $5::real[], $6::real[],
                   $7::real[], $8::real[], $9::text[], $10::text[], $11::float8[], $12::smallint[])
            AS u(ts, id, seq, x, y, heading, battery, speed, state, mission, recv, floor)`,
      [cols.ts, cols.id, cols.seq, cols.x, cols.y, cols.heading, cols.battery, cols.speed, cols.state, cols.mission, cols.recv, cols.floor],
    );
  }

  private async removeRobot(id: string): Promise<void> {
    this.removed.add(id);
    this.live.delete(id);
    this.dirty.delete(id);
    this.counters.removed++;
    await this.redis.multi().hdel(REDIS_KEYS.state, id).publish(REDIS_KEYS.removedChannel, JSON.stringify([id])).exec();
    await this.db.query('UPDATE robots SET online = false WHERE id = $1', [id]);
  }

  /** Batch-write changed state to Redis and broadcast it to the WebSocket hubs of every API instance */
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
   * The gap in Last Will: when the broker itself crashes or restarts and loses its sessions, nobody sends the Last Will,
   * and the robot would show "online" forever. After SILENT_OFFLINE_MS with no message at all, the backend marks it offline.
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
