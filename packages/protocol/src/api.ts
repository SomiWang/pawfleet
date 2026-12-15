import type { Point, RobotEvent, RobotState } from './index.ts';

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

/** 伺服器 → 瀏覽器 */
export type ServerMessage =
  | { type: 'snapshot'; robots: RobotLive[]; serverTime: number }
  | { type: 'robots'; robots: RobotLive[]; serverTime: number }
  | { type: 'event'; event: RobotEvent }
  | { type: 'pong'; t: number };

/** 瀏覽器 → 伺服器 */
export type ClientMessage =
  /** 只收這些機器狗的更新；'*' 表示全部（地圖總覽） */
  | { type: 'subscribe'; robots: string[] | '*' }
  | { type: 'ping'; t: number };

/** 多久沒收到任何訊息就視為「失聯」（Last Will 之外的第二道判斷，前端顯示用） */
export const STALE_AFTER_MS = 15_000;
