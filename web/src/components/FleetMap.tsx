import { memo, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import type { Point } from '@pawfleet/protocol';
import type { MissionView, RobotInfo, RobotLive } from '@pawfleet/protocol/api';
import { isWalkable, planPath } from '@pawfleet/protocol/nav';
import type { SiteData } from '../useFleet.ts';
import { STATE_COLOR, displayState } from '../stateStyle.ts';

export interface RouteDraft {
  waypoints: Point[];
  loop: boolean;
  floor: number;
}

interface Props {
  site: SiteData;
  /** Floor being shown */
  floor: number;
  /** Robots to draw (after filters) */
  robots: RobotLive[];
  /** Every robot's live state, for the charging docks (a filter must not hide who is charging) */
  live: Map<string, RobotLive>;
  info: Map<string, RobotInfo>;
  missions: MissionView[];
  selected: string | null;
  onSelect: (id: string | null) => void;
  serverNow: number;
  showRoutes: boolean;
  /** A saved mission to preview (highlighted in the Missions tab) */
  preview?: RouteDraft | null;
  /** Route planning mode: map clicks add waypoints instead of selecting robots */
  planning?: (RouteDraft & { onAdd: (p: Point) => void; onBlocked: (p: Point) => void }) | null;
}

const dockKey = (p: Point) => `${p.x},${p.y}`;
/** Waypoints snap to a 0.5 m grid so saved routes stay tidy */
const snap = (v: number) => Math.round(v * 2) / 2;

/** Resolve a robot's missionId to its waypoints: planned missions, or the built-in auto patrol routes */
export function missionRoute(
  missionId: string | null,
  missions: MissionView[],
  site: SiteData,
): (RouteDraft & { name: string }) | null {
  if (!missionId) return null;
  const m = missions.find((x) => x.id === missionId);
  if (m) return { name: m.name, waypoints: m.waypoints, loop: m.loop, floor: m.floor };
  if (missionId.startsWith('auto-')) {
    const r = site.routes.find((x) => x.id === missionId.slice(5));
    if (r) return { name: `${r.name} (auto patrol)`, waypoints: r.waypoints, loop: true, floor: r.floor };
  }
  return null;
}

/**
 * Site floor plan (SVG in meters, same coordinate system as the robots).
 * Pushes arrive every 500 ms; markers are tweened with CSS transitions so movement looks continuous.
 */
export function FleetMap({
  site, floor, robots, live, info, missions, selected, onSelect, serverNow, showRoutes, preview, planning,
}: Props) {
  const { width, height } = site.site;
  const svgRef = useRef<SVGSVGElement>(null);
  const selectedLive = selected ? live.get(selected) ?? null : null;
  const trail = useTrail(planning ? null : selected, selectedLive, serverNow);
  const activeRoute = planning ? null : missionRoute(selectedLive?.missionId ?? null, missions, site);
  const onFloor = robots.filter((r) => (r.floor ?? 1) === floor);

  // Smaller markers for big fleets so hundreds of robots on the same aisles stay readable
  const markerScale = onFloor.length > 300 ? 0.55 : onFloor.length > 100 ? 0.75 : 1;

  const onClick = (e: MouseEvent<SVGSVGElement>) => {
    if (!planning) return onSelect(null);
    const ctm = svgRef.current?.getScreenCTM();
    if (!ctm) return;
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse());
    const pt = { x: snap(p.x), y: snap(p.y) };
    if (pt.x < 0 || pt.y < 0 || pt.x > width || pt.y > height) return;
    if (isWalkable(floor, pt)) planning.onAdd(pt);
    else planning.onBlocked(pt);
  };

  return (
    <svg
      ref={svgRef}
      className={`fleet-map${planning ? ' planning' : ''}`}
      viewBox={`-2 -2 ${width + 4} ${height + 4}`}
      role="img"
      aria-label={`${site.site.name} floor plan`}
      onClick={onClick}
    >
      <Background site={site} floor={floor} showRoutes={showRoutes && !planning} />
      {floor === site.dockFloor && <Docks site={site} live={live} info={info} selected={selected} serverNow={serverNow} />}
      <Elevators site={site} floor={floor} live={live} />

      {preview && !planning && preview.floor === floor && <RoutePath route={preview} className="mission-preview" />}

      {activeRoute && selectedLive && activeRoute.floor === floor && (
        <RoutePath
          route={activeRoute}
          className="mission-active"
          current={selectedLive.state === 'patrolling' || selectedLive.state === 'paused' ? selectedLive.waypointIndex : null}
        />
      )}

      {selectedLive?.pos && selectedLive.state === 'returning' && selectedLive.floor === site.dockFloor && floor === site.dockFloor && info.get(selectedLive.id)?.dock && (
        <PlannedLine floor={floor} from={selectedLive.pos} to={info.get(selectedLive.id)!.dock!} className="dock-path" />
      )}

      <Trail points={trail} floor={floor} now={serverNow} />

      {onFloor.map((r) =>
        r.pos ? (
          <RobotMarker
            key={r.id}
            robot={r}
            label={info.get(r.id)?.name ?? r.id}
            color={STATE_COLOR[displayState(r, serverNow)]}
            selected={r.id === selected}
            onSelect={onSelect}
            scale={markerScale}
          />
        ) : null,
      )}

      {planning && <RoutePath route={planning} className="mission-draft" numbered />}
    </svg>
  );
}

