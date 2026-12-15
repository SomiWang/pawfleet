import type { RobotEvent } from '@pawfleet/protocol';
import type { CommandView, ConfigView, RobotInfo, RobotLive } from '@pawfleet/protocol/api';
import { STATE_COLOR, STATE_LABEL, displayState } from '../stateStyle.ts';
import { BatteryBar } from './BatteryBar.tsx';
import { EventFeed } from './EventFeed.tsx';
import { CommandPanel } from './CommandPanel.tsx';
import { ConfigPanel } from './ConfigPanel.tsx';

export function RobotDetail({
  robot,
  info,
  events,
  serverNow,
  onClose,
  commands,
  config,
  upsertCommands,
  upsertConfig,
  mission,
}: {
  robot: RobotLive;
  info: RobotInfo | undefined;
  events: RobotEvent[];
  serverNow: number;
  onClose: () => void;
  commands: Map<string, CommandView>;
  config: ConfigView | undefined;
  upsertCommands: (list: CommandView[]) => void;
  upsertConfig: (c: ConfigView) => void;
  /** The robot's current mission resolved to a name and route, when known */
  mission: { name: string; waypoints: unknown[]; loop: boolean } | null;
}) {
  const s = displayState(robot, serverNow);
  const ago = Math.max(0, Math.round((serverNow - robot.lastSeen) / 1000));
  return (
    <section className="detail" aria-label="Robot details">
      <header className="detail-head">
        <div>
          <h2>{info?.name ?? robot.id}</h2>
          <p className="muted">
            {robot.id} · {info?.model ?? 'Unknown model'} · firmware {info?.firmware ?? '—'}
            {info?.groupName ? ` · ${info.groupName}` : ''}
          </p>
        </div>
        <button className="icon-btn" onClick={onClose} aria-label="Close">
          ×
        </button>
      </header>

      <div className="state-pill" style={{ background: STATE_COLOR[s] }}>
        {STATE_LABEL[s]}
      </div>

      <dl className="kv">
        <dt>Battery</dt>
        <dd>
          <BatteryBar value={robot.battery} />
        </dd>
        <dt>Speed</dt>
        <dd>{robot.speed.toFixed(2)} m/s</dd>
        <dt>Position</dt>
        <dd>{robot.pos ? `${robot.floor ?? 1}F (${robot.pos.x.toFixed(1)}, ${robot.pos.y.toFixed(1)}) m, heading ${Math.round(robot.heading)}°` : '—'}</dd>
        <dt>Mission</dt>
        <dd>
          {robot.missionId
            ? `${mission?.name ?? (robot.missionId.startsWith("auto-") ? robot.missionId : "Deleted route")} · waypoint ${(robot.waypointIndex ?? 0) + 1}${mission ? `/${mission.waypoints.length}` : ''}${mission?.loop ? ' (loop)' : ''}`
            : 'None'}
        </dd>
        <dt>Dock</dt>
        <dd>{info?.dock ? `(${info.dock.x}, ${info.dock.y}) m, outlined on the map` : '—'}</dd>
        <dt>Last update</dt>
        <dd>{ago <= 1 ? 'just now' : `${ago} s ago`}</dd>
      </dl>

      <CommandPanel robot={robot} commands={commands} upsertCommands={upsertCommands} />
      <ConfigPanel robotId={robot.id} config={config} upsertConfig={upsertConfig} />

      <h3>Recent events</h3>
      <EventFeed events={events} compact />
    </section>
  );
}
