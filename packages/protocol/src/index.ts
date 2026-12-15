/**
 * PawFleet 通訊協定 v1 的 TypeScript 型別。
 * 權威規格是 docs/schemas/*.schema.json，這裡的型別必須與之一致；
 * simulator 的測試會用 schema 驗證實際產生的訊息，確保兩者沒有漂移。
 */

export const PROTOCOL_VERSION = 1 as const;

export type RobotState =
  | 'idle'
  | 'patrolling'
  | 'returning'
  | 'charging'
  | 'paused'
  | 'estopped'
  | 'fault';

export interface Point {
  x: number;
  y: number;
}

export interface RobotConfig {
  /** 巡檢速度 m/s */
  patrolSpeed?: number;
  /** 電量低於此值自動返航（%） */
  returnBatteryThreshold?: number;
  telemetryIntervalMs?: number;
}

export interface Telemetry {
  v: 1;
  robotId: string;
  ts: number;
  seq: number;
  pos: Point;
  heading: number;
  battery: number;
  speed: number;
  state: RobotState;
  missionId?: string | null;
  waypointIndex?: number | null;
}

export interface StatusMessage {
  v: 1;
  robotId: string;
  online: boolean;
  reason: 'connected' | 'graceful' | 'lwt';
  ts?: number;
  model?: string;
  firmware?: string;
}

export type EventType =
  | 'low_battery'
  | 'fall_detected'
  | 'recovered'
  | 'mission_started'
  | 'mission_completed'
  | 'mission_aborted'
  | 'charging_started'
  | 'charging_completed'
  | 'estop_engaged'
  | 'estop_released';

export type Severity = 'info' | 'warning' | 'critical';

export interface RobotEvent {
  v: 1;
  robotId: string;
  eventId: string;
  ts: number;
  type: EventType;
  severity: Severity;
  data?: Record<string, unknown>;
}

export type CommandType =
  | 'pause'
  | 'resume'
  | 'return_to_dock'
  | 'estop'
  | 'release_estop'
  | 'set_speed'
  | 'start_mission'
  | 'cancel_mission';

export interface StartMissionParams {
  missionId: string;
  waypoints: Point[];
  loop?: boolean;
}

export interface Command {
  v: 1;
  commandId: string;
  type: CommandType;
  params?: Record<string, unknown>;
  issuedAt: number;
  expiresAt: number;
  priority: 'normal' | 'emergency';
  attempt: number;
}

export type AckStatus = 'received' | 'completed' | 'failed' | 'rejected';
export type AckReason = 'expired' | 'invalid_state' | 'unknown_command' | 'invalid_params' | 'estopped';

export interface CommandAck {
  v: 1;
  robotId: string;
  commandId: string;
  status: AckStatus;
  reason?: AckReason;
  duplicate?: boolean;
  ts: number;
}

export interface ConfigDesired {
  v: 1;
  version: number;
  ts: number;
  config: RobotConfig;
}

export interface ConfigReported {
  v: 1;
  robotId: string;
  version: number;
  ts: number;
  config: RobotConfig;
  rejected?: string[];
}

/** 終態：收到後不會再有同一 commandId 的 ack 改變結果 */
export const TERMINAL_ACK: ReadonlySet<AckStatus> = new Set(['completed', 'failed', 'rejected']);

/** 預設指令有效期（毫秒）。estop 雖然有 expiresAt，但機器人不看它。 */
export const DEFAULT_COMMAND_TTL_MS: Record<CommandType, number> = {
  pause: 10_000,
  resume: 10_000,
  return_to_dock: 30_000,
  estop: 60_000,
  release_estop: 10_000,
  set_speed: 10_000,
  start_mission: 30_000,
  cancel_mission: 10_000,
};

/**
 * 每種指令在哪些機器人狀態下可以執行。機器人端以此為準（不合法回 rejected/invalid_state），
 * 前端用同一份表決定按鈕能不能按，兩邊不會不一致。
 */
export const COMMAND_ALLOWED_STATES: Record<CommandType, ReadonlySet<RobotState> | 'any'> = {
  pause: new Set(['patrolling', 'returning']),
  resume: new Set(['paused']),
  return_to_dock: new Set(['idle', 'patrolling', 'returning', 'charging', 'paused']),
  estop: 'any',
  release_estop: new Set(['estopped']),
  set_speed: new Set(['idle', 'patrolling', 'returning', 'charging', 'paused']),
  start_mission: new Set(['idle', 'paused', 'charging']),
  cancel_mission: new Set(['patrolling', 'paused']),
};

export function commandAllowed(type: CommandType, state: RobotState | null | undefined): boolean {
  const allowed = COMMAND_ALLOWED_STATES[type];
  if (allowed === 'any') return true;
  return state != null && allowed.has(state);
}

/** 雲端重送間隔（毫秒）：急停要更積極 */
export const COMMAND_RETRY_MS = { normal: 2000, emergency: 500 } as const;

export const COMMAND_TYPES = Object.keys(DEFAULT_COMMAND_TTL_MS) as CommandType[];

// ─── Topics ───────────────────────────────────────────────

export const topics = {
  telemetry: (robotId: string) => `fleet/${robotId}/telemetry`,
  status: (robotId: string) => `fleet/${robotId}/status`,
  event: (robotId: string) => `fleet/${robotId}/event`,
  cmd: (robotId: string) => `fleet/${robotId}/cmd`,
  cmdAck: (robotId: string) => `fleet/${robotId}/cmd/ack`,
  configDesired: (robotId: string) => `fleet/${robotId}/config/desired`,
  configReported: (robotId: string) => `fleet/${robotId}/config/reported`,
} as const;

/** 後端訂閱用的萬用 topic；加上 $share/{group}/ 前綴即可多 worker 分攤 */
export const wildcard = {
  telemetry: 'fleet/+/telemetry',
  status: 'fleet/+/status',
  event: 'fleet/+/event',
  cmdAck: 'fleet/+/cmd/ack',
  configReported: 'fleet/+/config/reported',
} as const;

export function shared(group: string, topic: string): string {
  return `$share/${group}/${topic}`;
}

export type TopicKind = keyof typeof topics;

const TOPIC_RE = /^fleet\/([a-z0-9][a-z0-9-]{1,62})\/(telemetry|status|event|cmd|cmd\/ack|config\/desired|config\/reported)$/;
const KIND_BY_SUFFIX: Record<string, TopicKind> = {
  telemetry: 'telemetry',
  status: 'status',
  event: 'event',
  cmd: 'cmd',
  'cmd/ack': 'cmdAck',
  'config/desired': 'configDesired',
  'config/reported': 'configReported',
};

/** 解析 topic，取得 robotId 與種類；不符合規格回傳 null */
export function parseTopic(topic: string): { robotId: string; kind: TopicKind } | null {
  const m = TOPIC_RE.exec(topic);
  if (!m) return null;
  return { robotId: m[1]!, kind: KIND_BY_SUFFIX[m[2]!]! };
}

export const ROBOT_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
