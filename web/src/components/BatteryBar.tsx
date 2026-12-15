export function BatteryBar({ value }: { value: number | null }) {
  if (value === null) return <span className="battery muted">—</span>;
  const level = value <= 20 ? 'low' : value <= 40 ? 'mid' : 'ok';
  return (
    <span className="battery" title={`Battery ${value}%`}>
      <span className="battery-track">
        <span className={`battery-fill ${level}`} style={{ width: `${Math.max(2, value)}%` }} />
      </span>
      <span className="battery-text">{Math.round(value)}%</span>
    </span>
  );
}
