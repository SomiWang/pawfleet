import type { CommandType, RobotConfig } from '@pawfleet/protocol';
import type {
  AssignMissionResponse,
  CommandView,
  ConfigView,
  CreateMissionRequest,
  MissionRunView,
  MissionView,
  SimulatorSettings,
} from '@pawfleet/protocol/api';

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = res.status === 204 ? {} : await res.json().catch(() => ({}));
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
  fleetReturnToDock: () => call<CommandView[]>('POST', '/api/fleet/return-to-dock', {}),
  listMissions: () => call<MissionView[]>('GET', '/api/missions'),
  createMission: (m: CreateMissionRequest) => call<MissionView>('POST', '/api/missions', m),
  deleteMission: (id: string) => call<unknown>('DELETE', `/api/missions/${id}`),
  assignMission: (id: string, robotIds: string[]) =>
    call<AssignMissionResponse>('POST', `/api/missions/${id}/assign`, { robotIds }),
  missionRuns: (id: string) => call<MissionRunView[]>('GET', `/api/missions/${id}/runs`),
  getSimulator: () => call<SimulatorSettings>('GET', '/api/demo/simulator'),
  setSimulator: (patch: Partial<SimulatorSettings>) => call<SimulatorSettings>('POST', '/api/demo/simulator', patch),
  getConfig: (robotId: string) => call<ConfigView>('GET', `/api/robots/${robotId}/config`),
  updateConfig: (robotId: string, patch: RobotConfig) => call<ConfigView>('PUT', `/api/robots/${robotId}/config`, patch),
};