/** Each leg as the robot will actually walk it (A* around walls and racks), so the map never shows a line through a wall */
function plannedPoints(floor: number, waypoints: Point[], loop: boolean): Point[] {
  if (waypoints.length === 0) return [];
  const legs = loop && waypoints.length > 2 ? [...waypoints, waypoints[0]!] : waypoints;
  const out: Point[] = [legs[0]!];
  for (let i = 1; i < legs.length; i++) {
    const path = planPath(floor, legs[i - 1]!, legs[i]!);
    out.push(...(path ?? [legs[i]!]));
  }
  return out;
}

function PlannedLine({ floor, from, to, className }: { floor: number; from: Point; to: Point; className: string }) {
  const pts = [from, ...(planPath(floor, from, to) ?? [to])];
  return <polyline className={className} points={pts.map((p) => `${p.x},${p.y}`).join(' ')} />;
}

/**
 * The selected robot's recent track: the last 2 minutes on this floor, fading with age, so an old trip
 * (for example to the dock and back) is not mistaken for what the robot is doing now.
 */
function Trail({ points, floor, now }: { points: TrailPoint[]; floor: number; now: number }) {
  const segs: Array<{ pts: TrailPoint[]; age: number }> = [];
  let cur: TrailPoint[] = [];
  const flush = () => {
    if (cur.length > 1) segs.push({ pts: cur, age: now - cur[cur.length - 1]!.ts });
  };
  for (const p of points) {
    if (p.floor !== floor || now - p.ts > TRAIL_MS) {
      flush();
      cur = [];
      continue;
    }
    cur.push(p);
    // Break into ~15 s pieces so each piece can fade on its own
    if (cur.length > 1 && cur[cur.length - 1]!.ts - cur[0]!.ts > 15_000) {
      flush();
      cur = [p];
    }
  }
  flush();
  return (
    <g className="trail-group">
      {segs.map((s, i) => (
        <polyline
          key={i}
          className="trail"
          style={{ strokeOpacity: Math.max(0.08, 0.6 * (1 - s.age / TRAIL_MS)) }}
          points={s.pts.map((p) => `${p.x},${p.y}`).join(' ')}
        />
      ))}
    </g>
  );
}

/** Elevators: shown on every floor they serve, with how many robots are riding or waiting there */
function Elevators({ site, floor, live }: { site: SiteData; floor: number; live: Map<string, RobotLive> }) {
  return (
    <g className="elevators">
      {site.elevators
        .filter((e) => e.floors.includes(floor))
        .map((e) => {
          let here = 0;
          for (const l of live.values()) if (l.pos && Math.hypot(l.pos.x - e.x, l.pos.y - e.y) < 0.6 && l.speed === 0) here++;
          return (
            <g key={e.id} transform={`translate(${e.x} ${e.y})`}>
              <rect x={-1.6} y={-1.6} width={3.2} height={3.2} rx={0.4} className="elevator" />
              <text className="elevator-icon" dy={0.7}>⇅</text>
              <text className="elevator-label" y={3.4}>
                {e.name}
                {here > 0 ? ` · ${here}` : ''}
              </text>
            </g>
          );
        })}
    </g>
  );
}
/** A mission route: path, waypoint dots, optional numbers and the waypoint the robot is heading to */
function RoutePath({
  route,
  className,
  current = null,
  numbered = false,
}: {
  route: RouteDraft;
  className: string;
  current?: number | null;
  numbered?: boolean;
}) {
  const pts = useMemo(() => plannedPoints(route.floor, route.waypoints, route.loop), [route.floor, route.waypoints, route.loop]);
  return (
    <g className={`route-path ${className}`}>
      {pts.length > 1 && <polyline points={pts.map((p) => `${p.x},${p.y}`).join(' ')} />}
      {route.waypoints.map((p, i) => (
        <g key={i} transform={`translate(${p.x} ${p.y})`}>
          <circle r={numbered ? 1.3 : 0.7} className={i === current ? 'wp current' : 'wp'} />
          {numbered && (
            <text className="wp-num" dy={0.55}>
              {i + 1}
            </text>
          )}
        </g>
      ))}
      {current != null && route.waypoints[current] && (
        <circle className="wp-target" cx={route.waypoints[current]!.x} cy={route.waypoints[current]!.y} r={1.8} />
      )}
    </g>
  );
}

/**
 * Charging docks: a dock lights up while its robot is charging (with the battery level under it),
 * shows a softer tint while its robot is on the way back, and the selected robot's dock gets an outline.
 */
