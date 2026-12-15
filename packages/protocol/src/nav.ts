import type { Point } from './index.ts';
import { ELEVATORS, OBSTACLES, SITE, UPPER_FLOOR_AREAS, isFloor, type Elevator } from './site.ts';

/**
 * Path planning on the site map, shared by the simulator (robots follow it) and the web app (route preview).
 *
 * Each floor is an occupancy grid of 0.5 m cells; obstacles are inflated by the robot's radius.
 * A straight line is used whenever it is clear (most patrol legs); otherwise A* (8-connected, no corner
 * cutting) finds a path, which is then shortened by line-of-sight smoothing. Results are cached, so a fleet
 * that repeats the same legs plans each one once.
 * Moving between floors goes through the elevator of the building the upper-floor end is in.
 */

const CELL = 0.5;
const ROBOT_RADIUS = 0.6;
const COLS = Math.round(SITE.width / CELL);
const ROWS = Math.round(SITE.height / CELL);

const grids = new Map<number, Uint8Array>();

function grid(floor: number): Uint8Array {
  let g = grids.get(floor);
  if (g) return g;
  g = new Uint8Array(COLS * ROWS); // 0 = free, 1 = blocked
  const areas = UPPER_FLOOR_AREAS[floor];
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const x = (c + 0.5) * CELL;
      const y = (r + 0.5) * CELL;
      let blocked = false;
      if (areas) {
        blocked = !areas.some((a) => x > a.x && x < a.x + a.width && y > a.y && y < a.y + a.height);
      }
      if (!blocked) {
        for (const o of OBSTACLES) {
          if (o.floor !== floor) continue;
          if (
            x > o.x - ROBOT_RADIUS && x < o.x + o.width + ROBOT_RADIUS &&
            y > o.y - ROBOT_RADIUS && y < o.y + o.height + ROBOT_RADIUS
          ) {
            blocked = true;
            break;
          }
        }
      }
      g[r * COLS + c] = blocked ? 1 : 0;
    }
  }
  grids.set(floor, g);
  return g;
}

const cellOf = (p: Point) => ({
  c: Math.min(COLS - 1, Math.max(0, Math.floor(p.x / CELL))),
  r: Math.min(ROWS - 1, Math.max(0, Math.floor(p.y / CELL))),
});

function freeCell(g: Uint8Array, c: number, r: number): boolean {
  return c >= 0 && r >= 0 && c < COLS && r < ROWS && g[r * COLS + c] === 0;
}

/** Whether a robot can stand at p on this floor */
export function isWalkable(floor: number, p: Point): boolean {
  if (!isFloor(floor)) return false;
  if (p.x < 0 || p.y < 0 || p.x > SITE.width || p.y > SITE.height) return false;
  const { c, r } = cellOf(p);
  return freeCell(grid(floor), c, r);
}

/** Whether the straight segment a-b stays clear of obstacles (sampled every quarter cell) */
export function lineClear(floor: number, a: Point, b: Point): boolean {
  const g = grid(floor);
  const d = Math.hypot(b.x - a.x, b.y - a.y);
  const steps = Math.max(1, Math.ceil(d / (CELL / 4)));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const { c, r } = cellOf({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    if (!freeCell(g, c, r)) return false;
  }
  return true;
}

/** Nearest free cell (for a start position that sits right against an obstacle) */
function nearestFree(g: Uint8Array, p: Point): { c: number; r: number } | null {
  const s = cellOf(p);
  if (freeCell(g, s.c, s.r)) return s;
  for (let rad = 1; rad < 8; rad++) {
    let best: { c: number; r: number; d: number } | null = null;
    for (let dr = -rad; dr <= rad; dr++) {
      for (let dc = -rad; dc <= rad; dc++) {
        if (Math.max(Math.abs(dr), Math.abs(dc)) !== rad) continue;
        if (!freeCell(g, s.c + dc, s.r + dr)) continue;
        const d = dc * dc + dr * dr;
        if (!best || d < best.d) best = { c: s.c + dc, r: s.r + dr, d };
      }
    }
    if (best) return best;
  }
  return null;
}

const center = (c: number, r: number): Point => ({ x: (c + 0.5) * CELL, y: (r + 0.5) * CELL });

/** Binary min-heap of cell indexes keyed by f score */
class Heap {
  private readonly items: number[] = [];
  constructor(private readonly f: Float64Array) {}
  get size() {
    return this.items.length;
  }
  push(i: number) {
    const a = this.items;
    a.push(i);
    let k = a.length - 1;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (this.f[a[p]!]! <= this.f[a[k]!]!) break;
      [a[p], a[k]] = [a[k]!, a[p]!];
      k = p;
    }
  }
  pop(): number {
    const a = this.items;
    const top = a[0]!;
    const last = a.pop()!;
    if (a.length > 0) {
      a[0] = last;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1;
        const r = l + 1;
        let m = k;
        if (l < a.length && this.f[a[l]!]! < this.f[a[m]!]!) m = l;
        if (r < a.length && this.f[a[r]!]! < this.f[a[m]!]!) m = r;
        if (m === k) break;
        [a[m], a[k]] = [a[k]!, a[m]!];
        k = m;
      }
    }
    return top;
  }
}

