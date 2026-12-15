/** Fixed-size ring buffer for percentiles over the last N samples (latency p50/p99) */
export class Reservoir {
  private readonly buf: Float64Array;
  private idx = 0;
  private filled = 0;
  constructor(size = 10_000) {
    this.buf = new Float64Array(size);
  }
  add(v: number): void {
    this.buf[this.idx] = v;
    this.idx = (this.idx + 1) % this.buf.length;
    if (this.filled < this.buf.length) this.filled++;
  }
  percentiles(ps: number[]): Record<string, number | null> {
    const out: Record<string, number | null> = {};
    if (this.filled === 0) {
      for (const p of ps) out[`p${p}`] = null;
      return out;
    }
    const sorted = Array.from(this.buf.subarray(0, this.filled)).sort((a, b) => a - b);
    for (const p of ps) {
      const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
      out[`p${p}`] = Math.round(sorted[Math.max(0, i)]! * 10) / 10;
    }
    return out;
  }
  get count(): number {
    return this.filled;
  }
}

/** Per-second rate: keeps per-second counts for the last windowSec seconds */
export class Rate {
  private readonly buckets: number[];
  private lastSec = 0;
  constructor(private readonly windowSec = 10) {
    this.buckets = new Array(windowSec).fill(0);
  }
  add(n = 1, now = Date.now()): void {
    this.roll(now);
    this.buckets[Math.floor(now / 1000) % this.windowSec]! += n;
  }
  perSecond(now = Date.now()): number {
    this.roll(now);
    // excludes the second still being counted
    const cur = Math.floor(now / 1000) % this.windowSec;
    let sum = 0;
    for (let i = 0; i < this.windowSec; i++) if (i !== cur) sum += this.buckets[i]!;
    return Math.round((sum / (this.windowSec - 1)) * 10) / 10;
  }
  private roll(now: number): void {
    const sec = Math.floor(now / 1000);
    if (this.lastSec === 0) this.lastSec = sec;
    const gap = Math.min(sec - this.lastSec, this.windowSec);
    for (let i = 1; i <= gap; i++) this.buckets[(this.lastSec + i) % this.windowSec] = 0;
    this.lastSec = Math.max(this.lastSec, sec);
  }
}
