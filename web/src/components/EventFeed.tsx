import type { RobotEvent } from '@pawfleet/protocol';
import type { RobotInfo } from '@pawfleet/protocol/api';

const EVENT_LABEL: Record<RobotEvent['type'], string> = {
  low_battery: 'Low battery, returning to dock',
  obstacle_detected: 'Obstacle ahead, waiting',
  obstacle_cleared: 'Path clear, moving on',
  sensor_fault: 'Sensor fault, slowing down',
  sensor_recovered: 'Sensor recovered',
  fall_detected: 'Fall detected',
  recovered: 'Recovered',
  mission_started: 'Mission started',
  mission_completed: 'Mission completed',
  mission_aborted: 'Mission aborted',
  charging_started: 'Charging started',
  charging_completed: 'Charging completed',
  estop_engaged: 'E-stop engaged',
  estop_released: 'E-stop released',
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
  if (events.length === 0) return <p className="muted empty">No events yet</p>;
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
