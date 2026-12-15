import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import {
  COMMAND_TYPES,
  DEFAULT_COMMAND_TTL_MS,
  ROBOT_ID_RE,
  type Command,
  type CommandType,
  type ConfigDesired,
  type RobotConfig,
} from '@pawfleet/protocol';
import type { CommandView, ConfigView, IssueCommandRequest } from '@pawfleet/protocol/api';
import { COMMAND_COLUMNS, getConfig, toCommandView } from '../commands/commandStore.ts';
import { publishConfig } from '../commands/dispatcher.ts';
import { REDIS_KEYS } from '../lib/redisKeys.ts';
import { ajvErrors, isCommand, isConfigDesired } from '../lib/validate.ts';
import type { WsHub } from '../ws/hub.ts';

const MIN_TTL = 1_000;
const MAX_TTL = 300_000;

export function registerCommandRoutes(app: FastifyInstance, deps: { db: pg.Pool; redis: Redis; hub: WsHub }): void {
  const { db, redis, hub } = deps;

  const robotExists = async (id: string) =>
    (await db.query('SELECT 1 FROM robots WHERE id = $1', [id])).rowCount === 1;

  /** Insert the command (in the same transaction as the audit log), then wake the dispatcher */
  async function issue(
    robotIds: string[],
    type: CommandType,
    params: Record<string, unknown>,
    ttlMs: number,
    ip: string,
  ): Promise<CommandView[]> {
    const priority = type === 'estop' ? 'emergency' : 'normal';
    const ids = robotIds.map(() => randomUUID());
    const client = await db.connect();
    let views: CommandView[];
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO commands (id, robot_id, type, params, priority, expires_at)
         SELECT u.id, u.robot_id, $3, $4, $5, now() + make_interval(secs => $6 / 1000.0)
         FROM unnest($1::uuid[], $2::text[]) AS u(id, robot_id)
         RETURNING ${COMMAND_COLUMNS}`,
        [ids, robotIds, type, params, priority, ttlMs],
      );
      // User accounts arrive in step 5 (JWT login); user_id is null for now
      await client.query(
        `INSERT INTO audit_log (action, target_type, target_id, detail, ip)
         SELECT 'command.issue', 'robot', u.robot_id, jsonb_build_object('commandId', u.id, 'type', $3::text, 'params', $4::jsonb), $5::inet
         FROM unnest($1::uuid[], $2::text[]) AS u(id, robot_id)`,
        [ids, robotIds, type, params, ip],
      );
      await client.query('COMMIT');
      views = rows.map(toCommandView);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    const p = redis.pipeline();
    for (const v of views) p.publish(REDIS_KEYS.commandsChannel, JSON.stringify(v));
    p.publish(REDIS_KEYS.commandsKick, '1');
    await p.exec();
    return views;
  }

  app.post<{ Params: { id: string }; Body: IssueCommandRequest }>('/api/robots/:id/commands', async (req, reply) => {
    const { id } = req.params;
    if (!ROBOT_ID_RE.test(id)) return reply.code(400).send({ error: 'invalid robot id' });
    const body = req.body ?? ({} as IssueCommandRequest);
    if (!COMMAND_TYPES.includes(body.type)) return reply.code(400).send({ error: `unknown command type: ${body.type}` });
    const ttlMs = Math.min(MAX_TTL, Math.max(MIN_TTL, Number(body.ttlMs ?? DEFAULT_COMMAND_TTL_MS[body.type]) || 0));
    const params = body.params ?? {};

    // Validate with the same JSON Schema the robot uses; malformed commands never reach the database
    const probe: Command = {
      v: 1, commandId: randomUUID(), type: body.type, issuedAt: Date.now(), expiresAt: Date.now() + ttlMs,
      priority: body.type === 'estop' ? 'emergency' : 'normal', attempt: 1,
    };
    if (Object.keys(params).length > 0) probe.params = params;
    if (!isCommand(probe)) return reply.code(400).send({ error: 'invalid command', details: ajvErrors(isCommand) });

    if (!(await robotExists(id))) return reply.code(404).send({ error: 'robot not found' });
    const [view] = await issue([id], body.type, params, ttlMs, req.ip);
    return reply.code(202).send(view);
  });

  /** Fleet-wide (or selected robots) e-stop: one independent command per robot, each tracked separately */
  app.post<{ Body: { robotIds?: string[] } }>('/api/fleet/estop', async (req, reply) => {
    let robotIds = req.body?.robotIds;
    if (robotIds !== undefined) {
      if (!Array.isArray(robotIds) || robotIds.length > 5000 || !robotIds.every((r) => ROBOT_ID_RE.test(r))) {
        return reply.code(400).send({ error: 'invalid robotIds' });
      }
    } else {
      robotIds = hub.snapshot().filter((l) => l.online).map((l) => l.id);
    }
    const { rows } = await db.query<{ id: string }>('SELECT id FROM robots WHERE id = ANY($1)', [robotIds]);
    if (rows.length === 0) return reply.code(202).send([]);
    const views = await issue(rows.map((r) => r.id), 'estop', {}, DEFAULT_COMMAND_TTL_MS.estop, req.ip);
    return reply.code(202).send(views);
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>('/api/robots/:id/commands', async (req, reply) => {
    const { id } = req.params;
    if (!ROBOT_ID_RE.test(id)) return reply.code(400).send({ error: 'invalid robot id' });
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 20) || 20));
    const { rows } = await db.query(
      `SELECT ${COMMAND_COLUMNS} FROM commands WHERE robot_id = $1 ORDER BY issued_at DESC LIMIT $2`,
      [id, limit],
    );
    return rows.map(toCommandView);
  });

  app.get<{ Params: { commandId: string } }>('/api/commands/:commandId', async (req, reply) => {
    const { commandId } = req.params;
    if (!/^[0-9a-f-]{36}$/i.test(commandId)) return reply.code(400).send({ error: 'invalid command id' });
    const { rows } = await db.query(`SELECT ${COMMAND_COLUMNS} FROM commands WHERE id = $1`, [commandId]);
    if (!rows[0]) return reply.code(404).send({ error: 'not found' });
    return toCommandView(rows[0]);
  });

  /** Command result stats (for the reliability test and dashboards) */
  app.get<{ Querystring: { minutes?: string } }>('/api/commands/stats', async (req) => {
    const minutes = Math.min(1440, Math.max(1, Number(req.query.minutes ?? 10) || 10));
    const { rows } = await db.query(
      `SELECT status, count(*)::int AS count, avg(attempts)::float8 AS "avgAttempts", max(attempts) AS "maxAttempts",
              percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - issued_at) * 1000) AS "p50Ms",
              percentile_cont(0.99) WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - issued_at) * 1000) AS "p99Ms",
              sum(duplicate_acks)::int AS "duplicateAcks"
       FROM commands WHERE issued_at > now() - make_interval(mins => $1)
       GROUP BY status ORDER BY count DESC`,
      [minutes],
    );
    return rows;
  });

  app.get<{ Params: { id: string } }>('/api/robots/:id/config', async (req, reply) => {
    const { id } = req.params;
    if (!ROBOT_ID_RE.test(id)) return reply.code(400).send({ error: 'invalid robot id' });
    const c = await getConfig(db, id);
    return c ?? reply.code(404).send({ error: 'not found' });
  });

  /**
   * Update config (partial fields are fine): desired version +1, the dispatcher publishes a retained desired,
   * the robot applies it and reports the same version as reported; the UI shows "Syncing -> Synced / Partly rejected".
   * Only the schema ranges are checked here; per-model hardware limits are enforced by the robot (e.g. 2.0 m/s max speed).
   */
  app.put<{ Params: { id: string }; Body: RobotConfig }>('/api/robots/:id/config', async (req, reply) => {
    const { id } = req.params;
    if (!ROBOT_ID_RE.test(id)) return reply.code(400).send({ error: 'invalid robot id' });
    const patch = req.body ?? {};
    const probe: ConfigDesired = { v: 1, version: 1, ts: Date.now(), config: patch };
    if (Object.keys(patch).length === 0 || !isConfigDesired(probe)) {
      return reply.code(400).send({ error: 'invalid config', details: ajvErrors(isConfigDesired) });
    }
    if (!(await robotExists(id))) return reply.code(404).send({ error: 'robot not found' });

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO robot_config (robot_id) VALUES ($1) ON CONFLICT (robot_id) DO NOTHING`,
        [id],
      );
      const { rows } = await client.query<{ version: number }>(
        `UPDATE robot_config SET desired = desired || $2::jsonb,
                -- The version must be newer than what the robot already reported, or the robot ignores it as stale
                desired_version = GREATEST(desired_version, reported_version) + 1,
                desired_updated_at = now(), desired_sent_at = NULL
         WHERE robot_id = $1 RETURNING desired_version AS version`,
        [id, patch],
      );
      await client.query(
        `INSERT INTO audit_log (action, target_type, target_id, detail, ip)
         VALUES ('config.update', 'robot', $1, jsonb_build_object('version', $2::int, 'patch', $3::jsonb), $4::inet)`,
        [id, rows[0]!.version, patch, req.ip],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    await publishConfig(db, redis, id);
    await redis.publish(REDIS_KEYS.commandsKick, '1');
    return (await getConfig(db, id)) as ConfigView;
  });
}
