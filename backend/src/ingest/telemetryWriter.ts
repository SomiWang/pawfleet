import type { Telemetry } from '@pawfleet/protocol';

export interface TelemetryRow {
  t: Telemetry;
  receivedAt: number;
}

/** Write interface, so tests can swap out the real database */
export type InsertBatch = (rows: TelemetryRow[]) => Promise<void>;

export interface WriterStats {
  buffered: number;
  written: number;
  droppedOverflow: number;
  failedBatches: number;
  lastBatchSize: number;
  lastFlushMs: number;
}

/**
 * Telemetry batch writer: buffers in memory and writes every flushIntervalMs or every batchSize rows.
 * With 1000 robots at one sample per second, that is 2 INSERTs per second instead of 1000.
 *
 * - Only one flush runs at a time, so writes do not pile up when the database is slow.
 * - Beyond maxBuffered the oldest rows are dropped (telemetry is QoS 0; new data is worth more than old) and counted.
 * - On a failed write the batch goes back to the front of the buffer for retry, still bounded by maxBuffered.
 */
export class TelemetryWriter {
  private buffer: TelemetryRow[] = [];
  private flushing: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  readonly stats: WriterStats = {
    buffered: 0,
    written: 0,
    droppedOverflow: 0,
    failedBatches: 0,
    lastBatchSize: 0,
    lastFlushMs: 0,
  };

  constructor(
    private readonly insert: InsertBatch,
    private readonly opts: { flushIntervalMs: number; batchSize: number; maxBuffered: number },
    private readonly onError: (err: unknown) => void = () => {},
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.flush(), this.opts.flushIntervalMs);
  }

  push(row: TelemetryRow): void {
    this.buffer.push(row);
    this.trim();
    if (this.buffer.length >= this.opts.batchSize) void this.flush();
  }

  private trim(): void {
    const over = this.buffer.length - this.opts.maxBuffered;
    if (over > 0) {
      this.buffer.splice(0, over);
      this.stats.droppedOverflow += over;
    }
    this.stats.buffered = this.buffer.length;
  }

  /** Write out the current buffer (at most batchSize rows per INSERT, then check whether to continue) */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (this.buffer.length === 0) return Promise.resolve();
    this.flushing = (async () => {
      try {
        while (this.buffer.length > 0) {
          const batch = this.buffer.splice(0, this.opts.batchSize);
          this.stats.buffered = this.buffer.length;
          const t0 = performance.now();
          try {
            await this.insert(batch);
            this.stats.written += batch.length;
            this.stats.lastBatchSize = batch.length;
            this.stats.lastFlushMs = Math.round(performance.now() - t0);
          } catch (err) {
            this.stats.failedBatches++;
            this.buffer.unshift(...batch);
            this.trim();
            this.onError(err);
            break; // retry next interval; do not hammer a database that is down
          }
        }
      } finally {
        this.flushing = null;
      }
    })();
    return this.flushing;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.flush();
  }
}
