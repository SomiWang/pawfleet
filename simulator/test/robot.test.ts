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

describe('commands', () => {
  let t: ReturnType<typeof setup>;
  const now = 1_700_000_000_000;
  beforeEach(() => (t = setup()));

  it('answers received first, then completed after running', () => {
    t.robot.handleCommand(cmd('start_mission', now, { params: mission }), now);
    expect(t.acks.map((a) => a.status)).toEqual(['received', 'completed']);
    expect(t.robot.state).toBe('patrolling');
  });

  it('a resent commandId is not run twice; the result is resent and marked duplicate', () => {
    const c = cmd('start_mission', now, { params: mission });
    t.robot.handleCommand(c, now);
    t.robot.handleCommand({ ...c, type: 'pause' }, now); // pause happens to be valid, so it would run without dedup
    t.robot.handleCommand({ ...c, attempt: 2 }, now + 2000);
    expect(t.robot.state).toBe('patrolling');
    expect(t.acks.slice(2)).toMatchObject([
      { status: 'completed', duplicate: true },
      { status: 'completed', duplicate: true },
    ]);
    expect(t.events.filter((e) => e.type === 'mission_started')).toHaveLength(1);
  });

  it('an expired command gets rejected/expired, is not run and gets no received', () => {
    t.robot.handleCommand(cmd('start_mission', now, { params: mission, expiresAt: now - 1 }), now);
    expect(t.acks).toMatchObject([{ status: 'rejected', reason: 'expired' }]);
    expect(t.robot.state).toBe('idle');
  });

  it('e-stop ignores the expiry time', () => {
    t.robot.handleCommand(cmd('start_mission', now, { params: mission }), now);
    t.robot.handleCommand(cmd('estop', now, { expiresAt: now - 60_000 }), now);
    expect(t.robot.state).toBe('estopped');
    expect(t.events.map((e) => e.type)).toContain('estop_engaged');
  });

  it('rejects other commands while e-stopped (reason=estopped); release_estop with no job returns to idle', () => {
    t.robot.handleCommand(cmd('estop', now), now);
    t.robot.handleCommand(cmd('start_mission', now, { params: mission }), now);
    expect(t.acks.at(-1)).toMatchObject({ status: 'rejected', reason: 'estopped' });
    t.robot.handleCommand(cmd('release_estop', now), now);
    expect(t.robot.state).toBe('idle');
  });

  it('release_estop during a mission comes back paused with the mission kept; resume continues from the same waypoint', () => {
    t.robot.handleCommand(cmd('start_mission', now, { params: mission }), now);
    t.robot.tick(20_000, now + 20_000); // reach the first waypoint
    expect(t.robot.waypointIndex).toBe(1);
    t.robot.handleCommand(cmd('estop', now + 20_000), now + 20_000);
    t.robot.handleCommand(cmd('release_estop', now + 21_000), now + 21_000);
    expect(t.robot.state).toBe('paused');
    expect(t.robot.mission?.id).toBe('m-1');
    expect(t.robot.waypointIndex).toBe(1);
    t.robot.tick(1000, now + 22_000);
    expect(t.robot.speed).toBe(0); // does not move until someone resumes
    t.robot.handleCommand(cmd('resume', now + 22_000), now + 22_000);
    expect(t.robot.state).toBe('patrolling');
    expect(t.robot.waypointIndex).toBe(1);
  });

  it('release_estop while returning to dock comes back paused and resume keeps returning', () => {
    t.robot.handleCommand(cmd('return_to_dock', now), now);
    t.robot.handleCommand(cmd('estop', now), now);
    t.robot.handleCommand(cmd('release_estop', now), now);
    expect(t.robot.state).toBe('paused');
    t.robot.handleCommand(cmd('resume', now), now);
    expect(t.robot.state).toBe('returning');
  });

  it('answers invalid_state when the state does not allow it', () => {
    t.robot.handleCommand(cmd('resume', now), now);
    expect(t.acks.at(-1)).toMatchObject({ status: 'rejected', reason: 'invalid_state' });
  });

  it('answers invalid_params for bad params (waypoint outside the site, speed above the hardware limit)', () => {
    t.robot.handleCommand(
      cmd('start_mission', now, { params: { missionId: 'x', waypoints: [{ x: 999, y: 0 }] } }),
      now,
    );
    expect(t.acks.at(-1)).toMatchObject({ status: 'rejected', reason: 'invalid_params' });
    t.robot.handleCommand(cmd('set_speed', now, { params: { speed: 2.5 } }), now);
    expect(t.acks.at(-1)).toMatchObject({ status: 'rejected', reason: 'invalid_params' });
  });

  it('a new start_mission while patrolling replaces the current mission and logs it', () => {
    t.robot.handleCommand(cmd('start_mission', now, { params: mission }), now);
    t.robot.tick(2000, now + 2000);
    const next = { missionId: 'm-2', waypoints: [{ x: 30, y: 30 }], loop: true };
    t.robot.handleCommand(cmd('start_mission', now + 2000, { params: next }), now + 2000);
    expect(t.acks.at(-1)).toMatchObject({ status: 'completed' });
    expect(t.robot.mission?.id).toBe('m-2');
    expect(t.robot.waypointIndex).toBe(0);
    expect(t.events.find((e) => e.type === 'mission_aborted')?.data).toEqual({ missionId: 'm-1', reason: 'replaced' });
  });

  it('resume after pause goes back to the original patrol', () => {
    t.robot.handleCommand(cmd('start_mission', now, { params: mission }), now);
    t.robot.handleCommand(cmd('pause', now), now);
    t.robot.tick(1000, now + 1000);
    expect(t.robot.speed).toBe(0);
    t.robot.handleCommand(cmd('resume', now), now);
    expect(t.robot.state).toBe('patrolling');
  });
});

