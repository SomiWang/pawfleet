import { useEffect, useState } from 'react';
import type { SimulatorSettings } from '@pawfleet/protocol/api';
import { api } from '../api.ts';

const BATTERY = [1, 5, 10];
const DROP = [0, 0.2, 0.4];
const LATENCY = [0, 500, 2000];

/**
 * Demo-only knobs for the simulated fleet (hidden when the backend has no simulator behind it):
 * a faster battery clock shows auto-return and charging within a minute; packet loss and latency show command resending.
 */
export function DemoControls() {
  const [s, setS] = useState<SimulatorSettings | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.getSimulator().then(setS, () => setS(null));
  }, []);
  if (!s) return null;

  const set = async (patch: Partial<SimulatorSettings>) => {
    try {
      setS(await api.setSimulator(patch));
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const seg = <T extends number>(values: T[], current: T, label: (v: T) => string, key: keyof SimulatorSettings) => (
    <span className="seg">
      {values.map((v) => (
        <button key={v} aria-pressed={current === v} onClick={() => void set({ [key]: v })}>
          {label(v)}
        </button>
      ))}
    </span>
  );

  return (
    <div className="demo-controls" aria-label="Demo controls">
      <strong>Demo (simulator)</strong>
      <span title="Speeds up battery drain and charging alike">Battery speed {seg(BATTERY, s.batteryTimeScale, (v) => `${v}×`, 'batteryTimeScale')}</span>
      <span>Packet loss {seg(DROP, s.dropRate, (v) => `${v * 100}%`, 'dropRate')}</span>
      <span>Latency {seg(LATENCY, s.latencyMs, (v) => (v ? `${v} ms` : '0'), 'latencyMs')}</span>
      {error && <span className="error">{error}</span>}
    </div>
  );
}
