import { describe, expect, it } from 'vitest';
import type { Telemetry } from '@pawfleet/protocol';
import { applyStatus, applyTelemetry, emptyLive } from '../src/ingest/liveState.ts';
import { Rate, Reservoir } from '../src/lib/metrics.ts';
import { isTelemetry } from '../src/lib/validate.ts';

const t = (ts: number, x: number): Telemetry => ({
  v: 1, robotId: 'dog-001', ts, seq: ts, pos: { x, y: 0 }, heading: 0, battery: 50, speed: 1, state: 'patrolling',
});

describe('liveState', () => {
  it('亂序到達的舊遙測不會蓋掉新位置', () => {
    const l = emptyLive('dog-001', 0);
    expect(applyTelemetry(l, t(200, 2), 1)).toBe(true);
    expect(applyTelemetry(l, t(100, 1), 2)).toBe(false);
    expect(l.pos).toEqual({ x: 2, y: 0 });
  });

  it('Last Will 讓機器狗變離線、速度歸零；之後的遙測讓它回到在線', () => {
    const l = emptyLive('dog-001', 0);
    applyTelemetry(l, t(100, 1), 100);
    applyStatus(l, { v: 1, robotId: 'dog-001', online: false, reason: 'lwt' }, 200);
    expect(l).toMatchObject({ online: false, speed: 0, lastSeen: 200 });
    applyTelemetry(l, t(300, 1), 300);
    expect(l.online).toBe(true);
  });
});

describe('schema 驗證', () => {
  it('拒絕缺欄位或型別錯誤的遙測', () => {
    expect(isTelemetry(t(1, 1))).toBe(true);
    expect(isTelemetry({ ...t(1, 1), battery: 'full' })).toBe(false);
    expect(isTelemetry({ ...t(1, 1), extra: 1 })).toBe(false);
  });
});

describe('metrics', () => {
  it('Reservoir 計算百分位數', () => {
    const r = new Reservoir(1000);
    for (let i = 1; i <= 100; i++) r.add(i);
    expect(r.percentiles([50, 99])).toEqual({ p50: 50, p99: 99 });
  });

  it('Rate 計算每秒速率（不含正在累積的這一秒）', () => {
    const rate = new Rate(5);
    const base = 1_000_000_000;
    for (let s = 0; s < 5; s++) rate.add(10, base + s * 1000);
    expect(rate.perSecond(base + 4000)).toBe(10);
  });
});
