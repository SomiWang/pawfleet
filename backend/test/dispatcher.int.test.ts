/**
 * Dispatcher integration test: uses a real PostgreSQL (a separate pawfleet_test database in the docker compose db), with fake MQTT and Redis.
 * The whole suite is skipped when the database is unreachable.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Command } from '@pawfleet/protocol';
import { config } from '../src/config.ts';
import { CommandDispatcher } from '../src/commands/dispatcher.ts';
import { migrate } from '../src/db/migrate.ts';

// Use a separate test database so the running backend (whose dispatcher also scans commands) does not interfere
const admin = new pg.Pool({ connectionString: config.db.connectionString, max: 1 });
const reachable = await admin.query('SELECT 1').then(() => true, () => false);
if (reachable) await admin.query('CREATE DATABASE pawfleet_test').catch(() => {}); // reuse it if it already exists
await admin.end();
const testUrl = new URL(config.db.connectionString);
testUrl.pathname = '/pawfleet_test';
const db = new pg.Pool({ connectionString: testUrl.toString(), max: 4 });
const ROBOT = 'it-dispatch-01';

const published: Array<{ topic: string; msg: Command }> = [];
const fakeMqtt = { publish: (topic: string, payload: string) => published.push({ topic, msg: JSON.parse(payload) }) } as never;
const fakeRedis = {
  pipeline: () => ({ publish() { return this; }, exec: async () => [] }),
  publish: async () => 0,
  on: () => {},
  subscribe: async () => {},
} as never;
const log = { info: () => {}, error: (o: unknown) => console.error(o) };

async function insert(type = 'pause', ttlMs = 10_000, priority = 'normal'): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO commands (id, robot_id, type, priority, expires_at) VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5 / 1000.0))`,
    [id, ROBOT, type, priority, ttlMs],
  );
  return id;
}
const status = async (id: string) =>
  (await db.query('SELECT status, attempts, reject_reason, duplicate_acks FROM commands WHERE id = $1', [id])).rows[0];
const ack = (commandId: string, s: 'received' | 'completed' | 'rejected', extra: object = {}) => ({
  v: 1 as const, robotId: ROBOT, commandId, status: s, ts: Date.now(), ...extra,
});

describe.skipIf(!reachable)('CommandDispatcher (integration)', () => {
  let d: CommandDispatcher;
  beforeAll(async () => {
    await migrate(db, () => {});
    await db.query(`INSERT INTO robots (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING`, [ROBOT]);
    d = new CommandDispatcher(db, fakeMqtt, fakeRedis, fakeRedis, log);
  });
  beforeEach(async () => {
    published.length = 0;
    await db.query('DELETE FROM commands WHERE robot_id = $1', [ROBOT]);
  });
  afterAll(async () => {
    await db.query('DELETE FROM robots WHERE id = $1', [ROBOT]);
    await db.end();
  });

  it('queued -> sent -> received -> completed; no resend within the same round', async () => {
    const id = await insert();
    await d.tick();
    expect(await status(id)).toMatchObject({ status: 'sent', attempts: 1 });
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ topic: `fleet/${ROBOT}/cmd`, msg: { commandId: id, attempt: 1, type: 'pause' } });

    await d.tick();
    expect(published).toHaveLength(1); // retry interval not reached yet

    await d.handleAck(ROBOT, ack(id, 'received'));
    expect((await status(id)).status).toBe('received');
    await d.handleAck(ROBOT, ack(id, 'completed'));
    expect((await status(id)).status).toBe('completed');
  });

  it('resends after the retry interval when no ack arrives, same commandId, attempt increments', async () => {
    const id = await insert();
    await d.tick();
    await db.query(`UPDATE commands SET last_sent_at = now() - interval '3 s' WHERE id = $1`, [id]);
    await d.tick();
    expect(published.map((p) => [p.msg.commandId, p.msg.attempt])).toEqual([[id, 1], [id, 2]]);
  });

  it('e-stop is sent first with a shorter retry interval', async () => {
    const normal = await insert('pause');
    const estop = await insert('estop', 60_000, 'emergency');
    await d.tick();
    expect(published.map((p) => p.msg.commandId)).toEqual([estop, normal]);
    await db.query(`UPDATE commands SET last_sent_at = now() - interval '700 ms'`);
    await d.tick();
    expect(published.slice(2).map((p) => p.msg.commandId)).toEqual([estop]);
  });

  it('a duplicate result ack is only counted and does not change the status', async () => {
    const id = await insert();
    await d.tick();
    await d.handleAck(ROBOT, ack(id, 'completed'));
    await d.handleAck(ROBOT, ack(id, 'completed', { duplicate: true }));
    expect(await status(id)).toMatchObject({ status: 'completed', duplicate_acks: 1 });
  });

  it('an ack from another robot does not touch this command', async () => {
    const id = await insert();
    await d.tick();
    await d.handleAck('someone-else', { ...ack(id, 'completed'), robotId: 'someone-else' });
    expect((await status(id)).status).toBe('sent');
  });

  it('asks for the result for 10 s after expiry before timed_out; a real result arriving after the timeout is still accepted', async () => {
    const id = await insert('pause', 1000);
    await d.tick();
    await db.query(`UPDATE commands SET expires_at = now() - interval '5 s', last_sent_at = now() - interval '3 s' WHERE id = $1`, [id]);
    await d.tick();
    expect(await status(id)).toMatchObject({ status: 'sent', attempts: 2 }); // keep asking during the grace period
    await db.query(`UPDATE commands SET expires_at = now() - interval '11 s' WHERE id = $1`, [id]);
    await d.tick();
    expect((await status(id)).status).toBe('timed_out');
    await d.handleAck(ROBOT, ack(id, 'completed'));
    expect((await status(id)).status).toBe('completed');
  });

  it('records the rejection reason', async () => {
    const id = await insert();
    await d.tick();
    await d.handleAck(ROBOT, ack(id, 'rejected', { reason: 'invalid_state' }));
    expect(await status(id)).toMatchObject({ status: 'rejected', reject_reason: 'invalid_state' });
  });
});
