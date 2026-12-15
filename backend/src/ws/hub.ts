import type { Redis } from 'ioredis';
import type { WebSocket } from 'ws';
import type { RobotEvent } from '@pawfleet/protocol';
import type { ClientMessage, CommandView, ConfigView, RobotLive, ServerMessage } from '@pawfleet/protocol/api';
import { REDIS_KEYS } from '../lib/redisKeys.ts';

interface Client {
  ws: WebSocket;
  /** null = 全部 */
  filter: Set<string> | null;
  /** 這個客戶端還沒收到的變動 */
  pending: Set<string>;
  skippedTicks: number;
}

/**
 * WebSocket 推播中心（每個 API 實例一個）：
 * - 從 Redis pub/sub 收 ingest 廣播的狀態變動，合併到自己的記憶體快照。
 * - 每 pushIntervalMs 把每個客戶端「還沒收到的變動」一次送出（同一台在這段時間變動多次只送最新一次）。
 * - 客戶端可以只訂閱部分機器狗（例如詳細頁），減少流量。
 * - 慢客戶端（送不出去的資料堆太多）這一輪先跳過，變動留著，下一輪送最新狀態，不會無限堆積記憶體。
 */
export class WsHub {
  private readonly state = new Map<string, RobotLive>();
  private readonly clients = new Set<Client>();
  private timer: NodeJS.Timeout | null = null;
  readonly stats = { pushedMessages: 0, pushedRobots: 0, skippedSlowClient: 0, events: 0 };

  constructor(
    private readonly redis: Redis,
    /** pub/sub 需要專用連線 */
    private readonly sub: Redis,
    private readonly opts: { pushIntervalMs: number; maxBufferedBytes: number },
  ) {}

  async start(): Promise<void> {
    // 先訂閱再讀快照，避免兩者之間的變動漏掉（重複收到沒關係，以 ts 較新的為準）
    this.sub.on('message', (channel, message) => this.onRedisMessage(channel, message));
    await this.sub.subscribe(
      REDIS_KEYS.stateChannel,
      REDIS_KEYS.eventsChannel,
      REDIS_KEYS.commandsChannel,
      REDIS_KEYS.configChannel,
    );
    const saved = await this.redis.hgetall(REDIS_KEYS.state);
    for (const json of Object.values(saved)) this.merge(JSON.parse(json) as RobotLive);
    this.timer = setInterval(() => this.push(), this.opts.pushIntervalMs);
  }

  /** 測試用：直接注入變動 */
  onRedisMessage(channel: string, message: string): void {
    if (channel === REDIS_KEYS.stateChannel) {
      for (const l of JSON.parse(message) as RobotLive[]) {
        if (this.merge(l)) for (const c of this.clients) if (!c.filter || c.filter.has(l.id)) c.pending.add(l.id);
      }
    } else if (channel === REDIS_KEYS.eventsChannel) {
      // 事件量低且重要，立即推送不節流
      const event = JSON.parse(message) as RobotEvent;
      this.stats.events++;
      const out = JSON.stringify({ type: 'event', event } satisfies ServerMessage);
      for (const c of this.clients) if (!c.filter || c.filter.has(event.robotId)) this.send(c, out);
    } else if (channel === REDIS_KEYS.commandsChannel) {
      // 指令狀態變動：使用者正在等結果，立即推送
      const command = JSON.parse(message) as CommandView;
      const out = JSON.stringify({ type: 'command', command } satisfies ServerMessage);
      for (const c of this.clients) if (!c.filter || c.filter.has(command.robotId)) this.send(c, out);
    } else if (channel === REDIS_KEYS.configChannel) {
      const config = JSON.parse(message) as ConfigView;
      const out = JSON.stringify({ type: 'config', config } satisfies ServerMessage);
      for (const c of this.clients) if (!c.filter || c.filter.has(config.robotId)) this.send(c, out);
    }
  }

  /** 回傳是否有更新 */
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
