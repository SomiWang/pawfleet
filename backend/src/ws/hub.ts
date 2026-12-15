import type { Redis } from 'ioredis';
import type { WebSocket } from 'ws';
import type { RobotEvent } from '@pawfleet/protocol';
import type { ClientMessage, CommandView, ConfigView, RobotLive, ServerMessage } from '@pawfleet/protocol/api';
import { REDIS_KEYS } from '../lib/redisKeys.ts';

interface Client {
  ws: WebSocket;
  /** null = all */
  filter: Set<string> | null;
  /** Changes this client has not received yet */
  pending: Set<string>;
  skippedTicks: number;
}

/**
 * WebSocket push hub (one per API instance):
 * - Receives state changes broadcast by ingest over Redis pub/sub and merges them into its in-memory snapshot.
 * - Every pushIntervalMs, sends each client its pending changes at once (a robot that changed several times in that window is sent only once, with the latest state).
 * - A client can subscribe to only some robots (e.g. the detail view) to cut traffic.
 * - Slow clients (too much unsent data) are skipped this round; changes are kept and the next round sends the latest state, so memory never grows without bound.
 */
export class WsHub {
  private readonly state = new Map<string, RobotLive>();
  private readonly clients = new Set<Client>();
  private timer: NodeJS.Timeout | null = null;
  readonly stats = { pushedMessages: 0, pushedRobots: 0, skippedSlowClient: 0, events: 0 };

  constructor(
    private readonly redis: Redis,
    /** pub/sub needs a dedicated connection */
    private readonly sub: Redis,
    private readonly opts: { pushIntervalMs: number; maxBufferedBytes: number },
  ) {}

  async start(): Promise<void> {
    // Subscribe before reading the snapshot so no change in between is missed (duplicates are fine; the newer ts wins)
    this.sub.on('message', (channel, message) => this.onRedisMessage(channel, message));
    await this.sub.subscribe(
      REDIS_KEYS.stateChannel,
      REDIS_KEYS.eventsChannel,
      REDIS_KEYS.commandsChannel,
      REDIS_KEYS.configChannel,
      REDIS_KEYS.removedChannel,
    );
    const saved = await this.redis.hgetall(REDIS_KEYS.state);
    for (const json of Object.values(saved)) this.merge(JSON.parse(json) as RobotLive);
    this.timer = setInterval(() => this.push(), this.opts.pushIntervalMs);
  }

  /** For tests: inject changes directly */
  onRedisMessage(channel: string, message: string): void {
    if (channel === REDIS_KEYS.stateChannel) {
      for (const l of JSON.parse(message) as RobotLive[]) {
        if (this.merge(l)) for (const c of this.clients) if (!c.filter || c.filter.has(l.id)) c.pending.add(l.id);
      }
    } else if (channel === REDIS_KEYS.eventsChannel) {
      // Events are low-rate and important: push immediately, no throttling
      const event = JSON.parse(message) as RobotEvent;
      this.stats.events++;
      const out = JSON.stringify({ type: 'event', event } satisfies ServerMessage);
      for (const c of this.clients) if (!c.filter || c.filter.has(event.robotId)) this.send(c, out);
    } else if (channel === REDIS_KEYS.commandsChannel) {
      // Command status changes: the user is waiting for the result, push immediately
      const command = JSON.parse(message) as CommandView;
      const out = JSON.stringify({ type: 'command', command } satisfies ServerMessage);
      for (const c of this.clients) if (!c.filter || c.filter.has(command.robotId)) this.send(c, out);
    } else if (channel === REDIS_KEYS.removedChannel) {
      const ids = (JSON.parse(message) as string[]).filter((id) => this.state.delete(id));
      if (ids.length === 0) return;
      for (const c of this.clients) ids.forEach((id) => c.pending.delete(id));
      const out = JSON.stringify({ type: 'removed', robotIds: ids } satisfies ServerMessage);
      for (const c of this.clients) this.send(c, out);
    } else if (channel === REDIS_KEYS.configChannel) {
      const config = JSON.parse(message) as ConfigView;
      const out = JSON.stringify({ type: 'config', config } satisfies ServerMessage);
      for (const c of this.clients) if (!c.filter || c.filter.has(config.robotId)) this.send(c, out);
    }
  }

  /** Returns whether anything was updated */
  private merge(l: RobotLive): boolean {
    const cur = this.state.get(l.id);
    if (cur && cur.lastSeen > l.lastSeen) return false;
    this.state.set(l.id, l);
    return true;
  }

  addClient(ws: WebSocket): void {
    const client: Client = { ws, filter: null, pending: new Set(), skippedTicks: 0 };
    this.clients.add(client);
    this.sendSnapshot(client);
    ws.on('message', (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString()) as ClientMessage;
      } catch {
        return;
      }
      if (msg.type === 'ping') this.send(client, JSON.stringify({ type: 'pong', t: msg.t } satisfies ServerMessage));
      if (msg.type === 'subscribe') {
        client.filter = msg.robots === '*' ? null : new Set(msg.robots.slice(0, 5000));
        client.pending.clear();
        this.sendSnapshot(client);
      }
    });
    ws.on('close', () => this.clients.delete(client));
    ws.on('error', () => this.clients.delete(client));
  }

  private sendSnapshot(c: Client): void {
    const robots = [...this.state.values()].filter((l) => !c.filter || c.filter.has(l.id));
    this.send(c, JSON.stringify({ type: 'snapshot', robots, serverTime: Date.now() } satisfies ServerMessage));
  }

  private push(): void {
    const now = Date.now();
    for (const c of this.clients) {
      if (c.pending.size === 0) continue;
      if (c.ws.bufferedAmount > this.opts.maxBufferedBytes) {
        c.skippedTicks++;
        this.stats.skippedSlowClient++;
        continue;
      }
      const robots: RobotLive[] = [];
      for (const id of c.pending) {
        const l = this.state.get(id);
        if (l) robots.push(l);
      }
      c.pending.clear();
      this.send(c, JSON.stringify({ type: 'robots', robots, serverTime: now } satisfies ServerMessage));
      this.stats.pushedMessages++;
      this.stats.pushedRobots += robots.length;
    }
  }

  private send(c: Client, data: string): void {
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(data);
  }

  snapshot(): RobotLive[] {
    return [...this.state.values()];
  }

  get clientCount(): number {
    return this.clients.size;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    for (const c of this.clients) c.ws.close(1001, 'server shutting down');
  }
}
