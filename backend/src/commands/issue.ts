import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import type { CommandType } from '@pawfleet/protocol';
import type { CommandView } from '@pawfleet/protocol/api';
import { REDIS_KEYS } from '../lib/redisKeys.ts';
import { COMMAND_COLUMNS, toCommandView } from './commandStore.ts';

export type IssueFn = (
  robotIds: string[],
  type: CommandType,
  params: Record<string, unknown>,
  ttlMs: number,
  ip: string,
  /** Extra statements run in the same transaction, after the commands are inserted (e.g. mission_runs) */
  extra?: (client: pg.PoolClient, views: CommandView[]) => Promise<void>,
) => Promise<CommandView[]>;

/**
 * Insert commands (one per robot, in the same transaction as the audit log), then wake the dispatcher.
 * The dispatcher does the actual sending and resending; the API only records intent.
 */
export function createIssuer(db: pg.Pool, redis: Redis): IssueFn {
  return async (robotIds, type, params, ttlMs, ip, extra) => {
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
      views = rows.map(toCommandView);
      if (extra) await extra(client, views);
      await client.query('COMMIT');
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
  };
}
