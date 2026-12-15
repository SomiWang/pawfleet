import type { Point } from './index.ts';

/**
 * Default site: a 120 m x 80 m factory with two floors. Origin at top left, x to the right, y down, meters.
 * 1F: two buildings (A, B) with walls, doors and storage racks, the main aisle between them, and the charging area below.
 * 2F: the upper floors of both buildings (rack rows), reached by one elevator per building.
 * The simulator plans paths on this map (see nav.ts) and the frontend draws it from the same data.
 */
export const SITE = { name: 'Zhubei Demo Plant', width: 120, height: 80 } as const;

export interface Floor {
  id: number;
  name: string;
}

export const FLOORS: Floor[] = [
  { id: 1, name: '1F' },
  { id: 2, name: '2F' },
];

export const DEFAULT_FLOOR = 1;

export function isFloor(id: unknown): id is number {
  return typeof id === 'number' && FLOORS.some((f) => f.id === id);
}

export interface Route {
  id: string;
  name: string;
  floor: number;
  waypoints: Point[];
}

export const ROUTES: Route[] = [
  {
    id: 'route-a-perimeter',
    name: 'Building A perimeter',
    floor: 1,
    waypoints: [
      { x: 8, y: 8 }, { x: 52, y: 8 }, { x: 52, y: 52 }, { x: 8, y: 52 },
    ],
  },
  {
    id: 'route-b-perimeter',
    name: 'Building B perimeter',
    floor: 1,
    waypoints: [
      { x: 68, y: 8 }, { x: 112, y: 8 }, { x: 112, y: 52 }, { x: 68, y: 52 },
    ],
  },
  {
    id: 'route-main-aisle',
    name: 'Main aisle',
    floor: 1,
    waypoints: [
      { x: 60, y: 6 }, { x: 60, y: 56 },
    ],
  },
  {
    id: 'route-a-inner',
    name: 'Building A line',
    floor: 1,
    waypoints: [
      { x: 16, y: 20 }, { x: 44, y: 20 }, { x: 44, y: 32 }, { x: 16, y: 32 }, { x: 16, y: 44 }, { x: 44, y: 44 },
      { x: 48, y: 44 }, { x: 48, y: 14 }, { x: 16, y: 14 },
    ],
  },
  {
    id: 'route-b-inner',
    name: 'Building B line',
    floor: 1,
    waypoints: [
      { x: 76, y: 20 }, { x: 104, y: 20 }, { x: 104, y: 32 }, { x: 76, y: 32 }, { x: 76, y: 44 }, { x: 104, y: 44 },
      { x: 108, y: 44 }, { x: 108, y: 14 }, { x: 76, y: 14 },
    ],
  },
  {
    id: 'route-a2-racks',
    name: 'Building A 2F rack rows',
    floor: 2,
    waypoints: [
      { x: 10, y: 10 }, { x: 24, y: 10 }, { x: 24, y: 48 }, { x: 36, y: 48 }, { x: 36, y: 10 }, { x: 48, y: 10 },
      { x: 48, y: 48 }, { x: 10, y: 48 },
    ],
  },
  {
    id: 'route-b2-racks',
    name: 'Building B 2F rack rows',
    floor: 2,
    waypoints: [
      { x: 70, y: 10 }, { x: 84, y: 10 }, { x: 84, y: 48 }, { x: 96, y: 48 }, { x: 96, y: 10 }, { x: 108, y: 10 },
      { x: 108, y: 48 }, { x: 70, y: 48 },
    ],
  },
];

/** The charging area is on 1F at the bottom, with a dock every 3 meters */
export function dockFor(index: number): Point {
  const perRow = 36;
  const col = index % perRow;
  const row = Math.floor(index / perRow) % 3;
  return { x: 6 + col * 3, y: 66 + row * 4 };
}
export const DOCK_FLOOR = 1;

export function insideSite(p: Point): boolean {
  return p.x >= 0 && p.x <= SITE.width && p.y >= 0 && p.y <= SITE.height;
}

