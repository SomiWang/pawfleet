/**
 * Fault injection settings, adjustable at runtime through the control API (see control.ts),
 * so a demo can "turn on 20% packet loss" live.
 */
export interface FaultSettings {
  /** Fraction of messages dropped at random on send/receive, 0-1 (packet loss as seen by the application layer) */
  dropRate: number;
  /** Max extra latency per message (ms); actual latency is random between 0 and latencyMs */
  latencyMs: number;
  /** Chance per robot per minute of a sudden disconnect, 0-1 (no DISCONNECT sent, triggers the Last Will) */
  disconnectRatePerMin: number;
}

export class Faults {
  constructor(public settings: FaultSettings, private readonly rng: () => number = Math.random) {}

  shouldDrop(): boolean {
    return this.settings.dropRate > 0 && this.rng() < this.settings.dropRate;
  }

  delay(fn: () => void): void {
    const ms = this.settings.latencyMs > 0 ? this.rng() * this.settings.latencyMs : 0;
    if (ms < 1) fn();
    else setTimeout(fn, ms);
  }

  shouldDisconnect(dtMs: number): boolean {
    const p = this.settings.disconnectRatePerMin * (dtMs / 60_000);
    return p > 0 && this.rng() < p;
  }

  update(patch: Partial<FaultSettings>): FaultSettings {
    const next = { ...this.settings };
    if (patch.dropRate !== undefined) next.dropRate = clamp(Number(patch.dropRate), 0, 1);
    if (patch.latencyMs !== undefined) next.latencyMs = clamp(Number(patch.latencyMs), 0, 60_000);
    if (patch.disconnectRatePerMin !== undefined) {
      next.disconnectRatePerMin = clamp(Number(patch.disconnectRatePerMin), 0, 1);
    }
    this.settings = next;
    return next;
  }
}

function clamp(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}
