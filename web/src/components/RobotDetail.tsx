import type { RobotEvent } from '@pawfleet/protocol';
import type { RobotInfo, RobotLive } from '@pawfleet/protocol/api';
import { STATE_COLOR, STATE_LABEL, displayState } from '../stateStyle.ts';
import { BatteryBar } from './BatteryBar.tsx';
import { EventFeed } from './EventFeed.tsx';

export function RobotDetail({
  robot,
  info,
  events,
  serverNow,
  onClose,
}: {
  robot: RobotLive;
  info: RobotInfo | undefined;
  events: RobotEvent[];
  serverNow: number;
  onClose: () => void;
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

      <p className="hint">遠端指令（暫停、返航、急停）與參數設定在下一步加入。</p>

      <h3>近期事件</h3>
      <EventFeed events={events} compact />
    </section>
  );
}
