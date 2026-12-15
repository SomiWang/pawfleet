import type { RobotState } from '@pawfleet/protocol';
import { STALE_AFTER_MS, type RobotLive } from '@pawfleet/protocol/api';

export type DisplayState = RobotState | 'offline' | 'stale' | 'unknown';

export const STATE_LABEL: Record<DisplayState, string> = {
  patrolling: '巡檢中',
  returning: '返航中',
  charging: '充電中',
  idle: '待命',
  paused: '暫停',
  estopped: '急停',
  fault: '異常',
  offline: '離線',
  stale: '失聯',
  unknown: '未知',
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

/** 把後端的即時狀態轉成畫面要顯示的狀態；serverNow 已校正時鐘差 */
export function displayState(live: RobotLive | null | undefined, serverNow: number): DisplayState {
  if (!live) return 'unknown';
  if (!live.online) return 'offline';
  if (serverNow - live.lastSeen > STALE_AFTER_MS) return 'stale';
  return live.state ?? 'unknown';
}

export const STATE_ORDER: DisplayState[] = [
  'fault', 'estopped', 'stale', 'offline', 'returning', 'paused', 'patrolling', 'charging', 'idle', 'unknown',
];
