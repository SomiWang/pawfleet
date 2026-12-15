import type { RobotInfo, RobotLive } from '@pawfleet/protocol/api';
import { STATE_COLOR, STATE_LABEL, STATE_ORDER, displayState } from '../stateStyle.ts';
import { BatteryBar } from './BatteryBar.tsx';

export function RobotList({
  robots,
  info,
  serverNow,
  selected,
  onSelect,
}: {
  robots: RobotLive[];
  info: Map<string, RobotInfo>;
  serverNow: number;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  // Robots that need attention first: fault, e-stopped, stale…
  const sorted = [...robots].sort((a, b) => {
    const d = STATE_ORDER.indexOf(displayState(a, serverNow)) - STATE_ORDER.indexOf(displayState(b, serverNow));
    return d !== 0 ? d : a.id.localeCompare(b.id);
  });
  return (
    <ul className="robot-list">
      {sorted.map((r) => {
        const s = displayState(r, serverNow);
        return (
          <li key={r.id}>
            <button className={`robot-row${r.id === selected ? ' selected' : ''}`} onClick={() => onSelect(r.id)}>
              <i className="dot" style={{ background: STATE_COLOR[s] }} />
              <span className="robot-name">
                {info.get(r.id)?.name ?? r.id}
                <small>{r.id}</small>
              </span>
              <span className="robot-state">{STATE_LABEL[s]}{(r.floor ?? 1) !== 1 ? ` · ${r.floor}F` : ''}</span>
              <BatteryBar value={r.battery} />
            </button>
          </li>
        );
      })}
      {sorted.length === 0 && <li className="empty">No matching robots</li>}
    </ul>
  );
}
