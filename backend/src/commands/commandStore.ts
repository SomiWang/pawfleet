import type pg from 'pg';
import type { AckReason, CommandType, RobotConfig } from '@pawfleet/protocol';
import type { CommandStatus, CommandView, ConfigView } from '@pawfleet/protocol/api';

/** commands table row -> API shape (all times are epoch milliseconds) */
export const COMMAND_COLUMNS = `
  id, robot_id AS "robotId", type, params, priority, status, reject_reason AS "rejectReason", attempts,
  (extract(epoch FROM issued_at) * 1000)::float8 AS "issuedAt",
  (extract(epoch FROM expires_at) * 1000)::float8 AS "expiresAt",
  (extract(epoch FROM last_sent_at) * 1000)::float8 AS "lastSentAt",
  (extract(epoch FROM received_at) * 1000)::float8 AS "receivedAt",
  (extract(epoch FROM finished_at) * 1000)::float8 AS "finishedAt"`;

interface CommandRow {
  id: string;
  robotId: string;
  type: CommandType;
  params: Record<string, unknown>;
  priority: 'normal' | 'emergency';
  status: CommandStatus;
  rejectReason: AckReason | null;
  attempts: number;
  issuedAt: number;
  expiresAt: number;
  lastSentAt: number | null;
  receivedAt: number | null;
  finishedAt: number | null;
}

export function toCommandView(r: CommandRow): CommandView {
  const ms = (v: number | null) => (v === null ? null : Math.round(v));
  return {
    ...r,
    issuedAt: Math.round(r.issuedAt),
    expiresAt: Math.round(r.expiresAt),
    lastSentAt: ms(r.lastSentAt),
    receivedAt: ms(r.receivedAt),
    finishedAt: ms(r.finishedAt),
  };
}

export const CONFIG_COLUMNS = `
  robot_id AS "robotId", desired_version AS "desiredVersion", desired,
  (extract(epoch FROM desired_updated_at) * 1000)::float8 AS "desiredUpdatedAt",
  reported_version AS "reportedVersion", reported, reported_rejected AS "reportedRejected",
  (extract(epoch FROM reported_at) * 1000)::float8 AS "reportedAt"`;

export function toConfigView(r: {
  robotId: string;
  desiredVersion: number;
  desired: RobotConfig;
  desiredUpdatedAt: number | null;
  reportedVersion: number;
  reported: RobotConfig;
  reportedRejected: string[];
  reportedAt: number | null;
}): ConfigView {
  return {
    ...r,
    desiredUpdatedAt: r.desiredUpdatedAt === null ? null : Math.round(r.desiredUpdatedAt),
    reportedAt: r.reportedAt === null ? null : Math.round(r.reportedAt),
  };
}

export async function getConfig(db: pg.Pool, robotId: string): Promise<ConfigView | null> {
  const { rows } = await db.query(`SELECT ${CONFIG_COLUMNS} FROM robot_config WHERE robot_id = $1`, [robotId]);
  return rows[0] ? toConfigView(rows[0]) : null;
}
