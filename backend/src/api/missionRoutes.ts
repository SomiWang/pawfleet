import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { DEFAULT_COMMAND_TTL_MS, ROBOT_ID_RE, type Point } from '@pawfleet/protocol';
import { DEFAULT_FLOOR, FLOORS, isFloor } from '@pawfleet/protocol/site';
import { isWalkable } from '@pawfleet/protocol/nav';
import {
  MISSION_MAX_WAYPOINTS,
  type AssignMissionResponse,
  type CreateMissionRequest,
  type MissionRunView,
  type MissionView,
} from '@pawfleet/protocol/api';
import type { IssueFn } from '../commands/issue.ts';
import { UUID_RE } from '../missions/missionEvents.ts';

const MAX_ASSIGN = 500;

const MISSION_COLUMNS = `id, name, floor, waypoints, loop, (extract(epoch FROM created_at) * 1000)::bigint AS "createdAt"`;

function toMission(r: Record<string, unknown>): MissionView {
  return {
    id: r.id as string,
    name: r.name as string,
    floor: Number(r.floor),
    waypoints: r.waypoints as Point[],
    loop: r.loop as boolean,
    createdAt: Number(r.createdAt),
  };
}

// A run whose start_mission command was rejected or never answered shows as failed
const RUN_SELECT = `
  SELECT r.id, r.mission_id AS "missionId", r.robot_id AS "robotId", r.command_id AS "commandId",
         CASE WHEN r.status = 'pending' AND c.status IN ('rejected', 'failed', 'timed_out') THEN 'failed' ELSE r.status END AS status,
         (extract(epoch FROM r.created_at) * 1000)::bigint AS "createdAt",
         (extract(epoch FROM r.started_at) * 1000)::bigint AS "startedAt",
         (extract(epoch FROM r.finished_at) * 1000)::bigint AS "finishedAt"
  FROM mission_runs r LEFT JOIN commands c ON c.id = r.command_id`;

function toRun(r: Record<string, unknown>): MissionRunView {
  const n = (v: unknown) => (v == null ? null : Number(v));
  return {
    id: r.id as string,
    missionId: r.missionId as string,
    robotId: r.robotId as string,
    commandId: (r.commandId as string | null) ?? null,
    status: r.status as MissionRunView['status'],
    createdAt: Number(r.createdAt),
    startedAt: n(r.startedAt),
    finishedAt: n(r.finishedAt),
  };
}

/** Returns an error message, or null when the request is a valid mission */
export function validateMission(body: unknown): string | null {
  const b = body as Partial<CreateMissionRequest> | null;
  if (!b || typeof b !== 'object') return 'body must be an object';
  if (typeof b.name !== 'string' || b.name.trim().length === 0 || b.name.length > 80) return 'name must be 1-80 characters';
  if (b.loop !== undefined && typeof b.loop !== 'boolean') return 'loop must be a boolean';
  const floor = b.floor ?? DEFAULT_FLOOR;
  if (!isFloor(floor)) return `floor must be one of ${FLOORS.map((f) => f.id).join(', ')}`;
  const floorName = FLOORS.find((f) => f.id === floor)!.name;
  const w = b.waypoints;
  if (!Array.isArray(w) || w.length === 0 || w.length > MISSION_MAX_WAYPOINTS) {
    return `waypoints must have 1-${MISSION_MAX_WAYPOINTS} points`;
  }
  for (const p of w) {
    if (!p || typeof p.x !== 'number' || typeof p.y !== 'number' || !Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      return 'each waypoint needs numeric x and y';
    }
    if (!isWalkable(floor, p)) return `waypoint (${p.x}, ${p.y}) is not open floor on ${floorName} (wall, rack or outside)`;
  }
  return null;
}

/**
 * Patrol missions planned on the map: save a route, assign it to one or more robots
 * (one start_mission command per robot, tracked like any other command), and follow the runs.
 */
