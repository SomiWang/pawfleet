import type { RobotState } from '@pawfleet/protocol';
import { STALE_AFTER_MS, type RobotLive } from '@pawfleet/protocol/api';

export type DisplayState = RobotState | 'offline' | 'stale' | 'unknown';

export const STATE_LABEL: Record<DisplayState, string> = {
  patrolling: 'Patrolling',
  returning: 'Returning',
  charging: 'Charging',
  idle: 'Idle',
  paused: 'Paused',
  estopped: 'E-stopped',
  fault: 'Fault',
  offline: 'Offline',
  stale: 'Stale',
  unknown: 'Unknown',
};

export const STATE_COLOR: Record<DisplayState, string> = {
  patrolling: '#1f9d55',
  returning: '#2f6fed',
  charging: '#0e9aa7',
  idle: '#7a8699',
  paused: '#d69e2e',
  estopped: '#d64545',
  fault: '#e8590c',
  offline: '#b8bfca',
  stale: '#9aa3b0',
  unknown: '#b8bfca',
};

/** Convert backend live state into the state shown on screen; serverNow is already corrected for clock skew */
export function displayState(live: RobotLive | null | undefined, serverNow: number): DisplayState {
  if (!live) return 'unknown';
  if (!live.online) return 'offline';
  if (serverNow - live.lastSeen > STALE_AFTER_MS) return 'stale';
  return live.state ?? 'unknown';
}

export const STATE_ORDER: DisplayState[] = [
  'fault', 'estopped', 'stale', 'offline', 'returning', 'paused', 'patrolling', 'charging', 'idle', 'unknown',
];
