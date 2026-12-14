/**
 * 故障注入設定，可在執行中透過控制 API 調整（見 control.ts），
 * 面試展示時可以現場「開啟 20% 掉封包」。
 */
export interface FaultSettings {
  /** 收發訊息時隨機丟掉的比例 0～1（模擬應用層看到的掉封包） */
  dropRate: number;
  /** 每則訊息額外延遲的上限（毫秒），實際延遲為 0～latencyMs 隨機 */
  latencyMs: number;
  /** 每台機器狗每分鐘突然斷線的機率 0～1（不送 DISCONNECT，觸發 Last Will） */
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
