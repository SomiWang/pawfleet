import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { AREAS, DOCK_FLOOR, ELEVATORS, FLOORS, OBSTACLES, ROUTES, SITE, dockFor } from '@pawfleet/protocol/site';
import { ROBOT_ID_RE } from '@pawfleet/protocol';
import type { RobotInfo, RobotView } from '@pawfleet/protocol/api';
import type { WsHub } from '../ws/hub.ts';

export function registerRoutes(
  app: FastifyInstance,
  deps: { db: pg.Pool; hub: WsHub; metrics: () => Record<string, unknown> },
): void {
  const { db, hub } = deps;

  app.get('/api/health', async () => {
    await db.query('SELECT 1');
    return { ok: true, time: Date.now() };
  });

  app.get('/api/site', async () => ({
    site: SITE,
    floors: FLOORS,
    areas: AREAS,
    obstacles: OBSTACLES,
    elevators: ELEVATORS,
    routes: ROUTES,
    dockFloor: DOCK_FLOOR,
    // The first 108 charging dock positions (the simulator assigns them in order)
    docks: Array.from({ length: 108 }, (_, i) => dockFor(i)),
  }));

  app.get('/api/robots', async (): Promise<RobotView[]> => {
    const { rows } = await db.query<RobotInfo>(
      `SELECT id, name, model, firmware, group_name AS "groupName", dock FROM robots ORDER BY id`,
    );
    const live = new Map(hub.snapshot().map((l) => [l.id, l]));
    return rows.map((r) => ({ ...r, live: live.get(r.id) ?? null }));
  });

  app.get<{ Params: { id: string } }>('/api/robots/:id', async (req, reply) => {
    const { id } = req.params;
    if (!ROBOT_ID_RE.test(id)) return reply.code(400).send({ error: 'invalid robot id' });
    const { rows } = await db.query(
      `SELECT r.id, r.name, r.model, r.firmware, r.group_name AS "groupName", r.dock,
              c.desired_version AS "desiredVersion", c.desired, c.reported_version AS "reportedVersion",
              c.reported, c.reported_rejected AS "reportedRejected", c.reported_at AS "reportedAt"
       FROM robots r LEFT JOIN robot_config c ON c.robot_id = r.id WHERE r.id = $1`,
      [id],
    );
    if (rows.length === 0) return reply.code(404).send({ error: 'not found' });
    const live = hub.snapshot().find((l) => l.id === id) ?? null;
    return { ...rows[0], live };
  });

  /** Recent raw track (for map trails and the detail view); capped at 30 minutes */
  app.get<{ Params: { id: string }; Querystring: { minutes?: string } }>(
    '/api/robots/:id/track',
    async (req, reply) => {
      const { id } = req.params;
      if (!ROBOT_ID_RE.test(id)) return reply.code(400).send({ error: 'invalid robot id' });
      const minutes = Math.min(30, Math.max(1, Number(req.query.minutes ?? 5) || 5));
      const { rows } = await db.query(
        `SELECT (extract(epoch FROM ts) * 1000)::bigint AS ts, x, y, coalesce(floor, 1) AS floor, battery, state
         FROM telemetry WHERE robot_id = $1 AND ts > now() - make_interval(mins => $2)
         ORDER BY ts`,
        [id, minutes],
      );
      return rows.map((r) => ({ ...r, ts: Number(r.ts) }));
    },
  );

  app.get<{ Querystring: { robotId?: string; limit?: string } }>('/api/events', async (req, reply) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 50) || 50));
    const robotId = req.query.robotId;
    if (robotId && !ROBOT_ID_RE.test(robotId)) return reply.code(400).send({ error: 'invalid robot id' });
    const { rows } = await db.query(
      `SELECT event_id AS "eventId", robot_id AS "robotId", (extract(epoch FROM ts) * 1000)::bigint AS ts,
              type, severity, data
       FROM robot_events WHERE ($1::text IS NULL OR robot_id = $1)
       ORDER BY ts DESC LIMIT $2`,
      [robotId ?? null, limit],
    );
    return rows.map((r) => ({ v: 1, ...r, ts: Number(r.ts) }));
  });

  app.get('/api/metrics', async () => deps.metrics());
}
