import { useEffect, useState } from 'react';
import type { SimulatorSettings } from '@pawfleet/protocol/api';
import { api } from '../api.ts';

const FLEET = [10, 100, 500, 1000];
const BATTERY = [1, 5, 10];
const SPEED = [1, 2, 5, 10];
const CHAOS = ['off', 'low', 'high'] as const;
const DROP = [0, 0.2, 0.4];
const LATENCY = [0, 500, 2000];

/**
 * Demo-only knobs for the simulated fleet (hidden when the backend has no simulator behind it):
 * the fleet size shows the platform with hundreds of live MQTT connections;
 * a faster battery clock shows auto-return and charging within a minute; packet loss and latency show command resending.
 */
export function DemoControls() {
  const [s, setS] = useState<(SimulatorSettings & { resetAt?: number | null }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.getSimulator().then(setS, () => setS(null));
  }, []);
  if (!s) return null;

  const set = async (patch: Partial<SimulatorSettings>) => {
    setBusy(true);
    try {
      setS(await api.setSimulator(patch));
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const seg = <T extends number>(values: T[], current: T, label: (v: T) => string, key: keyof SimulatorSettings) => (
    <span className="seg">
      {values.map((v) => (
        <button key={v} aria-pressed={current === v} disabled={busy} onClick={() => void set({ [key]: v })}>
          {label(v)}
        </button>
      ))}
    </span>
  );

  return (
    <div className="demo-controls" aria-label="Demo controls">
      <strong>Demo (simulator)</strong>
      <span title="Each robot is its own MQTT connection; new ones connect at about 50 per second">
        Robots {seg(FLEET.filter((v) => v <= s.maxRobots), s.robotCount, (v) => String(v), 'robotCount')}
      </span>
      <span title="Simulated time runs faster: movement, battery, elevators and random events">
        Sim speed {seg(SPEED, s.simSpeed, (v) => `${v}×`, 'simSpeed')}
      </span>
      <span title="Random obstacles, sensor faults, falls and disconnects">
        Chaos{' '}
        <span className="seg">
          {CHAOS.map((v) => (
            <button key={v} aria-pressed={s.chaos === v} disabled={busy} onClick={() => void set({ chaos: v })}>
              {v[0]!.toUpperCase() + v.slice(1)}
            </button>
          ))}
        </span>
      </span>
      <span title="Speeds up battery drain and charging alike">Battery speed {seg(BATTERY, s.batteryTimeScale, (v) => `${v}×`, 'batteryTimeScale')}</span>
      <span>Packet loss {seg(DROP, s.dropRate, (v) => `${v * 100}%`, 'dropRate')}</span>
      <span>Latency {seg(LATENCY, s.latencyMs, (v) => (v ? `${v} ms` : '0'), 'latencyMs')}</span>
      {s.resetAt && <span>back to 10 robots at {new Date(s.resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
      {error && <span className="error">{error}</span>}
    </div>
  );
}
