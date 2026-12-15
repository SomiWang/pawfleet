import { useEffect, useMemo, useState } from 'react';
import { commandAllowed, type CommandType } from '@pawfleet/protocol';
import type { CommandView, RobotLive } from '@pawfleet/protocol/api';
import { api } from '../api.ts';

const COMMAND_LABEL: Record<CommandType, string> = {
  pause: '暫停',
  resume: '繼續',
  return_to_dock: '返航充電',
  estop: '急停',
  release_estop: '解除急停',
  set_speed: '設定速度',
  start_mission: '開始任務',
  cancel_mission: '取消任務',
};

const STATUS_LABEL: Record<CommandView['status'], string> = {
  queued: '排隊中',
  sent: '已送出',
  received: '機器狗已收到',
  completed: '完成',
  failed: '失敗',
  rejected: '被拒絕',
  timed_out: '逾時',
};

const REASON_LABEL: Record<string, string> = {
  expired: '送達時已過期',
  invalid_state: '目前狀態不能執行',
  estopped: '急停中',
  invalid_params: '參數超出機器狗允許範圍',
  unknown_command: '機器狗不支援',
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

  // 選到一台就載入它的指令歷史，之後靠 WebSocket 更新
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
      <h3>遠端指令</h3>
      {!robot.online && <p className="warn">機器狗離線中：指令會排隊，上線後送達；超過有效期就判定逾時。</p>}

      {estopped ? (
        <button className="btn btn-release" disabled={!robot.online} onClick={() => void send('release_estop')}>
          解除急停
        </button>
      ) : (
        <button className="btn btn-estop" onClick={() => void send('estop')}>
          急停
        </button>
      )}

      <div className="btn-row">
        {BUTTONS.map((t) => (
          <button key={t} className="btn" disabled={!can(t)} onClick={() => void send(t)}>
            {COMMAND_LABEL[t]}
          </button>
        ))}
      </div>

      <div className="speed-row">
        <label htmlFor="speed">速度</label>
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
          套用
        </button>
      </div>
      {speed > 2 && <p className="hint-inline">這個型號上限 2.0 m/s，超過會被機器狗拒絕（可用來展示）。</p>}

      {error && <p className="error">{error}</p>}

      <ol className="command-list">
        {list.map((c) => (
          <CommandRow key={c.id} c={c} />
        ))}
        {list.length === 0 && <li className="muted empty">還沒有指令</li>}
      </ol>
    </div>
  );
}

function CommandRow({ c }: { c: CommandView }) {
  const done = c.finishedAt !== null;
  const latency = (t: number | null) => (t === null ? null : `${Math.max(0, t - c.issuedAt)} ms`);
  const steps: Array<[string, string | null, boolean]> = [
    ['送出', c.lastSentAt ? (c.attempts > 1 ? `第 ${c.attempts} 次` : '') : null, c.attempts > 0],
    ['收到', latency(c.receivedAt), c.receivedAt !== null],
    [done ? STATUS_LABEL[c.status] : '結果', done ? latency(c.finishedAt) : null, done],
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
      <div className="timeline" aria-label="指令進度">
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
