import { useCallback, useEffect, useRef, useState } from 'react';
import type { Point, RobotEvent } from '@pawfleet/protocol';
import type { CommandView, ConfigView, RobotInfo, RobotLive, RobotView, ServerMessage } from '@pawfleet/protocol/api';
import type { Area, Elevator, Floor, Obstacle, Route } from '@pawfleet/protocol/site';

export interface SiteData {
  site: { name: string; width: number; height: number };
  floors: Floor[];
  areas: Area[];
  obstacles: Obstacle[];
  elevators: Elevator[];
  routes: Route[];
  docks: Point[];
  dockFloor: number;
}

export type ConnState = 'connecting' | 'open' | 'reconnecting';

export interface FleetData {
  site: SiteData | null;
  info: Map<string, RobotInfo>;
  live: Map<string, RobotLive>;
  events: RobotEvent[];
  conn: ConnState;
  /** Server time minus local time, so "time since last update" is not thrown off by the computer's clock */
  clockOffset: number;
  /** When the last push arrived (local time) */
  lastUpdate: number;
  /** Commands (commandId -> latest status), from REST history + live WebSocket updates */
  commands: Map<string, CommandView>;
  configs: Map<string, ConfigView>;
  upsertCommands: (list: CommandView[]) => void;
  upsertConfig: (c: ConfigView) => void;
}

const MAX_COMMANDS = 2000;
const STATUS_RANK: Record<CommandView['status'], number> = {
  queued: 0, sent: 1, received: 2, timed_out: 3, completed: 4, failed: 4, rejected: 4,
};

/** Merge command status: a command only moves forward (REST and WebSocket may arrive in any order) */
function mergeCommands(prev: Map<string, CommandView>, list: CommandView[]): Map<string, CommandView> {
  const next = new Map(prev);
  for (const c of list) {
    const cur = next.get(c.id);
    if (!cur || STATUS_RANK[c.status] >= STATUS_RANK[cur.status]) next.set(c.id, cur ? { ...c, attempts: Math.max(c.attempts, cur.attempts) } : c);
  }
  if (next.size > MAX_COMMANDS) {
    const sorted = [...next.values()].sort((a, b) => b.issuedAt - a.issuedAt).slice(0, MAX_COMMANDS);
    return new Map(sorted.map((c) => [c.id, c]));
  }
  return next;
}

const MAX_EVENTS = 200;

/**
 * Loads the site, robot list and recent events, then follows live updates over WebSocket.
 * Reconnects with exponential backoff on disconnect; after reconnecting the server sends a full snapshot first, so the UI realigns itself.
 */
export function useFleet(): FleetData {
  const [site, setSite] = useState<SiteData | null>(null);
  const [info, setInfo] = useState<Map<string, RobotInfo>>(new Map());
  const [live, setLive] = useState<Map<string, RobotLive>>(new Map());
  const [events, setEvents] = useState<RobotEvent[]>([]);
  const [conn, setConn] = useState<ConnState>('connecting');
  const [clockOffset, setClockOffset] = useState(0);
  const [lastUpdate, setLastUpdate] = useState(0);
  const knownIds = useRef(new Set<string>());
  const [commands, setCommands] = useState<Map<string, CommandView>>(new Map());
  const [configs, setConfigs] = useState<Map<string, ConfigView>>(new Map());
  const upsertCommands = useCallback((list: CommandView[]) => setCommands((prev) => mergeCommands(prev, list)), []);
  const upsertConfig = useCallback(
    (c: ConfigView) =>
      setConfigs((prev) => {
        const cur = prev.get(c.robotId);
        // Older versions do not overwrite newer ones
        if (cur && cur.desiredVersion > c.desiredVersion) return prev;
        if (cur && cur.desiredVersion === c.desiredVersion && cur.reportedVersion > c.reportedVersion) return prev;
        return new Map(prev).set(c.robotId, c);
      }),
    [],
  );

  const loadRobots = async () => {
    const robots = (await (await fetch('/api/robots')).json()) as RobotView[];
    setInfo(new Map(robots.map((r) => [r.id, { id: r.id, name: r.name, model: r.model, firmware: r.firmware, groupName: r.groupName, dock: r.dock ?? null }])));
    robots.forEach((r) => knownIds.current.add(r.id));
  };

  useEffect(() => {
    void fetch('/api/site').then((r) => r.json()).then(setSite);
    void loadRobots();
    void fetch('/api/events?limit=50').then((r) => r.json()).then((e: RobotEvent[]) => setEvents(e));
  }, []);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let attempt = 0;
    let timer: number | undefined;
    let closed = false;

    const connect = () => {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(`${proto}://${location.host}/ws`);
      ws.onopen = () => {
        attempt = 0;
        setConn('open');
      };
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data as string) as ServerMessage;
        if (msg.type === 'snapshot' || msg.type === 'robots') {
          setClockOffset(msg.serverTime - Date.now());
          setLastUpdate(Date.now());
          let unknown = false;
          setLive((prev) => {
            const next = msg.type === 'snapshot' ? new Map<string, RobotLive>() : new Map(prev);
            for (const r of msg.robots) {
              next.set(r.id, r);
              if (!knownIds.current.has(r.id)) unknown = true;
            }
            return next;
          });
          // A robot we have not seen (just auto-registered) appears: reload the list to get its name and dock
          if (unknown) void loadRobots();
        } else if (msg.type === 'event') {
          setEvents((prev) => [msg.event, ...prev].slice(0, MAX_EVENTS));
        } else if (msg.type === 'command') {
          upsertCommands([msg.command]);
        } else if (msg.type === 'config') {
          upsertConfig(msg.config);
        } else if (msg.type === 'removed') {
          setLive((prev) => {
            const next = new Map(prev);
            msg.robotIds.forEach((id) => next.delete(id));
            return next;
          });
        }
      };
      ws.onclose = () => {
        if (closed) return;
        setConn('reconnecting');
        const delay = Math.random() * Math.min(10_000, 500 * 2 ** attempt++);
        timer = window.setTimeout(connect, delay);
      };
    };
    connect();
    return () => {
      closed = true;
      window.clearTimeout(timer);
      ws?.close();
    };
  }, []);

  return { site, info, live, events, conn, clockOffset, lastUpdate, commands, configs, upsertCommands, upsertConfig };
}

/** Triggers a re-render every second so time-based displays ("updated X ago", "Stale") keep moving */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
}
