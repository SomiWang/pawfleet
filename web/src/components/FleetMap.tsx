import { memo, useEffect, useState } from 'react';
import type { Point } from '@pawfleet/protocol';
import type { RobotInfo, RobotLive } from '@pawfleet/protocol/api';
import type { SiteData } from '../useFleet.ts';
import { STATE_COLOR, displayState } from '../stateStyle.ts';

interface Props {
  site: SiteData;
  robots: RobotLive[];
  info: Map<string, RobotInfo>;
  selected: string | null;
  onSelect: (id: string | null) => void;
  serverNow: number;
  showRoutes: boolean;
}

/**
 * Site floor plan (SVG in meters, same coordinate system as the robots).
 * Pushes arrive every 500 ms; markers are tweened with CSS transitions so movement looks continuous.
 */
export function FleetMap({ site, robots, info, selected, onSelect, serverNow, showRoutes }: Props) {
  const { width, height } = site.site;
  const trail = useTrail(selected, robots.find((r) => r.id === selected) ?? null);

  return (
    <svg
      className="fleet-map"
      viewBox={`-2 -2 ${width + 4} ${height + 4}`}
      role="img"
      aria-label={`${site.site.name} floor plan`}
      onClick={() => onSelect(null)}
    >
      <Background site={site} showRoutes={showRoutes} />

      {trail.length > 1 && (
        <polyline className="trail" points={trail.map((p) => `${p.x},${p.y}`).join(' ')} />
      )}

      {robots.map((r) =>
        r.pos ? (
          <RobotMarker
            key={r.id}
            robot={r}
            label={info.get(r.id)?.name ?? r.id}
            color={STATE_COLOR[displayState(r, serverNow)]}
            selected={r.id === selected}
            onSelect={onSelect}
          />
        ) : null,
      )}
    </svg>
  );
}

const Background = memo(function Background({ site, showRoutes }: { site: SiteData; showRoutes: boolean }) {
  return (
    <g>
      <rect x={0} y={0} width={site.site.width} height={site.site.height} className="site-floor" />
      {site.areas.map((a) => (
        <g key={a.id}>
          <rect x={a.x} y={a.y} width={a.width} height={a.height} className={`area area-${a.kind}`} rx={0.8} />
          <text x={a.x + 1.2} y={a.y + 3} className="area-label">
            {a.name}
          </text>
        </g>
      ))}
      {showRoutes &&
        site.routes.map((r) => (
          <polyline
            key={r.id}
            className="route"
            points={[...r.waypoints, r.waypoints[0]!].map((p) => `${p.x},${p.y}`).join(' ')}
          />
        ))}
      {site.docks.map((d, i) => (
        <rect key={i} x={d.x - 0.6} y={d.y - 0.6} width={1.2} height={1.2} className="dock" />
      ))}
    </g>
  );
});

const RobotMarker = memo(function RobotMarker({
  robot,
  label,
  color,
  selected,
  onSelect,
}: {
  robot: RobotLive;
  label: string;
  color: string;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const { x, y } = robot.pos!;
  return (
    <g
      className={`robot${selected ? ' selected' : ''}`}
      style={{ transform: `translate(${x}px, ${y}px)` }}
      onClick={(e) => {
        e.stopPropagation();
        onSelect(robot.id);
      }}
      tabIndex={0}
      role="button"
      aria-label={label}
      onKeyDown={(e) => e.key === 'Enter' && onSelect(robot.id)}
    >
      {selected && <circle r={3} className="robot-halo" />}
      <g style={{ transform: `rotate(${robot.heading}deg)` }} className="robot-body">
        <circle r={1.4} fill={color} />
        <path d="M 1.2 -0.8 L 2.6 0 L 1.2 0.8 Z" fill={color} />
      </g>
      {selected && (
        <text y={-2.8} className="robot-label">
          {label}
        </text>
      )}
    </g>
  );
});

/** Selected robot: load the last 5 minutes of track first, then follow live positions */
function useTrail(id: string | null, live: RobotLive | null): Point[] {
  const [trail, setTrail] = useState<Point[]>([]);
  useEffect(() => {
    setTrail([]);
    if (!id) return;
    let cancelled = false;
    void fetch(`/api/robots/${id}/track?minutes=5`)
      .then((r) => r.json())
      .then((rows: Array<{ x: number; y: number }>) => {
        if (!cancelled) setTrail(rows.map((r) => ({ x: r.x, y: r.y })));
      });
    return () => {
      cancelled = true;
    };
  }, [id]);
  const pos = live?.pos;
  useEffect(() => {
    if (!pos) return;
    setTrail((t) => {
      const last = t[t.length - 1];
      if (last && last.x === pos.x && last.y === pos.y) return t;
      return [...t, pos].slice(-600);
    });
  }, [pos?.x, pos?.y]); // eslint-disable-line react-hooks/exhaustive-deps
  return trail;
}
