import { useEffect, useState } from 'react';
import type { CommandView } from '@pawfleet/protocol/api';
import { api } from '../api.ts';

/** Fleet e-stop: the first click arms it, a second click within 5 s sends it (no browser confirm dialog) */
export function FleetEstop({ upsertCommands }: { upsertCommands: (list: CommandView[]) => void }) {
  const [armed, setArmed] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 5000);
    return () => window.clearTimeout(t);
  }, [armed]);

  useEffect(() => {
    if (!result) return;
    const t = window.setTimeout(() => setResult(null), 4000);
    return () => window.clearTimeout(t);
  }, [result]);

  const fire = async () => {
    setArmed(false);
    try {
      const list = await api.fleetEstop();
      upsertCommands(list);
      setResult(`E-stop sent to ${list.length} robots`);
    } catch (err) {
      setResult(`Failed: ${(err as Error).message}`);
    }
  };

  return (
    <div className="fleet-estop">
      {result && <span className="muted small">{result}</span>}
      {armed ? (
        <>
          <button className="btn btn-estop small" onClick={() => void fire()}>
            Confirm fleet e-stop
          </button>
          <button className="btn small" onClick={() => setArmed(false)}>
            Cancel
          </button>
        </>
      ) : (
        <button className="btn btn-estop-outline small" onClick={() => setArmed(true)}>
          Fleet e-stop
        </button>
      )}
    </div>
  );
}
