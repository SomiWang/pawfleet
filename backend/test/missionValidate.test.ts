import { describe, expect, it } from 'vitest';
import { validateMission } from '../src/api/missionRoutes.ts';

describe('mission validation', () => {
  const ok = { name: 'Round', waypoints: [{ x: 10, y: 10 }, { x: 20, y: 10 }], loop: true };

  it('accepts a normal route', () => {
    expect(validateMission(ok)).toBeNull();
  });

  it('rejects empty names, waypoints outside the site and too many points', () => {
    expect(validateMission({ ...ok, name: '  ' })).toMatch(/name/);
    expect(validateMission({ ...ok, waypoints: [{ x: 500, y: 1 }] })).toMatch(/not open floor/);
    expect(validateMission({ ...ok, waypoints: [{ x: 30, y: 26 }] })).toMatch(/not open floor on 1F/); // a rack
    expect(validateMission({ ...ok, floor: 2, waypoints: [{ x: 60, y: 30 }] })).toMatch(/on 2F/); // no floor above the aisle
    expect(validateMission({ ...ok, floor: 7 })).toMatch(/floor/);
    expect(validateMission({ ...ok, floor: 2, waypoints: [{ x: 24, y: 10 }] })).toBeNull();
    expect(validateMission({ ...ok, waypoints: [] })).toMatch(/waypoints/);
    expect(validateMission({ ...ok, waypoints: Array.from({ length: 101 }, () => ({ x: 1, y: 1 })) })).toMatch(/waypoints/);
    expect(validateMission({ ...ok, waypoints: [{ x: '1', y: 2 }] })).toMatch(/numeric/);
    expect(validateMission({ ...ok, loop: 'yes' })).toMatch(/loop/);
    expect(validateMission(null)).toMatch(/object/);
  });
});
