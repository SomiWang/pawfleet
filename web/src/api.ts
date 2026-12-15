import type { CommandType, RobotConfig } from '@pawfleet/protocol';
import type { CommandView, ConfigView } from '@pawfleet/protocol/api';

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const details = Array.isArray(data.details) ? `: ${data.details.join('; ')}` : '';
    throw new Error(`${data.error ?? res.statusText}${details}`);
  }
  return data as T;
}

export const api = {
  issueCommand: (robotId: string, type: CommandType, params?: Record<string, unknown>) =>
    call<CommandView>('POST', `/api/robots/${robotId}/commands`, params ? { type, params } : { type }),
  listCommands: (robotId: string) => call<CommandView[]>('GET', `/api/robots/${robotId}/commands?limit=20`),
  fleetEstop: () => call<CommandView[]>('POST', '/api/fleet/estop', {}),
  getConfig: (robotId: string) => call<ConfigView>('GET', `/api/robots/${robotId}/config`),
  updateConfig: (robotId: string, patch: RobotConfig) => call<ConfigView>('PUT', `/api/robots/${robotId}/config`, patch),
};
