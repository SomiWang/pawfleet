import type { Point } from './index.ts';

/**
 * 預設廠區：120 m × 80 m 的工廠平面圖，原點左上，x 向右、y 向下。
 * 兩棟廠房（A、B）中間是主走道，下方是充電區。
 * 巡檢路線都走在走道上，前端畫平面圖時用同一份資料。
 */
export const SITE = { name: '竹北示範廠區', width: 120, height: 80 } as const;

export interface Route {
  id: string;
  name: string;
  waypoints: Point[];
}

export const ROUTES: Route[] = [
  {
    id: 'route-a-perimeter',
    name: 'A 棟外圍',
    waypoints: [
      { x: 8, y: 8 }, { x: 52, y: 8 }, { x: 52, y: 52 }, { x: 8, y: 52 },
    ],
  },
  {
    id: 'route-b-perimeter',
    name: 'B 棟外圍',
    waypoints: [
      { x: 68, y: 8 }, { x: 112, y: 8 }, { x: 112, y: 52 }, { x: 68, y: 52 },
    ],
  },
  {
    id: 'route-main-aisle',
    name: '主走道',
    waypoints: [
      { x: 60, y: 6 }, { x: 60, y: 56 },
    ],
  },
  {
    id: 'route-a-inner',
    name: 'A 棟產線',
    waypoints: [
      { x: 16, y: 20 }, { x: 44, y: 20 }, { x: 44, y: 32 }, { x: 16, y: 32 }, { x: 16, y: 44 }, { x: 44, y: 44 },
      { x: 48, y: 44 }, { x: 48, y: 14 }, { x: 16, y: 14 },
    ],
  },
  {
    id: 'route-b-inner',
    name: 'B 棟產線',
    waypoints: [
      { x: 76, y: 20 }, { x: 104, y: 20 }, { x: 104, y: 32 }, { x: 76, y: 32 }, { x: 76, y: 44 }, { x: 104, y: 44 },
      { x: 108, y: 44 }, { x: 108, y: 14 }, { x: 76, y: 14 },
    ],
  },
];

/** 充電區在下方 y = 70，每 3 公尺一個充電座 */
export function dockFor(index: number): Point {
  const perRow = 36;
  const col = index % perRow;
  const row = Math.floor(index / perRow) % 3;
  return { x: 6 + col * 3, y: 66 + row * 4 };
}

export function insideSite(p: Point): boolean {
  return p.x >= 0 && p.x <= SITE.width && p.y >= 0 && p.y <= SITE.height;
}

/** 平面圖上的建築與區域，前端畫圖用（與巡檢路線同一個座標系） */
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
  { id: 'bldg-a', name: 'A 棟', kind: 'building', x: 4, y: 4, width: 52, height: 52 },
  { id: 'bldg-b', name: 'B 棟', kind: 'building', x: 64, y: 4, width: 52, height: 52 },
  { id: 'aisle', name: '主走道', kind: 'aisle', x: 56, y: 2, width: 8, height: 58 },
  { id: 'charging', name: '充電區', kind: 'charging', x: 3, y: 61, width: 114, height: 16 },
];
