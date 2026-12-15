import type { MqttClient } from 'mqtt';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { COMMAND_RETRY_MS, TERMINAL_ACK, topics, type Command, type CommandAck, type ConfigDesired } from '@pawfleet/protocol';
import type { CommandView } from '@pawfleet/protocol/api';
import { REDIS_KEYS } from '../lib/redisKeys.ts';
import { Reservoir } from '../lib/metrics.ts';
import { COMMAND_COLUMNS, CONFIG_COLUMNS, toCommandView, toConfigView } from './commandStore.ts';

/**
 * After expiry, keep resending for a while to "ask for the result".
 * The robot dedups before checking expiry: a command it already ran gets its original result resent; one it never saw is answered rejected/expired (definitely not run).
 * So timed_out only means "the robot was unreachable the whole time and the outcome is unknown"; an executed command is never misreported as timed out.
 */
const RESULT_GRACE_MS = 10_000;

type Log = { info: (o: object | string, m?: string) => void; error: (o: object | string, m?: string) => void };

/**
 * Command dispatcher (runs in the ingest role, which holds the MQTT connection). The database is the single source of truth:
 *
 *   API inserts into commands (queued) -> wakes the dispatcher through Redis
 *   every 250 ms the dispatcher scans for commands due to send or resend -> publishes to fleet/{id}/cmd
 *   ack arrives -> status update (received -> completed / failed / rejected)
 *   no result by expiresAt -> keep resending for 10 s to ask for the result; still unreachable -> timed_out
 *
 * The scan uses FOR UPDATE SKIP LOCKED, so several instances never send the same round twice;
 * after a backend restart, unfinished commands are picked up and resent by the next instance.
 *
 * Robots dedup by commandId, so resending is always safe:
 * - no received yet: resend every 2 s (0.5 s for e-stop)
 * - received but the result ack never came (maybe lost): resend every 2 s and the robot resends its last result
 */
export class CommandDispatcher {
  private timer: NodeJS.Timeout | null = null;
  private configTimer: NodeJS.Timeout | null = null;
  private running = false;
  private rerun = false;

  readonly stats = { published: 0, retries: 0, acks: 0, duplicateAcks: 0, timedOut: 0, configPublished: 0 };
  /** Time from sending a command to receiving its result (completed / rejected / failed) */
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

  /** One round: mark timeouts first, then send what is due. Only one round runs at a time; a wake-up during a round triggers one more round afterwards */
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
    // Only the first send (queued -> sent) needs a UI update; a resend just bumps the attempt count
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

  /** Called by ingest when a cmd/ack arrives */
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
      // A real result arriving after the timeout is still accepted: what the robot reports wins
      ({ rows } = await this.db.query(
        `UPDATE commands SET status = $3::command_status, reject_reason = $4, finished_at = now(),
                received_at = COALESCE(received_at, now())
         WHERE id = $1 AND robot_id = $2 AND status IN ('queued', 'sent', 'received', 'timed_out')
         RETURNING ${COMMAND_COLUMNS}`,
        [ack.commandId, robotId, ack.status, ack.reason ?? null],
      ));
    }
    if (rows.length === 0) {
      // Duplicate ack (e.g. the robot resent its result after a resend): just count it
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
   * Config delivery: if desired is newer than reported and has not been published yet, or got no response for too long, publish a retained desired.
   * While the robot is offline, publish only once (it is retained, so the robot gets it when it connects); no repeated resends.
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

/** API side: publish config changes to the UI */
export async function publishConfig(db: pg.Pool, redis: Redis, robotId: string): Promise<void> {
  const { rows } = await db.query(`SELECT ${CONFIG_COLUMNS} FROM robot_config WHERE robot_id = $1`, [robotId]);
  if (rows[0]) await redis.publish(REDIS_KEYS.configChannel, JSON.stringify(toConfigView(rows[0])));
}
