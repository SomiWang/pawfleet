import type pg from 'pg';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Mission events from robots move the run forward: started -> running, completed / aborted -> finished.
 * Called by the ingest service for each new (deduplicated) event.
 */
export async function applyMissionEvent(
  db: pg.Pool,
  robotId: string,
  type: string,
  data: Record<string, unknown> | undefined,
  ts: number,
): Promise<void> {
  const missionId = data?.['missionId'];
  if (typeof missionId !== 'string' || !UUID_RE.test(missionId)) return; // auto patrols are not planned missions
  if (type === 'mission_started' && data?.['resumed'] !== true) {
    await db.query(
      `UPDATE mission_runs SET status = 'running', started_at = to_timestamp($3 / 1000.0)
       WHERE id = (SELECT id FROM mission_runs WHERE mission_id = $1 AND robot_id = $2 AND status = 'pending'
                   ORDER BY created_at DESC LIMIT 1)`,
      [missionId, robotId, ts],
    );
  } else if (type === 'mission_completed' || type === 'mission_aborted') {
    await db.query(
      `UPDATE mission_runs SET status = $3, finished_at = to_timestamp($4 / 1000.0)
       WHERE mission_id = $1 AND robot_id = $2 AND status IN ('pending', 'running')`,
      [missionId, robotId, type === 'mission_completed' ? 'completed' : 'aborted', ts],
    );
  }
}
