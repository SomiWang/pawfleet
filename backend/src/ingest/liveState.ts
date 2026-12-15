import type { RobotLive } from '@pawfleet/protocol/api';
import type { StatusMessage, Telemetry } from '@pawfleet/protocol';

export function emptyLive(id: string, now: number): RobotLive {
  return {
    id,
    online: false,
    lastSeen: now,
    ts: null,
    state: null,
    pos: null,
    heading: 0,
    battery: null,
    speed: 0,
    missionId: null,
    waypointIndex: null,
  };
}

/** 套用一筆遙測。回傳 false 表示是過時的資料（亂序到達），不更新 */
export function applyTelemetry(live: RobotLive, t: Telemetry, receivedAt: number): boolean {
  if (live.ts !== null && t.ts < live.ts) return false;
  live.ts = t.ts;
  live.lastSeen = receivedAt;
  live.online = true; // 有遙測就代表在線（status 與 telemetry 在不同 topic，到達順序不保證）
  live.state = t.state;
  live.pos = t.pos;
  live.heading = t.heading;
  live.battery = t.battery;
  live.speed = t.speed;
  live.missionId = t.missionId ?? null;
  live.waypointIndex = t.waypointIndex ?? null;
  return true;
}

export function applyStatus(live: RobotLive, s: StatusMessage, receivedAt: number): void {
  live.online = s.online;
  live.lastSeen = receivedAt;
  if (!s.online) live.speed = 0;
}
