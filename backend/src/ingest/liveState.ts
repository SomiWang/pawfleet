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
    floor: 1,
    heading: 0,
    battery: null,
    speed: 0,
    missionId: null,
    waypointIndex: null,
  };
}

/** Apply one telemetry sample. Returns false for stale data (arrived out of order), which is not applied */
export function applyTelemetry(live: RobotLive, t: Telemetry, receivedAt: number): boolean {
  if (live.ts !== null && t.ts < live.ts) return false;
  live.ts = t.ts;
  live.lastSeen = receivedAt;
  live.online = true; // telemetry means online (status and telemetry use different topics, so arrival order is not guaranteed)
  live.state = t.state;
  live.pos = t.pos;
  live.floor = t.floor ?? 1;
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