export function registerMissionRoutes(app: FastifyInstance, deps: { db: pg.Pool; issue: IssueFn }): void {
  const { db, issue } = deps;

  app.get('/api/missions', async (): Promise<MissionView[]> => {
    const { rows } = await db.query(`SELECT ${MISSION_COLUMNS} FROM missions ORDER BY created_at DESC LIMIT 200`);
    return rows.map(toMission);
  });

  app.post<{ Body: CreateMissionRequest }>('/api/missions', async (req, reply) => {
    const err = validateMission(req.body);
    if (err) return reply.code(400).send({ error: err });
    const b = req.body;
    const waypoints = b.waypoints.map((p) => ({ x: p.x, y: p.y }));
    const { rows } = await db.query(
      `INSERT INTO missions (name, floor, waypoints, loop) VALUES ($1, $2, $3, $4) RETURNING ${MISSION_COLUMNS}`,
      [b.name.trim(), b.floor ?? DEFAULT_FLOOR, JSON.stringify(waypoints), b.loop === true],
    );
    const m = toMission(rows[0]!);
    await db.query(
      `INSERT INTO audit_log (action, target_type, target_id, detail, ip)
       VALUES ('mission.create', 'mission', $1, jsonb_build_object('name', $2::text, 'waypoints', $3::int), $4::inet)`,
      [m.id, m.name, waypoints.length, req.ip],
    );
    return reply.code(201).send(m);
  });

  app.delete<{ Params: { id: string } }>('/api/missions/:id', async (req, reply) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return reply.code(400).send({ error: 'invalid mission id' });
    const r = await db.query('DELETE FROM missions WHERE id = $1', [id]);
    if (r.rowCount === 0) return reply.code(404).send({ error: 'not found' });
    await db.query(
      `INSERT INTO audit_log (action, target_type, target_id, ip) VALUES ('mission.delete', 'mission', $1, $2::inet)`,
      [id, req.ip],
    );
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string }; Body: { robotIds?: string[] } }>('/api/missions/:id/assign', async (req, reply) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return reply.code(400).send({ error: 'invalid mission id' });
    const robotIds = [...new Set(req.body?.robotIds ?? [])];
    if (robotIds.length === 0 || robotIds.length > MAX_ASSIGN || !robotIds.every((r) => typeof r === 'string' && ROBOT_ID_RE.test(r))) {
      return reply.code(400).send({ error: `robotIds must list 1-${MAX_ASSIGN} robot ids` });
    }
    const { rows: mRows } = await db.query(`SELECT ${MISSION_COLUMNS} FROM missions WHERE id = $1`, [id]);
    if (!mRows[0]) return reply.code(404).send({ error: 'mission not found' });
    const m = toMission(mRows[0]);
    const { rows: robots } = await db.query<{ id: string }>('SELECT id FROM robots WHERE id = ANY($1) ORDER BY id', [robotIds]);
    if (robots.length !== robotIds.length) return reply.code(404).send({ error: 'unknown robot in robotIds' });

    let runIds: string[] = [];
    const commands = await issue(
      robots.map((r) => r.id),
      'start_mission',
      { missionId: m.id, waypoints: m.waypoints, loop: m.loop, floor: m.floor },
      DEFAULT_COMMAND_TTL_MS.start_mission,
      req.ip,
      async (client, views) => {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO mission_runs (mission_id, robot_id, command_id)
           SELECT $1, u.robot_id, u.command_id FROM unnest($2::text[], $3::uuid[]) AS u(robot_id, command_id)
           RETURNING id`,
          [m.id, views.map((v) => v.robotId), views.map((v) => v.id)],
        );
        runIds = rows.map((r) => r.id);
      },
    );
    const { rows: runs } = await db.query(`${RUN_SELECT} WHERE r.id = ANY($1) ORDER BY r.robot_id`, [runIds]);
    const res: AssignMissionResponse = { runs: runs.map(toRun), commands };
    return reply.code(202).send(res);
  });

  /** Latest run per robot for this mission (progress and history) */
  app.get<{ Params: { id: string } }>('/api/missions/:id/runs', async (req, reply) => {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return reply.code(400).send({ error: 'invalid mission id' });
    const { rows } = await db.query(
      `SELECT DISTINCT ON ("robotId") * FROM (${RUN_SELECT} WHERE r.mission_id = $1) x
       ORDER BY "robotId", "createdAt" DESC`,
      [id],
    );
    return rows.map(toRun);
  });
}
