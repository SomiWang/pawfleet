import { describe, expect, it } from 'vitest';
import type { CommandAck, RobotEvent, Telemetry } from '@pawfleet/protocol';
import { isWalkable, lineClear, planPath, planTrip } from '@pawfleet/protocol/nav';
import { ROUTES, dockFor } from '@pawfleet/protocol/site';
import { RobotModel, type Chaos } from '../src/robot.ts';
import { validate } from './schemas.ts';

describe('path planning', () => {
  it('every built-in route stands on free floor and each leg is a clear straight line', () => {
    for (const r of ROUTES) {
      r.waypoints.forEach((w, i) => {
        expect(isWalkable(r.floor, w)).toBe(true);
        expect(lineClear(r.floor, w, r.waypoints[(i + 1) % r.waypoints.length]!)).toBe(true);
      });
    }
  });

  it('goes around walls through a door instead of straight through', () => {
    const dock = dockFor(8);
    const inside = { x: 76, y: 20 }; // Building B, behind its wall
    expect(lineClear(1, dock, inside)).toBe(false);
    const path = planPath(1, dock, inside)!;
    expect(path.length).toBeGreaterThan(1);
    let prev = dock;
    for (const p of path) {
      expect(lineClear(1, prev, p)).toBe(true);
      prev = p;
    }
    expect(path.at(-1)).toEqual(inside);
  });

  it('a trip to 2F goes through the elevator of that building', () => {
    const trip = planTrip({ floor: 1, pos: dockFor(0) }, { floor: 2, pos: { x: 24, y: 10 } })!;
    const ride = trip.find((s) => s.kind === 'ride');
    expect(ride).toMatchObject({ kind: 'ride', elevator: 'elev-a', from: 1, to: 2 });
    expect(trip.at(-1)).toMatchObject({ kind: 'walk', floor: 2, to: { x: 24, y: 10 } });
  });

  it('rejects points inside racks and outside the upper floor', () => {
    expect(isWalkable(1, { x: 30, y: 26 })).toBe(false); // 1F rack in Building A
    expect(isWalkable(2, { x: 60, y: 30 })).toBe(false); // no floor above the aisle
    expect(planPath(1, { x: 8, y: 8 }, { x: 30, y: 26 })).toBeNull();
  });
});

function robot(opts: Partial<ConstructorParameters<typeof RobotModel>[0]> = {}) {
  const events: RobotEvent[] = [];
  const acks: CommandAck[] = [];
  const r = new RobotModel(
    { id: 'dog-001', dock: dockFor(0), rng: () => 0.5, ...opts },
    { event: (e) => events.push(e), ack: (a) => acks.push(a), reported: () => {} },
  );
  return { r, events, acks };
}

describe('robot navigation', () => {
  const now = 1_700_000_000_000;

  it('never walks through a wall on the way from its dock to a waypoint inside a building', () => {
    const { r } = robot();
    r.startMission({ id: 'm', waypoints: [{ x: 16, y: 20 }], loop: false, floor: 1 }, now);
    let prev = { ...r.pos };
    for (let i = 0; i < 2000 && r.mission; i++) {
      r.tick(100, now + i * 100);
      expect(lineClear(1, prev, r.pos)).toBe(true);
      prev = { ...r.pos };
    }
    expect(r.mission).toBeNull(); // arrived and completed
    expect(r.pos).toEqual({ x: 16, y: 20 });
  });

  it('rides the elevator to a 2F mission and reports the floor in telemetry', () => {
    const { r } = robot();
    r.startMission({ id: 'm2', waypoints: [{ x: 24, y: 10 }], loop: false, floor: 2 }, now);
    const floors = new Set<number>();
    for (let i = 0; i < 3000 && r.mission; i++) {
      r.tick(100, now + i * 100);
      const t: Telemetry = r.telemetry(now + i * 100);
      floors.add(t.floor!);
      if (i % 200 === 0) expect(validate('telemetry', t)).toEqual([]);
    }
    expect([...floors]).toEqual([1, 2]);
    expect(r.floor).toBe(2);
  });

  it('flags every corner of its path exactly once, at the corner itself (for report-on-turn telemetry)', () => {
    const { r } = robot();
    const dock = { ...r.pos };
    r.startMission({ id: 'm', waypoints: [{ x: 16, y: 20 }], loop: false, floor: 1 }, now);
    const expected = planTrip({ floor: 1, pos: dock }, { floor: 1, pos: { x: 16, y: 20 } })!.filter((s) => s.kind === 'walk').map((s) => s.to);
    const corners: Array<{ x: number; y: number }> = [];
    // 1 s steps: the robot covers well over a meter per tick, as at a high sim speed
    for (let i = 0; i < 500 && r.mission; i++) {
      r.tick(1000, now + i * 1000);
      if (r.takeCorner()) corners.push({ ...r.pos });
      expect(r.takeCorner()).toBe(false);
    }
    expect(corners).toEqual(expected);
  });

  it('chaos: an obstacle stops the robot for a while, then it carries on', () => {
    const chaos: Chaos = { fallRatePerHour: 0, obstacleRatePerHour: 3_600_000, sensorFaultRatePerHour: 0, speedJitter: 0 };
    const { r, events } = robot({ chaos, start: { x: 8, y: 8 }, rng: () => 0 });
    r.startMission({ id: 'm', waypoints: [{ x: 52, y: 8 }], loop: false, floor: 1 }, now);
    r.tick(100, now);
    expect(events.at(-1)).toMatchObject({ type: 'obstacle_detected', severity: 'warning' });
    expect(validate('event', events.at(-1))).toEqual([]);
    chaos.obstacleRatePerHour = 0;
    r.tick(1000, now + 1000);
    expect(r.speed).toBe(0);
    r.tick(3000, now + 4000);
    expect(events.map((e) => e.type)).toContain('obstacle_cleared');
  });
});