const DIRS = [
  [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
  [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2],
] as const;

function astar(g: Uint8Array, s: { c: number; r: number }, t: { c: number; r: number }): Array<{ c: number; r: number }> | null {
  const n = COLS * ROWS;
  const gScore = new Float64Array(n).fill(Infinity);
  const fScore = new Float64Array(n).fill(Infinity);
  const from = new Int32Array(n).fill(-1);
  const closed = new Uint8Array(n);
  const h = (c: number, r: number) => {
    const dx = Math.abs(c - t.c);
    const dy = Math.abs(r - t.r);
    return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
  };
  const start = s.r * COLS + s.c;
  const goal = t.r * COLS + t.c;
  gScore[start] = 0;
  fScore[start] = h(s.c, s.r);
  const open = new Heap(fScore);
  open.push(start);
  while (open.size > 0) {
    const cur = open.pop();
    if (cur === goal) break;
    if (closed[cur]) continue;
    closed[cur] = 1;
    const cc = cur % COLS;
    const cr = (cur - cc) / COLS;
    for (const [dc, dr, cost] of DIRS) {
      const nc = cc + dc;
      const nr = cr + dr;
      if (!freeCell(g, nc, nr)) continue;
      // No corner cutting: a diagonal step needs both side cells free
      if (dc !== 0 && dr !== 0 && (!freeCell(g, cc + dc, cr) || !freeCell(g, cc, cr + dr))) continue;
      const ni = nr * COLS + nc;
      const tentative = gScore[cur]! + cost;
      if (tentative < gScore[ni]!) {
        gScore[ni] = tentative;
        fScore[ni] = tentative + h(nc, nr);
        from[ni] = cur;
        open.push(ni);
      }
    }
  }
  if (from[goal] === -1 && goal !== start) return null;
  const out: Array<{ c: number; r: number }> = [];
  for (let k = goal; k !== -1; k = from[k]!) out.push({ c: k % COLS, r: Math.floor(k / COLS) });
  return out.reverse();
}

const cache = new Map<string, Point[] | null>();
const CACHE_MAX = 20_000;

/**
 * Path on one floor from a to b: the points to visit after a, ending exactly at b.
 * Returns null when b cannot be reached (inside an obstacle or walled off).
 */
export function planPath(floor: number, a: Point, b: Point): Point[] | null {
  if (!isFloor(floor)) return null;
  if (lineClear(floor, a, b)) return [{ x: b.x, y: b.y }];
  const key = `${floor}:${Math.round(a.x * 2)},${Math.round(a.y * 2)}>${Math.round(b.x * 2)},${Math.round(b.y * 2)}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit && [...hit.slice(0, -1), { x: b.x, y: b.y }];

  const g = grid(floor);
  // The start may sit right against an obstacle (snap to the nearest free cell); the goal must be reachable ground
  const s = nearestFree(g, a);
  const t = isWalkable(floor, b) ? cellOf(b) : null;
  let result: Point[] | null = null;
  if (s && t) {
    const cells = astar(g, s, t);
    if (cells) {
      // String pulling: from each kept point, jump to the farthest point still in sight
      const pts = [a, ...cells.map((k) => center(k.c, k.r)), b];
      const kept: Point[] = [];
      let i = 0;
      while (i < pts.length - 1) {
        let j = pts.length - 1;
        while (j > i + 1 && !lineClear(floor, pts[i]!, pts[j]!)) j--;
        kept.push(pts[j]!);
        i = j;
      }
      result = kept;
    }
  }
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(key, result);
  return result && [...result.slice(0, -1), { x: b.x, y: b.y }];
}

export interface Place {
  floor: number;
  pos: Point;
}

/** One step of a trip: walk to a point on the current floor, or ride an elevator to another floor */
export type NavStep =
  | { kind: 'walk'; floor: number; to: Point }
  | { kind: 'ride'; elevator: string; from: number; to: number };

/** The elevator to use between two places on different floors: the one in the building the upper end is in */
export function elevatorFor(a: Place, b: Place): Elevator | undefined {
  const upper = a.floor > b.floor ? a : b;
  const areas = UPPER_FLOOR_AREAS[upper.floor] ?? [];
  const idx = areas.findIndex((r) => upper.pos.x >= r.x && upper.pos.x <= r.x + r.width && upper.pos.y >= r.y && upper.pos.y <= r.y + r.height);
  const building = idx === 0 ? 'A' : idx === 1 ? 'B' : undefined;
  return ELEVATORS.find((e) => e.building === building && e.floors.includes(a.floor) && e.floors.includes(b.floor));
}

/** A full trip, possibly across floors. Null when there is no way there. */
export function planTrip(from: Place, to: Place): NavStep[] | null {
  const walk = (floor: number, a: Point, b: Point): NavStep[] | null =>
    planPath(floor, a, b)?.map((p) => ({ kind: 'walk' as const, floor, to: p })) ?? null;
  if (from.floor === to.floor) return walk(from.floor, from.pos, to.pos);
  const e = elevatorFor(from, to);
  if (!e) return null;
  const lift = { x: e.x, y: e.y };
  const first = walk(from.floor, from.pos, lift);
  const last = walk(to.floor, lift, to.pos);
  if (!first || !last) return null;
  return [...first, { kind: 'ride', elevator: e.id, from: from.floor, to: to.floor }, ...last];
}
