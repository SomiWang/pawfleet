import { useEffect, useState } from 'react';
import type { CommandView } from '@pawfleet/protocol/api';
import { api } from '../api.ts';

/**
 * A fleet-wide action: the first click arms it, a second click within 5 s sends it (no browser confirm dialog).
 * Each robot still gets its own tracked command.
 */
function ArmedAction({
  label,
  confirmLabel,
  done,
  buttonClass,
  confirmClass,
  run,
  upsertCommands,
}: {
  label: string;
  confirmLabel: string;
  done: (n: number) => string;
  buttonClass: string;
  confirmClass: string;
  run: () => Promise<CommandView[]>;
  upsertCommands: (list: CommandView[]) => void;
}) {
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
      const list = await run();
      upsertCommands(list);
      setResult(done(list.length));
    } catch (err) {
      setResult(`Failed: ${(err as Error).message}`);
    }
  };

  return (
    <div className="fleet-action">
      {result && <span className="muted small">{result}</span>}
      {armed ? (
        <>
          <button className={`btn small ${confirmClass}`} onClick={() => void fire()}>
            {confirmLabel}
          </button>
          <button className="btn small" onClick={() => setArmed(false)}>
            Cancel
          </button>
        </>
      ) : (
        <button className={`btn small ${buttonClass}`} onClick={() => setArmed(true)}>
          {label}
        </button>
      )}
    </div>
  );
}

export function FleetActions({ upsertCommands }: { upsertCommands: (list: CommandView[]) => void }) {
  return (
    <>
      <ArmedAction
        label="Recall fleet"
        confirmLabel="Confirm recall to docks"
        done={(n) => `Return to dock sent to ${n} robots`}
        buttonClass="btn-recall-outline"
        confirmClass="btn-recall"
        run={api.fleetReturnToDock}
        upsertCommands={upsertCommands}
      />
      <ArmedAction
        label="Fleet e-stop"
        confirmLabel="Confirm fleet e-stop"
        done={(n) => `E-stop sent to ${n} robots`}
        buttonClass="btn-estop-outline"
        confirmClass="btn-estop"
        run={api.fleetEstop}
        upsertCommands={upsertCommands}
      />
    </>
  );
}
