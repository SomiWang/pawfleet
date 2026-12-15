import type { Point } from './index.ts';

/**
 * Default site: a 120 m x 80 m factory floor plan, origin at top left, x to the right, y down.
 * Two buildings (A, B) with the main aisle between them and the charging area below.
 * All patrol routes run along aisles; the frontend draws the floor plan from the same data.
 */
export const SITE = { name: 'Zhubei Demo Plant', width: 120, height: 80 } as const;

export interface Route {
  id: string;
  name: string;
  waypoints: Point[];
}

export const ROUTES: Route[] = [
  {
    id: 'route-a-perimeter',
    name: 'Building A perimeter',
    waypoints: [
      { x: 8, y: 8 }, { x: 52, y: 8 }, { x: 52, y: 52 }, { x: 8, y: 52 },
    ],
  },
  {
    id: 'route-b-perimeter',
    name: 'Building B perimeter',
    waypoints: [
      { x: 68, y: 8 }, { x: 112, y: 8 }, { x: 112, y: 52 }, { x: 68, y: 52 },
    ],
  },
  {
    id: 'route-main-aisle',
    name: 'Main aisle',
    waypoints: [
      { x: 60, y: 6 }, { x: 60, y: 56 },
    ],
  },
  {
    id: 'route-a-inner',
    name: 'Building A line',
    waypoints: [
      { x: 16, y: 20 }, { x: 44, y: 20 }, { x: 44, y: 32 }, { x: 16, y: 32 }, { x: 16, y: 44 }, { x: 44, y: 44 },
      { x: 48, y: 44 }, { x: 48, y: 14 }, { x: 16, y: 14 },
    ],
  },
  {
    id: 'route-b-inner',
    name: 'Building B line',
    waypoints: [
      { x: 76, y: 20 }, { x: 104, y: 20 }, { x: 104, y: 32 }, { x: 76, y: 32 }, { x: 76, y: 44 }, { x: 104, y: 44 },
      { x: 108, y: 44 }, { x: 108, y: 14 }, { x: 76, y: 14 },
    ],
  },
];

/** The charging area is at the bottom, y = 70, with a dock every 3 meters */
export function dockFor(index: number): Point {
  const perRow = 36;
  const col = index % perRow;
  const row = Math.floor(index / perRow) % 3;
  return { x: 6 + col * 3, y: 66 + row * 4 };
}

export function insideSite(p: Point): boolean {
  return p.x >= 0 && p.x <= SITE.width && p.y >= 0 && p.y <= SITE.height;
}

/** Buildings and areas on the floor plan, for frontend drawing (same coordinate system as the patrol routes) */
export interface Area {
  id: string;
  name: string;
  kind: 'building' | 'aisle' | 'charging';
  x: number;
  y: number;
  width: number;
  height: number;
}

export const AREAS: Area[] = [
  { id: 'bldg-a', name: 'Building A', kind: 'building', x: 4, y: 4, width: 52, height: 52 },
  { id: 'bldg-b', name: 'Building B', kind: 'building', x: 64, y: 4, width: 52, height: 52 },
  { id: 'aisle', name: 'Aisle', kind: 'aisle', x: 56, y: 2, width: 8, height: 58 },
  { id: 'charging', name: 'Charging area', kind: 'charging', x: 3, y: 61, width: 114, height: 16 },
];
