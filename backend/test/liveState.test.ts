import { describe, expect, it } from 'vitest';
import type { Telemetry } from '@pawfleet/protocol';
import { applyStatus, applyTelemetry, emptyLive } from '../src/ingest/liveState.ts';
import { Rate, Reservoir } from '../src/lib/metrics.ts';
import { isTelemetry } from '../src/lib/validate.ts';

const t = (ts: number, x: number): Telemetry => ({
  v: 1, robotId: 'dog-001', ts, seq: ts, pos: { x, y: 0 }, heading: 0, battery: 50, speed: 1, state: 'patrolling',
});

describe('liveState', () => {
  it('older telemetry arriving out of order does not overwrite a newer position', () => {
    const l = emptyLive('dog-001', 0);
    expect(applyTelemetry(l, t(200, 2), 1)).toBe(true);
    expect(applyTelemetry(l, t(100, 1), 2)).toBe(false);
    expect(l.pos).toEqual({ x: 2, y: 0 });
  });

  it('Last Will sets the robot offline with zero speed; later telemetry brings it back online', () => {
    const l = emptyLive('dog-001', 0);
    applyTelemetry(l, t(100, 1), 100);
    applyStatus(l, { v: 1, robotId: 'dog-001', online: false, reason: 'lwt' }, 200);
    expect(l).toMatchObject({ online: false, speed: 0, lastSeen: 200 });
    applyTelemetry(l, t(300, 1), 300);
    expect(l.online).toBe(true);
  });
});

describe('schema validation', () => {
  it('rejects telemetry with missing fields or wrong types', () => {
    expect(isTelemetry(t(1, 1))).toBe(true);
    expect(isTelemetry({ ...t(1, 1), battery: 'full' })).toBe(false);
    expect(isTelemetry({ ...t(1, 1), extra: 1 })).toBe(false);
  });
});

describe('metrics', () => {
  it('Reservoir computes percentiles', () => {
    const r = new Reservoir(1000);
    for (let i = 1; i <= 100; i++) r.add(i);
    expect(r.percentiles([50, 99])).toEqual({ p50: 50, p99: 99 });
  });

  it('Rate computes per-second rate (excluding the second still being counted)', () => {
    const rate = new Rate(5);
    const base = 1_000_000_000;
    for (let s = 0; s < 5; s++) rate.add(10, base + s * 1000);
    expect(rate.perSecond(base + 4000)).toBe(10);
  });
});