function Docks({
  site,
  live,
  info,
  selected,
  serverNow,
}: {
  site: SiteData;
  live: Map<string, RobotLive>;
  info: Map<string, RobotInfo>;
  selected: string | null;
  serverNow: number;
}) {
  const owners = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of info.values()) if (r.dock) m.set(dockKey(r.dock), r.id);
    return m;
  }, [info]);

  let charging = 0;
  let returning = 0;
  const docks = site.docks.map((d, i) => {
    const owner = owners.get(dockKey(d));
    const l = owner ? live.get(owner) : undefined;
    const st = l ? displayState(l, serverNow) : null;
    if (st === 'charging') charging++;
    if (st === 'returning') returning++;
    const cls = ['dock', owner ? 'assigned' : '', st === 'charging' ? 'charging' : '', st === 'returning' ? 'awaiting' : '', owner && owner === selected ? 'mine' : '']
      .filter(Boolean)
      .join(' ');
    return (
      <g key={i} className={cls}>
        {st === 'charging' && <rect x={d.x - 1.35} y={d.y - 1.35} width={2.7} height={2.7} rx={0.5} className="dock-glow" />}
        <rect x={d.x - 0.6} y={d.y - 0.6} width={1.2} height={1.2} className="dock-pad" />
        {owner === selected && <rect x={d.x - 1.6} y={d.y - 1.6} width={3.2} height={3.2} rx={0.6} className="dock-mine" />}
        {st === 'charging' && l?.battery != null && (
          <text x={d.x} y={d.y + 3.4} className="dock-label">
            {Math.round(l.battery)}%
          </text>
        )}
      </g>
    );
  });

  const area = site.areas.find((a) => a.kind === 'charging');
  return (
    <g className="docks">
      {docks}
      {area && (
        <text x={area.x + area.width - 1.2} y={area.y + 3} className="area-label dock-summary">
          {charging} charging · {returning} returning
        </text>
      )}
    </g>
  );
}

const Background = memo(function Background({ site, floor, showRoutes }: { site: SiteData; floor: number; showRoutes: boolean }) {
  return (
    <g>
      <rect x={0} y={0} width={site.site.width} height={site.site.height} className="site-floor" />
      {site.areas.filter((a) => a.floor === floor).map((a) => (
        <g key={a.id}>
          <rect x={a.x} y={a.y} width={a.width} height={a.height} className={`area area-${a.kind}`} rx={0.8} />
          <text x={a.x + 1.2} y={a.y + 3} className="area-label">
            {a.name}
          </text>
        </g>
      ))}
      {site.obstacles
        .filter((o) => o.floor === floor)
        .map((o, i) => (
          <rect key={i} x={o.x} y={o.y} width={o.width} height={o.height} className={`obstacle obstacle-${o.kind}`} />
        ))}
      {showRoutes &&
        site.routes.filter((r) => r.floor === floor).map((r) => (
          <polyline
            key={r.id}
            className="route"
            points={[...r.waypoints, r.waypoints[0]!].map((p) => `${p.x},${p.y}`).join(' ')}
          />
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
  scale,
}: {
  robot: RobotLive;
  label: string;
  color: string;
  selected: boolean;
  onSelect: (id: string) => void;
  scale: number;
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
      <g style={{ transform: `rotate(${robot.heading}deg) scale(${selected ? 1 : scale})` }} className="robot-body">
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

const TRAIL_MS = 120_000;

interface TrailPoint extends Point {
  floor: number;
  ts: number;
}

/** Selected robot: load the last 2 minutes of track first, then follow live positions */
function useTrail(id: string | null, live: RobotLive | null, serverNow: number): TrailPoint[] {
  const [trail, setTrail] = useState<TrailPoint[]>([]);
  useEffect(() => {
    setTrail([]);
    if (!id) return;
    let cancelled = false;
    void fetch(`/api/robots/${id}/track?minutes=2`)
      .then((r) => r.json())
      .then((rows: Array<{ ts: number; x: number; y: number; floor?: number }>) => {
        if (!cancelled) setTrail(rows.map((r) => ({ x: r.x, y: r.y, floor: r.floor ?? 1, ts: r.ts })));
      });
    return () => {
      cancelled = true;
    };
  }, [id]);
  const pos = live?.pos;
  useEffect(() => {
    if (!pos || !live) return;
    setTrail((t) => {
      const last = t[t.length - 1];
      if (last && last.x === pos.x && last.y === pos.y && last.floor === live.floor) return t;
      const next = [...t, { x: pos.x, y: pos.y, floor: live.floor ?? 1, ts: live.ts ?? serverNow }];
      return next.filter((p) => serverNow - p.ts <= TRAIL_MS).slice(-600);
    });
  }, [pos?.x, pos?.y, live?.floor]); // eslint-disable-line react-hooks/exhaustive-deps
  return trail;
}
