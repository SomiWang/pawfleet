import type { AckReason, CommandType, Point, RobotConfig, RobotEvent, RobotState } from './index.ts';

/**
 * Data shapes between backend and browser (REST, WebSocket).
 * Separate from the MQTT protocol: the browser sees the latest state as assembled by the backend, not raw robot messages.
 */

/** A robot's current state (stored in Redis, pushed to browsers) */
export interface RobotLive {
  id: string;
  online: boolean;
  /** When the backend last received any message from this robot (epoch ms) */
  lastSeen: number;
  /** Robot-side time of the last telemetry; null when there is none */
  ts: number | null;
  state: RobotState | null;
  pos: Point | null;
  /** Floor the robot is on (1 = ground floor) */
  floor: number;
  heading: number;
  battery: number | null;
  speed: number;
  missionId: string | null;
  waypointIndex: number | null;
}

export interface RobotInfo {
  id: string;
  name: string;
  model: string | null;
  firmware: string | null;
  groupName: string | null;
  /** Charging dock reported by the robot when it connects */
  dock: Point | null;
}

export type RobotView = RobotInfo & { live: RobotLive | null };

/** Cloud-side command status (mirrors the commands table and the state machine in docs/protocol.md) */
export type CommandStatus = 'queued' | 'sent' | 'received' | 'completed' | 'failed' | 'rejected' | 'timed_out';
export const TERMINAL_COMMAND_STATUS: ReadonlySet<CommandStatus> = new Set([
  'completed', 'failed', 'rejected', 'timed_out',
]);

export interface CommandView {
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

export interface IssueCommandRequest {
  type: CommandType;
  params?: Record<string, unknown>;
  /** Override the default validity (ms), 1 second to 5 minutes */
  ttlMs?: number;
}

/** A saved patrol route that can be assigned to one or more robots */
export interface MissionView {
  id: string;
  name: string;
  floor: number;
  waypoints: Point[];
  loop: boolean;
  createdAt: number;
}

export interface CreateMissionRequest {
  name: string;
  /** Floor the waypoints are on (default 1) */
  floor?: number;
  waypoints: Point[];
  loop?: boolean;
}

export const MISSION_MAX_WAYPOINTS = 100;

export type MissionRunStatus = 'pending' | 'running' | 'completed' | 'aborted' | 'failed';

export interface MissionRunView {
  id: string;
  missionId: string;
  robotId: string;
  commandId: string | null;
  status: MissionRunStatus;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface AssignMissionResponse {
  runs: MissionRunView[];
  commands: CommandView[];
}

/** Demo-only simulator knobs, proxied by the backend to the simulator control API */
export interface SimulatorSettings {
  /** Simulated robots currently running, and the most this deployment allows */
  robotCount: number;
  maxRobots: number;
  batteryTimeScale: number;
  /** Simulated time speed-up (1 = real time) */
  simSpeed: number;
  chaos: 'off' | 'low' | 'high';
  dropRate: number;
  latencyMs: number;
}

/** Config sync state: desired is what the cloud wants, reported is what the robot actually applied */
export interface ConfigView {
  robotId: string;
  desiredVersion: number;
  desired: RobotConfig;
  desiredUpdatedAt: number | null;
  reportedVersion: number;
  reported: RobotConfig;
  reportedRejected: string[];
  reportedAt: number | null;
}

export type ConfigSync = 'synced' | 'pending' | 'partially_rejected';

export function configSync(c: ConfigView): ConfigSync {
  if (c.reportedVersion < c.desiredVersion) return 'pending';
  return c.reportedRejected.length > 0 ? 'partially_rejected' : 'synced';
}

/** Server -> browser */
export type ServerMessage =
  | { type: 'snapshot'; robots: RobotLive[]; serverTime: number }
  | { type: 'robots'; robots: RobotLive[]; serverTime: number }
  | { type: 'event'; event: RobotEvent }
  | { type: 'command'; command: CommandView }
  | { type: 'config'; config: ConfigView }
  /** Robots taken out of the fleet (e.g. a simulated fleet scaled down) */
  | { type: 'removed'; robotIds: string[] }
  | { type: 'pong'; t: number };

/** Browser -> server */
export type ClientMessage =
  /** Only receive updates for these robots; '*' means all (map overview) */
  | { type: 'subscribe'; robots: string[] | '*' }
  | { type: 'ping'; t: number };

/** Silence after which a robot is shown as "Stale" (a second check besides Last Will, for display) */
export const STALE_AFTER_MS = 15_000;
