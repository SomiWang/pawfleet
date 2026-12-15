import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RobotLive, ServerMessage } from '@pawfleet/protocol/api';
import { WsHub } from '../src/ws/hub.ts';
import { REDIS_KEYS } from '../src/lib/redisKeys.ts';

class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: ServerMessage[] = [];
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {}
}

const fakeRedis = () =>
  ({ hgetall: async () => ({}), subscribe: async () => {}, on: () => {} }) as never;

const live = (id: string, lastSeen: number, x = 0): RobotLive => ({
  id, online: true, lastSeen, ts: lastSeen, state: 'patrolling', pos: { x, y: 0 }, heading: 0,
  battery: 50, speed: 1, missionId: null, waypointIndex: null,
});

describe('WsHub', () => {
  let hub: WsHub;
  beforeEach(async () => {
    vi.useFakeTimers();
    hub = new WsHub(fakeRedis(), fakeRedis(), { pushIntervalMs: 500, maxBufferedBytes: 1000 });
    await hub.start();
  });
  afterEach(() => {
    hub.stop();
    vi.useRealTimers();
  });

  const update = (...l: RobotLive[]) => hub.onRedisMessage(REDIS_KEYS.stateChannel, JSON.stringify(l));

  it('連上先收到快照，之後 500 ms 內同一台多次變動只推最新一次', () => {
    update(live('dog-001', 1));
    const ws = new FakeWs();
    hub.addClient(ws as never);
    expect(ws.sent[0]).toMatchObject({ type: 'snapshot', robots: [{ id: 'dog-001' }] });

    update(live('dog-001', 2, 1));
    update(live('dog-001', 3, 2));
    update(live('dog-002', 3));
    vi.advanceTimersByTime(500);
    expect(ws.sent).toHaveLength(2);
    const msg = ws.sent[1] as Extract<ServerMessage, { type: 'robots' }>;
    expect(msg.robots).toHaveLength(2);
    expect(msg.robots.find((r) => r.id === 'dog-001')!.pos).toEqual({ x: 2, y: 0 });

    vi.advanceTimersByTime(500);
    expect(ws.sent).toHaveLength(2); // 沒變動就不送
  });

  it('較舊的狀態（亂序）不會蓋掉較新的', () => {
    update(live('dog-001', 10, 5));
    update(live('dog-001', 9, 1));
    expect(hub.snapshot()[0]!.pos).toEqual({ x: 5, y: 0 });
  });

  it('只訂閱部分機器狗的客戶端只收到那幾台', () => {
    const ws = new FakeWs();
    hub.addClient(ws as never);
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'subscribe', robots: ['dog-002'] })));
    update(live('dog-001', 1), live('dog-002', 1));
    vi.advanceTimersByTime(500);
    const last = ws.sent.at(-1) as Extract<ServerMessage, { type: 'robots' }>;
    expect(last.robots.map((r) => r.id)).toEqual(['dog-002']);
  });

  it('慢客戶端這一輪跳過，變動保留到下一輪再送最新狀態', () => {
    const ws = new FakeWs();
    hub.addClient(ws as never);
    ws.bufferedAmount = 5000;
    update(live('dog-001', 1, 1));
    vi.advanceTimersByTime(500);
    expect(ws.sent).toHaveLength(1);
    expect(hub.stats.skippedSlowClient).toBe(1);
    ws.bufferedAmount = 0;
    update(live('dog-001', 2, 9));
    vi.advanceTimersByTime(500);
    const last = ws.sent.at(-1) as Extract<ServerMessage, { type: 'robots' }>;
    expect(last.robots).toEqual([expect.objectContaining({ id: 'dog-001', pos: { x: 9, y: 0 } })]);
  });

  it('事件立即推送，不等節流週期', () => {
    const ws = new FakeWs();
    hub.addClient(ws as never);
    hub.onRedisMessage(
      REDIS_KEYS.eventsChannel,
      JSON.stringify({ v: 1, robotId: 'dog-001', eventId: 'e', ts: 1, type: 'low_battery', severity: 'warning' }),
    );
    expect(ws.sent.at(-1)).toMatchObject({ type: 'event', event: { type: 'low_battery' } });
  });
});
