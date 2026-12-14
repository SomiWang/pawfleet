import { describe, expect, it, beforeEach } from 'vitest';
import type { Command, CommandAck, ConfigReported, RobotEvent } from '@pawfleet/protocol';
import { RobotModel } from '../src/robot.ts';
import { validate } from './schemas.ts';

const DOCK = { x: 10, y: 70 };

function setup(opts: Partial<ConstructorParameters<typeof RobotModel>[0]> = {}) {
  const acks: CommandAck[] = [];
  const events: RobotEvent[] = [];
  const reported: ConfigReported[] = [];
  const robot = new RobotModel(
    { id: 'dog-001', dock: DOCK, start: { x: 10, y: 10 }, rng: () => 0.99, ...opts },
    { ack: (a) => acks.push(a), event: (e) => events.push(e), reported: (r) => reported.push(r) },
  );
  return { robot, acks, events, reported };
}

let n = 0;
function cmd(type: Command['type'], now: number, extra: Partial<Command> = {}): Command {
  n++;
  return {
    v: 1,
    commandId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    type,
    issuedAt: now,
    expiresAt: now + 10_000,
    priority: type === 'estop' ? 'emergency' : 'normal',
    attempt: 1,
    ...extra,
  };
}

const mission = { missionId: 'm-1', waypoints: [{ x: 20, y: 10 }, { x: 20, y: 20 }], loop: false };

describe('指令', () => {
  let t: ReturnType<typeof setup>;
  const now = 1_700_000_000_000;
  beforeEach(() => (t = setup()));

  it('收到指令先回 received，執行後回 completed', () => {
    t.robot.handleCommand(cmd('start_mission', now, { params: mission }), now);
    expect(t.acks.map((a) => a.status)).toEqual(['received', 'completed']);
    expect(t.robot.state).toBe('patrolling');
  });

  it('同一個 commandId 重送不會執行第二次，只重發結果並標 duplicate', () => {
    const c = cmd('start_mission', now, { params: mission });
    t.robot.handleCommand(c, now);
    t.robot.handleCommand({ ...c, type: 'pause' }, now); // pause 剛好合法，若沒去重會被執行
    t.robot.handleCommand({ ...c, attempt: 2 }, now + 2000);
    expect(t.robot.state).toBe('patrolling');
    expect(t.acks.slice(2)).toMatchObject([
      { status: 'completed', duplicate: true },
      { status: 'completed', duplicate: true },
    ]);
    expect(t.events.filter((e) => e.type === 'mission_started')).toHaveLength(1);
  });

  it('過期的指令回 rejected/expired，不執行也不回 received', () => {
    t.robot.handleCommand(cmd('start_mission', now, { params: mission, expiresAt: now - 1 }), now);
    expect(t.acks).toMatchObject([{ status: 'rejected', reason: 'expired' }]);
    expect(t.robot.state).toBe('idle');
  });

  it('急停不看到期時間', () => {
    t.robot.handleCommand(cmd('start_mission', now, { params: mission }), now);
    t.robot.handleCommand(cmd('estop', now, { expiresAt: now - 60_000 }), now);
    expect(t.robot.state).toBe('estopped');
    expect(t.events.map((e) => e.type)).toContain('estop_engaged');
  });

  it('急停中拒絕其他指令（reason=estopped），release_estop 後回到 idle', () => {
    t.robot.handleCommand(cmd('estop', now), now);
    t.robot.handleCommand(cmd('start_mission', now, { params: mission }), now);
    expect(t.acks.at(-1)).toMatchObject({ status: 'rejected', reason: 'estopped' });
    t.robot.handleCommand(cmd('release_estop', now), now);
    expect(t.robot.state).toBe('idle');
  });

  it('狀態不允許時回 invalid_state', () => {
    t.robot.handleCommand(cmd('resume', now), now);
    expect(t.acks.at(-1)).toMatchObject({ status: 'rejected', reason: 'invalid_state' });
  });

  it('參數不合法回 invalid_params（路徑點超出廠區、速度超過硬體上限）', () => {
    t.robot.handleCommand(
      cmd('start_mission', now, { params: { missionId: 'x', waypoints: [{ x: 999, y: 0 }] } }),
      now,
    );
    expect(t.acks.at(-1)).toMatchObject({ status: 'rejected', reason: 'invalid_params' });
    t.robot.handleCommand(cmd('set_speed', now, { params: { speed: 2.5 } }), now);
    expect(t.acks.at(-1)).toMatchObject({ status: 'rejected', reason: 'invalid_params' });
  });

  it('pause 後 resume 回到原本的巡檢', () => {
    t.robot.handleCommand(cmd('start_mission', now, { params: mission }), now);
    t.robot.handleCommand(cmd('pause', now), now);
    t.robot.tick(1000, now + 1000);
    expect(t.robot.speed).toBe(0);
    t.robot.handleCommand(cmd('resume', now), now);
    expect(t.robot.state).toBe('patrolling');
  });
});

