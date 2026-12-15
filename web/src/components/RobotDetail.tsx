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
}) {
  const s = displayState(robot, serverNow);
  const ago = Math.max(0, Math.round((serverNow - robot.lastSeen) / 1000));
  return (
    <section className="detail" aria-label="機器狗詳細資訊">
      <header className="detail-head">
        <div>
          <h2>{info?.name ?? robot.id}</h2>
          <p className="muted">
            {robot.id} · {info?.model ?? '未知型號'} · 韌體 {info?.firmware ?? '—'}
            {info?.groupName ? ` · ${info.groupName}` : ''}
          </p>
        </div>
        <button className="icon-btn" onClick={onClose} aria-label="關閉">
          ×
        </button>
      </header>

      <div className="state-pill" style={{ background: STATE_COLOR[s] }}>
        {STATE_LABEL[s]}
      </div>

      <dl className="kv">
        <dt>電量</dt>
        <dd>
          <BatteryBar value={robot.battery} />
        </dd>
        <dt>速度</dt>
        <dd>{robot.speed.toFixed(2)} m/s</dd>
        <dt>位置</dt>
        <dd>{robot.pos ? `(${robot.pos.x.toFixed(1)}, ${robot.pos.y.toFixed(1)}) m，朝向 ${Math.round(robot.heading)}°` : '—'}</dd>
        <dt>任務</dt>
        <dd>
          {robot.missionId ? `${robot.missionId}（第 ${(robot.waypointIndex ?? 0) + 1} 個路徑點）` : '無'}
        </dd>
        <dt>最後更新</dt>
        <dd>{ago <= 1 ? '剛剛' : `${ago} 秒前`}</dd>
      </dl>

      <CommandPanel robot={robot} commands={commands} upsertCommands={upsertCommands} />
      <ConfigPanel robotId={robot.id} config={config} upsertConfig={upsertConfig} />

      <h3>近期事件</h3>
      <EventFeed events={events} compact />
    </section>
  );
}
