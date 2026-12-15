import { useEffect, useMemo, useState } from 'react';
import { commandAllowed, type Point } from '@pawfleet/protocol';
import { MISSION_MAX_WAYPOINTS, type CommandView, type MissionRunView, type MissionView, type RobotInfo, type RobotLive } from '@pawfleet/protocol/api';
import { api } from '../api.ts';
import { STATE_LABEL, displayState } from '../stateStyle.ts';

export interface Draft {
  name: string;
  floor: number;
  loop: boolean;
  waypoints: Point[];
}

interface Props {
  missions: MissionView[];
  reload: () => Promise<void>;
  live: Map<string, RobotLive>;
  info: Map<string, RobotInfo>;
  serverNow: number;
  upsertCommands: (list: CommandView[]) => void;
  openId: string | null;
  setOpenId: (id: string | null) => void;
  draft: Draft | null;
  setDraft: (d: Draft | null) => void;
  /** Floor shown on the map; a new route starts there */
  floor: number;
  floorName: (id: number) => string;
  onSelectRobot: (id: string) => void;
}


/**
 * Missions tab: plan a patrol route on the map, save it, assign it to one or more robots and follow progress.
 * Progress comes from live telemetry (missionId + waypointIndex); run history comes from mission_runs.
 */
export function MissionPanel(props: Props) {
  const { missions, draft, setDraft } = props;
  return (
    <div className="mission-panel">
      {draft ? (
        <Planner draft={draft} setDraft={setDraft} reload={props.reload} onSaved={props.setOpenId} floorName={props.floorName} />
      ) : (
        <button
          className="btn btn-primary"
          onClick={() => {
            props.setOpenId(null);
            setDraft({ name: '', loop: true, waypoints: [], floor: props.floor });
          }}
        >
          + Plan a new route on the map
        </button>
      )}
      {missions.length === 0 && !draft && <p className="empty">No saved routes yet.</p>}
      {missions.map((m) => (
        <MissionCard key={m.id} mission={m} {...props} open={props.openId === m.id && !draft} />
      ))}
    </div>
  );
}