/** Buildings and areas on the floor plan, for frontend drawing (same coordinate system as the patrol routes) */
export interface Area {
  id: string;
  name: string;
  kind: 'building' | 'aisle' | 'charging';
  floor: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

const BLDG_A = { x: 4, y: 4, width: 52, height: 52 };
const BLDG_B = { x: 64, y: 4, width: 52, height: 52 };

export const AREAS: Area[] = [
  { id: 'bldg-a', name: 'Building A', kind: 'building', floor: 1, ...BLDG_A },
  { id: 'bldg-b', name: 'Building B', kind: 'building', floor: 1, ...BLDG_B },
  { id: 'aisle', name: 'Aisle', kind: 'aisle', floor: 1, x: 56, y: 2, width: 8, height: 58 },
  { id: 'charging', name: 'Charging area', kind: 'charging', floor: 1, x: 3, y: 61, width: 114, height: 16 },
  { id: 'bldg-a-2f', name: 'Building A 2F', kind: 'building', floor: 2, ...BLDG_A },
  { id: 'bldg-b-2f', name: 'Building B 2F', kind: 'building', floor: 2, ...BLDG_B },
];

/** Something a robot cannot pass: a wall segment or a storage rack */
export interface Obstacle {
  floor: number;
  kind: 'wall' | 'rack';
  x: number;
  y: number;
  width: number;
  height: number;
}

const WALL = 0.6;

/** Walls around a rectangle, with door gaps given as [side, from, to] along that side */
function walls(
  floor: number,
  r: { x: number; y: number; width: number; height: number },
  doors: Array<['n' | 's' | 'e' | 'w', number, number]> = [],
): Obstacle[] {
  const out: Obstacle[] = [];
  const x2 = r.x + r.width;
  const y2 = r.y + r.height;
  const side = (s: 'n' | 's' | 'e' | 'w', a: number, b: number) => {
    const gaps = doors.filter((d) => d[0] === s).map((d) => [d[1], d[2]] as const).sort((p, q) => p[0] - q[0]);
    let start = a;
    for (const [g1, g2] of [...gaps, [b, b] as const]) {
      if (g1 > start) {
        if (s === 'n' || s === 's') {
          out.push({ floor, kind: 'wall', x: start, y: (s === 'n' ? r.y : y2) - WALL / 2, width: g1 - start, height: WALL });
        } else {
          out.push({ floor, kind: 'wall', x: (s === 'w' ? r.x : x2) - WALL / 2, y: start, width: WALL, height: g1 - start });
        }
      }
      start = g2;
    }
  };
  side('n', r.x, x2);
  side('s', r.x, x2);
  side('w', r.y, y2);
  side('e', r.y, y2);
  return out;
}

const rack = (floor: number, x: number, y: number, width: number, height: number): Obstacle => ({
  floor, kind: 'rack', x, y, width, height,
});

export const OBSTACLES: Obstacle[] = [
  // 1F: each building has a door to the aisle and a door to the charging area
  ...walls(1, BLDG_A, [['e', 26, 34], ['s', 24, 36]]),
  ...walls(1, BLDG_B, [['w', 26, 34], ['s', 84, 96]]),
  rack(1, 20, 23, 20, 6), rack(1, 20, 35, 20, 6),
  rack(1, 80, 23, 20, 6), rack(1, 80, 35, 20, 6),
  // 2F: closed floors, three rack rows each
  ...walls(2, BLDG_A),
  ...walls(2, BLDG_B),
  rack(2, 16, 14, 4, 30), rack(2, 28, 14, 4, 30), rack(2, 40, 14, 4, 30),
  rack(2, 76, 14, 4, 30), rack(2, 88, 14, 4, 30), rack(2, 100, 14, 4, 30),
];

/** Floors other than 1F are only walkable inside these rectangles (the building footprints) */
export const UPPER_FLOOR_AREAS: Record<number, Array<{ x: number; y: number; width: number; height: number }>> = {
  2: [BLDG_A, BLDG_B],
};

export interface Elevator {
  id: string;
  name: string;
  /** Same position on every floor it serves */
  x: number;
  y: number;
  floors: number[];
  /** Upper floor area it serves (index into UPPER_FLOOR_AREAS) */
  building: 'A' | 'B';
}

export const ELEVATORS: Elevator[] = [
  { id: 'elev-a', name: 'Elevator A', x: 30, y: 48, floors: [1, 2], building: 'A' },
  { id: 'elev-b', name: 'Elevator B', x: 90, y: 48, floors: [1, 2], building: 'B' },
];

/** Seconds a ride takes (doors, travel, doors) */
export const ELEVATOR_RIDE_SEC = 6;
