import { describe, expect, it, vi } from 'vitest';
import type { Telemetry } from '@pawfleet/protocol';
import { TelemetryWriter, type TelemetryRow } from '../src/ingest/telemetryWriter.ts';

const row = (i: number): TelemetryRow => ({
  t: {
    v: 1, robotId: 'dog-001', ts: i, seq: i, pos: { x: 0, y: 0 }, heading: 0, battery: 50, speed: 0, state: 'idle',
  } satisfies Telemetry,
  receivedAt: i,
});

describe('TelemetryWriter', () => {
  it('滿 batchSize 筆就寫，一批一次 INSERT', async () => {
    const batches: number[] = [];
    const w = new TelemetryWriter(async (rows) => void batches.push(rows.length), {
      flushIntervalMs: 60_000, batchSize: 100, maxBuffered: 10_000,
    });
    for (let i = 0; i < 250; i++) w.push(row(i));
    await w.flush();
    expect(batches).toEqual([100, 100, 50]);
    expect(w.stats.written).toBe(250);
  });

  it('同時只有一個 flush 在跑', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    const w = new TelemetryWriter(
      async () => {
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise((r) => setTimeout(r, 5));
        concurrent--;
      },
      { flushIntervalMs: 60_000, batchSize: 10, maxBuffered: 10_000 },
    );
    for (let i = 0; i < 100; i++) w.push(row(i));
    await Promise.all([w.flush(), w.flush(), w.flush()]);
    expect(maxConcurrent).toBe(1);
    expect(w.stats.written).toBe(100);
  });

  it('寫入失敗時資料放回緩衝，下次重試不遺失、順序不變', async () => {
    const seen: number[] = [];
    let fail = true;
    const onError = vi.fn();
    const w = new TelemetryWriter(
      async (rows) => {
        if (fail) throw new Error('db down');
        seen.push(...rows.map((r) => r.t.seq));
      },
      { flushIntervalMs: 60_000, batchSize: 1000, maxBuffered: 10_000 },
      onError,
    );
    for (let i = 0; i < 5; i++) w.push(row(i));
    await w.flush();
    expect(onError).toHaveBeenCalledOnce();
    expect(w.stats.buffered).toBe(5);
    fail = false;
    await w.flush();
    expect(seen).toEqual([0, 1, 2, 3, 4]);
  });

  it('資料庫跟不上時，超過上限丟掉最舊的並記數', async () => {
    const w = new TelemetryWriter(async () => {}, { flushIntervalMs: 60_000, batchSize: 1_000_000, maxBuffered: 10 });
    for (let i = 0; i < 25; i++) w.push(row(i));
    expect(w.stats.buffered).toBe(10);
    expect(w.stats.droppedOverflow).toBe(15);
  });
});
