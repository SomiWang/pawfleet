import type { RobotLive } from '@pawfleet/protocol/api';
import { STATE_COLOR, STATE_LABEL, displayState, type DisplayState } from '../stateStyle.ts';

const SHOWN: DisplayState[] = ['patrolling', 'returning', 'charging', 'idle', 'paused', 'fault', 'estopped', 'stale', 'offline'];

export function StatsBar({
  robots,
  serverNow,
  filter,
  onFilter,
}: {
  robots: RobotLive[];
  serverNow: number;
  filter: DisplayState | null;
  onFilter: (s: DisplayState | null) => void;
}) {
  const counts = new Map<DisplayState, number>();
  for (const r of robots) {
    const s = displayState(r, serverNow);
    counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  const online = robots.filter((r) => r.online).length;
  return (
    <div className="stats-bar">
      <button className={`stat total${filter === null ? ' active' : ''}`} onClick={() => onFilter(null)}>
        <span className="stat-value">
          {online}
          <small>/{robots.length}</small>
        </span>
        <span className="stat-label">Online</span>
      </button>
      {SHOWN.filter((s) => counts.get(s)).map((s) => (
        <button
          key={s}
          className={`stat${filter === s ? ' active' : ''}`}
          onClick={() => onFilter(filter === s ? null : s)}
          aria-pressed={filter === s}
        >
          <span className="stat-value">
            <i className="dot" style={{ background: STATE_COLOR[s] }} />
            {counts.get(s)}
          </span>
          <span className="stat-label">{STATE_LABEL[s]}</span>
        </button>
      ))}
    </div>
  );
}
