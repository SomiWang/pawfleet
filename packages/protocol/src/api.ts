import type { AckReason, CommandType, Point, RobotConfig, RobotEvent, RobotState } from './index.ts';

/**
 * 後端 ↔ 瀏覽器（REST、WebSocket）的資料格式。
 * 與 MQTT 協定分開：瀏覽器看到的是後端整理過的「最新狀態」，不是機器人的原始訊息。
 */

/** 一台機器狗目前的狀態（存在 Redis，推給瀏覽器） */
export interface RobotLive {
  id: string;
  online: boolean;
  /** 後端最後一次收到這台任何訊息的時間（epoch ms） */
  lastSeen: number;
  /** 最後一筆遙測的機器人端時間；沒有遙測時為 null */
  ts: number | null;
  state: RobotState | null;
  pos: Point | null;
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
}

export type RobotView = RobotInfo & { live: RobotLive | null };

/** 雲端指令狀態（對應 commands 資料表與 docs/protocol.md 的狀態機） */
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
  /** 覆寫預設有效期（毫秒），1 秒～5 分鐘 */
  ttlMs?: number;
}

/** 參數同步狀態：desired 是雲端要的，reported 是機器人實際套用的 */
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

/** 伺服器 → 瀏覽器 */
export type ServerMessage =
  | { type: 'snapshot'; robots: RobotLive[]; serverTime: number }
  | { type: 'robots'; robots: RobotLive[]; serverTime: number }
  | { type: 'event'; event: RobotEvent }
  | { type: 'command'; command: CommandView }
  | { type: 'config'; config: ConfigView }
  | { type: 'pong'; t: number };

/** 瀏覽器 → 伺服器 */
export type ClientMessage =
  /** 只收這些機器狗的更新；'*' 表示全部（地圖總覽） */
  | { type: 'subscribe'; robots: string[] | '*' }
  | { type: 'ping'; t: number };

/** 多久沒收到任何訊息就視為「失聯」（Last Will 之外的第二道判斷，前端顯示用） */
export const STALE_AFTER_MS = 15_000;
