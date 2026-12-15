import type { RobotEvent } from '@pawfleet/protocol';
import type { RobotInfo } from '@pawfleet/protocol/api';

const EVENT_LABEL: Record<RobotEvent['type'], string> = {
  low_battery: '低電量，自動返航',
  fall_detected: '偵測到跌倒',
  recovered: '已恢復',
  mission_started: '開始任務',
  mission_completed: '任務完成',
  mission_aborted: '任務中止',
  charging_started: '開始充電',
  charging_completed: '充電完成',
  estop_engaged: '急停',
  estop_released: '解除急停',
};

const time = (ts: number) =>
  new Date(ts).toLocaleTimeString('zh-TW', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function EventFeed({
  events,
  info,
  compact,
  onSelect,
}: {
  events: RobotEvent[];
  info?: Map<string, RobotInfo>;
  compact?: boolean;
  onSelect?: (id: string) => void;
}) {
  if (events.length === 0) return <p className="muted empty">目前沒有事件</p>;
  return (
    <ol className={`event-feed${compact ? ' compact' : ''}`}>
      {events.map((e) => (
        <li key={e.eventId} className={`event sev-${e.severity}`}>
          <time>{time(e.ts)}</time>
          {!compact && (
            <button className="link" onClick={() => onSelect?.(e.robotId)}>
              {info?.get(e.robotId)?.name ?? e.robotId}
            </button>
          )}
          <span>{EVENT_LABEL[e.type] ?? e.type}</span>
        </li>
      ))}
    </ol>
  );
}
