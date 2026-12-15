import type { Telemetry } from '@pawfleet/protocol';

export interface TelemetryRow {
  t: Telemetry;
  receivedAt: number;
}

/** 寫入介面，方便測試時替換掉真的資料庫 */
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
 * 遙測批次寫入器：先放記憶體，每 flushIntervalMs 或滿 batchSize 筆寫一次。
 * 1000 台每秒一筆時，一秒只需 2 次 INSERT，而不是 1000 次。
 *
 * - 同時間只有一個 flush 在跑，避免資料庫慢時併發寫入越堆越多。
 * - 緩衝超過 maxBuffered 就丟最舊的資料（遙測是 QoS 0，新資料比舊資料有價值），並記數。
 * - 寫入失敗時把該批放回緩衝前端重試，同樣受 maxBuffered 限制。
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

  /** 把目前緩衝寫完（每次最多 batchSize 筆，寫完再看要不要繼續） */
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
            break; // 等下一個週期再試，不要在資料庫掛掉時狂打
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