describe('movement and battery', () => {
  const now = 1_700_000_000_000;

  it('walks all waypoints, sends mission_completed and returns to idle', () => {
    const t = setup();
    t.robot.handleCommand(cmd('start_mission', now, { params: mission }), now);
    for (let i = 1; i <= 300; i++) t.robot.tick(100, now + i * 100); // 30 s, 20 m route at 1.2 m/s
    expect(t.robot.state).toBe('idle');
    expect(t.robot.pos).toEqual({ x: 20, y: 20 });
    expect(t.events.map((e) => e.type)).toContain('mission_completed');
  });

  it('returns to dock below the battery threshold, charges, then resumes the mission', () => {
    const t = setup({ battery: 21, batteryTimeScale: 20 });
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
    step(120_000); // back to the dock + charging
    expect(t.events.map((e) => e.type)).toContain('charging_started');
    // The time scale speeds up charging too: 0.5 %/s x 20 = 10 %/s, full in under 10 s
    step(10_000);
    expect(t.events.map((e) => e.type)).toContain('charging_completed');
    expect(t.robot.state).toBe('patrolling');
    expect(t.robot.mission?.id).toBe('m-1');
    expect(t.events.find((e) => e.type === 'mission_started' && e.data?.['resumed'] === true)).toBeTruthy();
  });

  it('a fall enters fault and recovers automatically after a while', () => {
    const t = setup({ rng: () => 0, fallRatePerHour: 3600 });
    t.robot.handleCommand(cmd('start_mission', now, { params: mission }), now);
    t.robot.tick(100, now + 100);
    expect(t.robot.state).toBe('fault');
    t.robot.tick(100, now + 10_000);
    expect(t.robot.state).toBe('patrolling');
    expect(t.events.map((e) => e.type)).toEqual(['mission_started', 'fall_detected', 'recovered']);
  });
});

describe('config desired / reported', () => {
  const now = 1_700_000_000_000;

  it('applies valid fields, rejects fields beyond hardware limits, reports the same version', () => {
    const t = setup();
    t.robot.applyDesired({ v: 1, version: 3, ts: now, config: { patrolSpeed: 0.8, telemetryIntervalMs: 50 } }, now);
    expect(t.reported.at(-1)).toMatchObject({
      version: 3,
      config: { patrolSpeed: 0.8, telemetryIntervalMs: 1000 },
      rejected: ['telemetryIntervalMs'],
    });
  });

  it('ignores older versions; a resend of the same version only reports again', () => {
    const t = setup();
    t.robot.applyDesired({ v: 1, version: 2, ts: now, config: { patrolSpeed: 0.8 } }, now);
    t.robot.applyDesired({ v: 1, version: 1, ts: now, config: { patrolSpeed: 1.9 } }, now);
    expect(t.reported).toHaveLength(1);
    t.robot.applyDesired({ v: 1, version: 2, ts: now, config: { patrolSpeed: 1.9 } }, now);
    expect(t.reported).toHaveLength(2);
    expect(t.robot.config.patrolSpeed).toBe(0.8);
  });
});

describe('generated messages match the JSON Schemas (docs/schemas)', () => {
  it('telemetry, event, ack and reported all validate', () => {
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

  it('commands sent by fleetctl match the schema too', () => {
    const now = Date.now();
    expect(validate('command', cmd('set_speed', now, { params: { speed: 1 } }))).toEqual([]);
    expect(validate('command', cmd('set_speed', now))).not.toEqual([]); // set_speed without params
  });
});