function Planner({
  draft,
  setDraft,
  reload,
  onSaved,
  floorName,
}: {
  floorName: (id: number) => string;
  draft: Draft;
  setDraft: (d: Draft | null) => void;
  reload: () => Promise<void>;
  onSaved: (id: string) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const n = draft.waypoints.length;
  const canSave = n > 0 && draft.name.trim().length > 0 && !saving;

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const m = await api.createMission({ name: draft.name.trim(), floor: draft.floor, waypoints: draft.waypoints, loop: draft.loop });
      await reload();
      setDraft(null);
      onSaved(m.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="planner" aria-label="Route planner">
      <strong>New patrol route on {floorName(draft.floor)}</strong>
      <span className="muted small">
        Click the map to add waypoints (snapped to 0.5 m). Robots visit them in order and plan their own way around
        walls and racks; robots on another floor take the elevator. Switch floors below the map before the first point.
      </span>
      <input
        type="text"
        placeholder="Route name, e.g. Night round B"
        maxLength={80}
        value={draft.name}
        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
        autoFocus
      />
      <div className="row">
        <label>
          <input type="checkbox" checked={draft.loop} onChange={(e) => setDraft({ ...draft, loop: e.target.checked })} /> Loop
          (repeat until cancelled)
        </label>
      </div>
      <div className="row">
        <span>
          {n} / {MISSION_MAX_WAYPOINTS} waypoints
        </span>
        <button className="btn small" disabled={n === 0} onClick={() => setDraft({ ...draft, waypoints: draft.waypoints.slice(0, -1) })}>
          Undo
        </button>
        <button className="btn small" disabled={n === 0} onClick={() => setDraft({ ...draft, waypoints: [] })}>
          Clear
        </button>
      </div>
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button className="btn btn-primary small" disabled={!canSave} onClick={() => void save()} style={{ marginTop: 0 }}>
          {saving ? 'Saving…' : 'Save route'}
        </button>
        <button className="btn small" onClick={() => setDraft(null)}>
          Cancel
        </button>
      </div>
    </section>
  );
}

function MissionCard({
  mission,
  open,
  live,
  info,
  serverNow,
  upsertCommands,
  setOpenId,
  reload,
  onSelectRobot,
  floorName,
}: Props & { mission: MissionView; open: boolean }) {
  const runningOn = useMemo(
    () => [...live.values()].filter((r) => r.online && r.missionId === mission.id).sort((a, b) => a.id.localeCompare(b.id)),
    [live, mission.id],
  );
  const name = (id: string) => info.get(id)?.name ?? id;
  const n = mission.waypoints.length;

  return (
    <article className={`mission-card${open ? ' open' : ''}`}>
      <button className="mission-card-head" onClick={() => setOpenId(open ? null : mission.id)} aria-expanded={open}>
        <strong>{mission.name}</strong>
        <span className="muted">
          {floorName(mission.floor)} · {n} pts{mission.loop ? ' · loop' : ''}
          {runningOn.length > 0 ? ` · ${runningOn.length} running` : ''}
        </span>
      </button>

      {runningOn.length > 0 && (
        <ul className="progress-list" aria-label="Progress">
          {runningOn.map((r) => {
            const i = r.waypointIndex ?? 0;
            const pct = Math.round(((i + 1) / n) * 100);
            return (
              <li key={r.id} className="progress-row">
                <button className="link" onClick={() => onSelectRobot(r.id)} style={{ textAlign: 'left' }}>
                  {name(r.id)}
                </button>
                <span className="progress-track">
                  <span className="progress-fill" style={{ width: `${pct}%` }} />
                </span>
                <span className="muted">
                  {r.state === 'patrolling' ? `wp ${i + 1}/${n}` : STATE_LABEL[displayState(r, serverNow)]}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {open && (
        <AssignBox mission={mission} live={live} info={info} serverNow={serverNow} upsertCommands={upsertCommands} reload={reload} setOpenId={setOpenId} />
      )}
    </article>
  );
}

function AssignBox({
  mission,
  live,
  info,
  serverNow,
  upsertCommands,
  reload,
  setOpenId,
}: Pick<Props, 'live' | 'info' | 'serverNow' | 'upsertCommands' | 'reload' | 'setOpenId'> & { mission: MissionView }) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [armDelete, setArmDelete] = useState(false);
  const [runs, setRuns] = useState<MissionRunView[]>([]);

  // Run history refreshes while the card is open
  useEffect(() => {
    let stop = false;
    const load = () => api.missionRuns(mission.id).then((r) => !stop && setRuns(r)).catch(() => {});
    void load();
    const t = window.setInterval(load, 3000);
    return () => {
      stop = true;
      window.clearInterval(t);
    };
  }, [mission.id]);

  const robots = useMemo(() => [...live.values()].sort((a, b) => a.id.localeCompare(b.id)), [live]);
  const eligible = (r: RobotLive) => r.online && commandAllowed('start_mission', r.state);
  const toggle = (id: string) =>
    setPicked((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const assign = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.assignMission(mission.id, [...picked]);
      upsertCommands(res.commands);
      setRuns((prev) => [...res.runs, ...prev.filter((p) => !res.runs.some((r) => r.robotId === p.robotId))]);
      setMsg(`start_mission sent to ${res.commands.length} robot${res.commands.length === 1 ? '' : 's'}`);
      setPicked(new Set());
    } catch (err) {
      setMsg(`Failed: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    try {
      await api.deleteMission(mission.id);
      setOpenId(null);
      await reload();
    } catch (err) {
      setMsg(`Failed: ${(err as Error).message}`);
    }
  };

  return (
    <div>
      <h3>Assign to robots</h3>
      <div className="pick-tools">
        <button className="link" onClick={() => setPicked(new Set(robots.filter((r) => eligible(r) && r.state === 'idle').map((r) => r.id)))}>
          All idle
        </button>
        <button className="link" onClick={() => setPicked(new Set(robots.filter(eligible).map((r) => r.id)))}>
          All available
        </button>
        <button className="link" onClick={() => setPicked(new Set())}>
          None
        </button>
        <span className="muted" style={{ marginLeft: 'auto' }}>
          {picked.size} selected
        </span>
      </div>
      <ul className="pick-list">
        {robots.map((r) => {
          const ok = eligible(r);
          return (
            <li key={r.id} className={ok ? '' : 'disabled'}>
              <label>
                <input type="checkbox" disabled={!ok} checked={picked.has(r.id)} onChange={() => toggle(r.id)} />
                <span>{info.get(r.id)?.name ?? r.id}</span>
                <span className="muted small">
                  {STATE_LABEL[displayState(r, serverNow)]}
                  {r.battery != null ? ` · ${Math.round(r.battery)}%` : ''}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      <div className="mission-actions">
        <button className="btn btn-primary small" disabled={picked.size === 0 || busy} onClick={() => void assign()}>
          Start on {picked.size || ''} robot{picked.size === 1 ? '' : 's'}
        </button>
        {armDelete ? (
          <>
            <button className="btn btn-estop small" onClick={() => void remove()}>
              Confirm delete
            </button>
            <button className="btn small" onClick={() => setArmDelete(false)}>
              Keep
            </button>
          </>
        ) : (
          <button className="btn small" onClick={() => setArmDelete(true)}>
            Delete route
          </button>
        )}
      </div>
      {msg && <p className="muted small">{msg}</p>}
      <p className="muted small">A robot that is already patrolling switches to this route; robots charging below their return threshold refuse.</p>

      {runs.length > 0 && (
        <>
          <h3>Latest run per robot</h3>
          <ul className="runs">
            {runs.map((r) => (
              <li key={r.id}>
                <span>{info.get(r.robotId)?.name ?? r.robotId}</span>
                <span className={`chip run-${r.status}`}>{r.status}</span>
                <time>{new Date(r.finishedAt ?? r.startedAt ?? r.createdAt).toLocaleTimeString()}</time>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