describe('移動與電量', () => {
  const now = 1_700_000_000_000;

  it('沿路徑點走完，送出 mission_completed 並回到 idle', () => {
    const t = setup();
    t.robot.handleCommand(cmd('start_mission', now, { params: mission }), now);
    for (let i = 1; i <= 300; i++) t.robot.tick(100, now + i * 100); // 30 秒，路徑 20 m，速度 1.2 m/s
    expect(t.robot.state).toBe('idle');
    expect(t.robot.pos).toEqual({ x: 20, y: 20 });
    expect(t.events.map((e) => e.type)).toContain('mission_completed');
  });

  it('電量低於門檻自動返航、充電，充飽後繼續原任務', () => {
    const t = setup({ battery: 21, drainMultiplier: 20 });
    t.robot.handleCommand(
      cmd('start_mission', now, { params: { ...mission, loop: true } }),
      now,
    );
    let time = now;
    const step = (ms: number) => {
      for (let i = 0; i < ms / 100; i++) t.robot.tick(100, (time += 100));
    };
    step(2000);
    expect(t.robot.state).toBe('returning');
    expect(t.events.map((e) => e.type)).toContain('low_battery');
    step(120_000); // 回到充電座 + 充電
    expect(t.events.map((e) => e.type)).toContain('charging_started');
    step(200_000);
    expect(t.events.map((e) => e.type)).toContain('charging_completed');
    expect(t.robot.state).toBe('patrolling');
    expect(t.robot.mission?.id).toBe('m-1');
  });

  it('跌倒進入 fault，一段時間後自動恢復', () => {
    const t = setup({ rng: () => 0, fallRatePerHour: 3600 });
    t.robot.handleCommand(cmd('start_mission', now, { params: mission }), now);
    t.robot.tick(100, now + 100);
    expect(t.robot.state).toBe('fault');
    t.robot.tick(100, now + 10_000);
    expect(t.robot.state).toBe('patrolling');
    expect(t.events.map((e) => e.type)).toEqual(['mission_started', 'fall_detected', 'recovered']);
  });
});

describe('參數 desired / reported', () => {
  const now = 1_700_000_000_000;

  it('套用合法欄位、拒絕超出硬體範圍的欄位，回報同一個 version', () => {
    const t = setup();
    t.robot.applyDesired({ v: 1, version: 3, ts: now, config: { patrolSpeed: 0.8, telemetryIntervalMs: 50 } }, now);
    expect(t.reported.at(-1)).toMatchObject({
      version: 3,
      config: { patrolSpeed: 0.8, telemetryIntervalMs: 1000 },
      rejected: ['telemetryIntervalMs'],
    });
  });

  it('忽略舊版本；同版本重送只重新回報', () => {
    const t = setup();
    t.robot.applyDesired({ v: 1, version: 2, ts: now, config: { patrolSpeed: 0.8 } }, now);
    t.robot.applyDesired({ v: 1, version: 1, ts: now, config: { patrolSpeed: 1.9 } }, now);
    expect(t.reported).toHaveLength(1);
    t.robot.applyDesired({ v: 1, version: 2, ts: now, config: { patrolSpeed: 1.9 } }, now);
    expect(t.reported).toHaveLength(2);
    expect(t.robot.config.patrolSpeed).toBe(0.8);
  });
});

describe('產生的訊息符合 JSON Schema（docs/schemas）', () => {
  it('telemetry、event、ack、reported 全部通過驗證', () => {
    const now = Date.now();
    const t = setup({ rng: () => 0, fallRatePerHour: 3600 });
    t.robot.handleCommand(cmd('start_mission', now, { params: mission }), now);
    t.robot.handleCommand(cmd('resume', now), now);
    t.robot.handleCommand(cmd('start_mission', now, { expiresAt: now - 1 }), now);
    t.robot.tick(100, now + 100);
    t.robot.applyDesired({ v: 1, version: 1, ts: now, config: { patrolSpeed: 9 } }, now);

    expect(validate('telemetry', t.robot.telemetry(now))).toEqual([]);
    for (const e of t.events) expect(validate('event', e)).toEqual([]);
    for (const a of t.acks) expect(validate('command-ack', a)).toEqual([]);
    for (const r of t.reported) expect(validate('config-reported', r)).toEqual([]);
    expect(t.events.length).toBeGreaterThan(0);
    expect(t.acks.length).toBeGreaterThan(3);
  });

  it('fleetctl 送出的指令格式也符合 schema', () => {
    const now = Date.now();
    expect(validate('command', cmd('set_speed', now, { params: { speed: 1 } }))).toEqual([]);
    expect(validate('command', cmd('set_speed', now))).not.toEqual([]); // set_speed 缺 params
  });
});
