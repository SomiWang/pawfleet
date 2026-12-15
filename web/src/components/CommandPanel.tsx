import { useEffect, useMemo, useState } from 'react';
import { commandAllowed, type CommandType } from '@pawfleet/protocol';
import type { CommandView, RobotLive } from '@pawfleet/protocol/api';
import { api } from '../api.ts';

const COMMAND_LABEL: Record<CommandType, string> = {
  pause: 'Pause',
  resume: 'Resume',
  return_to_dock: 'Return to dock',
  estop: 'E-stop',
  release_estop: 'Release e-stop',
  set_speed: 'Set speed',
  start_mission: 'Start mission',
  cancel_mission: 'Cancel mission',
};

const STATUS_LABEL: Record<CommandView['status'], string> = {
  queued: 'Queued',
  sent: 'Sent',
  received: 'Received by robot',
  completed: 'Completed',
  failed: 'Failed',
  rejected: 'Rejected',
  timed_out: 'Timed out',
};

const REASON_LABEL: Record<string, string> = {
  expired: 'Expired on arrival',
  invalid_state: 'Not allowed in current state',
  estopped: 'E-stopped',
  invalid_params: 'Params outside robot limits',
  unknown_command: 'Not supported by robot',
};

const BUTTONS: CommandType[] = ['pause', 'resume', 'return_to_dock', 'cancel_mission'];

export function CommandPanel({
  robot,
  commands,
  upsertCommands,
}: {
  robot: RobotLive;
  commands: Map<string, CommandView>;
  upsertCommands: (list: CommandView[]) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [speed, setSpeed] = useState(1.0);

  // Load the selected robot's command history, then keep it updated over WebSocket
  useEffect(() => {
    setError(null);
    void api.listCommands(robot.id).then(upsertCommands).catch(() => {});
  }, [robot.id, upsertCommands]);

  const list = useMemo(
    () =>
      [...commands.values()]
        .filter((c) => c.robotId === robot.id)
        .sort((a, b) => b.issuedAt - a.issuedAt)
        .slice(0, 5),
    [commands, robot.id],
  );

  const send = async (type: CommandType, params?: Record<string, unknown>) => {
    setError(null);
    try {
      upsertCommands([await api.issueCommand(robot.id, type, params)]);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const can = (t: CommandType) => robot.online && commandAllowed(t, robot.state);
  const estopped = robot.state === 'estopped';

  return (
    <div className="command-panel">
      <h3>Remote commands</h3>
      {!robot.online && <p className="warn">Robot is offline: commands are queued and delivered when it reconnects; past their validity they time out.</p>}

      {estopped ? (
        <button className="btn btn-release" disabled={!robot.online} onClick={() => void send('release_estop')}>
          Release e-stop
        </button>
      ) : (
        <button className="btn btn-estop" onClick={() => void send('estop')}>
          E-stop
        </button>
      )}

      {estopped && robot.missionId && (
        <p className="hint-inline">After release the robot stays paused with its mission kept; press Resume to continue from waypoint {(robot.waypointIndex ?? 0) + 1}.</p>
      )}
      {robot.state === 'paused' && robot.missionId && (
        <p className="hint-inline">Paused on its mission at waypoint {(robot.waypointIndex ?? 0) + 1}: Resume continues from there.</p>
      )}

      <div className="btn-row">
        {BUTTONS.map((t) => (
          <button key={t} className="btn" disabled={!can(t)} onClick={() => void send(t)}>
            {COMMAND_LABEL[t]}
          </button>
        ))}
      </div>

      <div className="speed-row">
        <label htmlFor="speed">Speed</label>
        <input
          id="speed"
          type="range"
          min={0.2}
          max={2.5}
          step={0.1}
          value={speed}
          onChange={(e) => setSpeed(Number(e.target.value))}
        />
        <span className="speed-value">{speed.toFixed(1)} m/s</span>
        <button className="btn" disabled={!can('set_speed')} onClick={() => void send('set_speed', { speed })}>
          Apply
        </button>
      </div>
      {speed > 2 && <p className="hint-inline">This model is capped at 2.0 m/s; the robot rejects anything higher (useful for demos).</p>}

      {error && <p className="error">{error}</p>}

      <ol className="command-list">
        {list.map((c) => (
          <CommandRow key={c.id} c={c} />
        ))}
        {list.length === 0 && <li className="muted empty">No commands yet</li>}
      </ol>
    </div>
  );
}

function CommandRow({ c }: { c: CommandView }) {
  const done = c.finishedAt !== null;
  const latency = (t: number | null) => (t === null ? null : `${Math.max(0, t - c.issuedAt)} ms`);
  const steps: Array<[string, string | null, boolean]> = [
    ['Sent', c.lastSentAt ? (c.attempts > 1 ? `attempt ${c.attempts}` : '') : null, c.attempts > 0],
    ['Received', latency(c.receivedAt), c.receivedAt !== null],
    [done ? STATUS_LABEL[c.status] : 'Result', done ? latency(c.finishedAt) : null, done],
  ];
  return (
    <li className={`command st-${c.status}`}>
      <div className="command-head">
        <strong>
          {COMMAND_LABEL[c.type]}
          {c.type === 'set_speed' && typeof c.params.speed === 'number' ? ` ${c.params.speed} m/s` : ''}
        </strong>
        <span className={`chip st-${c.status}`}>{STATUS_LABEL[c.status]}</span>
        <time>{new Date(c.issuedAt).toLocaleTimeString('zh-TW', { hour12: false })}</time>
      </div>
      <div className="timeline" aria-label="Command progress">
        {steps.map(([label, detail, reached], i) => (
          <span key={i} className={`step${reached ? ' reached' : ''}`}>
            {label}
            {detail && <small>{detail}</small>}
          </span>
        ))}
      </div>
      {c.rejectReason && <p className="reason">{REASON_LABEL[c.rejectReason] ?? c.rejectReason}</p>}
    </li>
  );
}
