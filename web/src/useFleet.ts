import { useCallback, useEffect, useRef, useState } from 'react';
import type { Point, RobotEvent } from '@pawfleet/protocol';
import type { CommandView, ConfigView, RobotInfo, RobotLive, RobotView, ServerMessage } from '@pawfleet/protocol/api';
import type { Area, Route } from '@pawfleet/protocol/site';

export interface SiteData {
  site: { name: string; width: number; height: number };
  areas: Area[];
  routes: Route[];
  docks: Point[];
}

export type ConnState = 'connecting' | 'open' | 'reconnecting';

export interface FleetData {
  site: SiteData | null;
  info: Map<string, RobotInfo>;
  live: Map<string, RobotLive>;
  events: RobotEvent[];
  conn: ConnState;
  /** 伺服器時間 − 本機時間，用來判斷「多久沒更新」時不受電腦時鐘誤差影響 */
  clockOffset: number;
  /** 最近一次收到推播的時間（本機） */
  lastUpdate: number;
  /** 指令（commandId → 最新狀態），來源是 REST 歷史 + WebSocket 即時更新 */
  commands: Map<string, CommandView>;
  configs: Map<string, ConfigView>;
  upsertCommands: (list: CommandView[]) => void;
  upsertConfig: (c: ConfigView) => void;
}

const MAX_COMMANDS = 2000;
const STATUS_RANK: Record<CommandView['status'], number> = {
  queued: 0, sent: 1, received: 2, timed_out: 3, completed: 4, failed: 4, rejected: 4,
};

/** 合併指令狀態：同一個指令只往前走（REST 與 WebSocket 到達順序不一定） */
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
 * 載入場域、機器人清單、近期事件，然後用 WebSocket 接即時更新。
 * 斷線時指數退避重連，重連後伺服器會先送完整快照，畫面自動對齊。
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
        // 版本較舊的不覆蓋
        if (cur && cur.desiredVersion > c.desiredVersion) return prev;
        if (cur && cur.desiredVersion === c.desiredVersion && cur.reportedVersion > c.reportedVersion) return prev;
        return new Map(prev).set(c.robotId, c);
      }),
    [],
  );

  const loadRobots = async () => {
    const robots = (await (await fetch('/api/robots')).json()) as RobotView[];
    setInfo(new Map(robots.map((r) => [r.id, { id: r.id, name: r.name, model: r.model, firmware: r.firmware, groupName: r.groupName }])));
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
          // 出現沒看過的機器狗（剛自動登記）就重新載入清單拿名稱
          if (unknown) void loadRobots();
        } else if (msg.type === 'event') {
          setEvents((prev) => [msg.event, ...prev].slice(0, MAX_EVENTS));
        } else if (msg.type === 'command') {
          upsertCommands([msg.command]);
        } else if (msg.type === 'config') {
          upsertConfig(msg.config);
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

/** 每秒觸發一次重繪，讓「多久前更新」「失聯」這類跟時間有關的顯示會動 */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
}
