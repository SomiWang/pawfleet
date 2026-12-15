import { randomUUID } from 'node:crypto';
import type {
  AckReason,
  AckStatus,
  Command,
  CommandAck,
  ConfigDesired,
  ConfigReported,
  EventType,
  Point,
  RobotConfig,
  RobotEvent,
  RobotState,
  Severity,
  StartMissionParams,
  Telemetry,
} from '@pawfleet/protocol';
import { insideSite } from '@pawfleet/protocol/site';
import { Lru } from './lru.ts';

/**
 * 一台機器狗的行為模型（純邏輯，不碰網路）。
 * 網路層（agent.ts）把收到的訊息丟進來，再把這裡產生的訊息送出去；
 * 這樣指令去重、到期、狀態轉換都能用單元測試驗證。
 */

export interface RobotOutput {
  event(e: RobotEvent): void;
  ack(a: CommandAck): void;
  reported(r: ConfigReported): void;
}

export interface Mission {
  id: string;
  waypoints: Point[];
  loop: boolean;
}

/** 這個型號的硬體限制；超出的 desired 參數會被拒絕（列在 reported.rejected） */
export const HARDWARE_LIMITS = {
  patrolSpeed: { min: 0.1, max: 2.0 },
  returnBatteryThreshold: { min: 5, max: 80 },
  telemetryIntervalMs: { min: 200, max: 60_000 },
} as const;

export const FACTORY_CONFIG: Required<RobotConfig> = {
  patrolSpeed: 1.2,
  returnBatteryThreshold: 20,
  telemetryIntervalMs: 1000,
};

export interface RobotOptions {
  id: string;
  dock: Point;
  start?: Point;
  battery?: number;
  /** 電量消耗倍率，展示時調高可以更快看到自動返航 */
  drainMultiplier?: number;
  /** 每小時跌倒機率（每台） */
  fallRatePerHour?: number;
  rng?: () => number;
  model?: string;
  firmware?: string;
}

const DRAIN_PER_SEC_MOVING = 0.05; // %/s，滿電約可巡檢 33 分鐘
const DRAIN_PER_SEC_IDLE = 0.005;
const CHARGE_PER_SEC = 0.5;
const ARRIVE_EPS = 0.15; // m
const FALL_RECOVERY_MS = 8_000;

const ALLOWED: Record<Command['type'], ReadonlySet<RobotState> | 'any'> = {
  pause: new Set(['patrolling', 'returning']),
  resume: new Set(['paused']),
  return_to_dock: new Set(['idle', 'patrolling', 'returning', 'charging', 'paused']),
  estop: 'any',
  release_estop: new Set(['estopped']),
  set_speed: new Set(['idle', 'patrolling', 'returning', 'charging', 'paused']),
  start_mission: new Set(['idle', 'paused', 'charging']),
  cancel_mission: new Set(['patrolling', 'paused']),
};

export class RobotModel {
  readonly id: string;
  readonly model: string;
  readonly firmware: string;

  pos: Point;
  heading = 0;
  battery: number;
  speed = 0;
  state: RobotState = 'idle';
  seq = 0;

  mission: Mission | null = null;
  waypointIndex = 0;
  /** 低電量返航時記住任務，充飽後自動繼續 */
  private resumeMissionAfterCharge = false;
  /** paused／fault 之前的狀態，resume 或恢復時回去 */
  private stateBeforeInterrupt: RobotState = 'idle';
  private speedOverride: number | null = null;
  private lowBatteryReported = false;
  private faultUntil = 0;

  config: Required<RobotConfig> = { ...FACTORY_CONFIG };
  configVersion = 0;
  private configRejected: string[] = [];

  /** 最近處理過的指令 → 最後送出的 ack 狀態（去重用） */
  private readonly processed = new Lru<string, { status: AckStatus; reason?: AckReason }>(1000);

  private readonly dock: Point;
  private readonly drainMultiplier: number;
  private readonly fallRatePerSec: number;
  private readonly rng: () => number;

  constructor(opts: RobotOptions, private readonly out: RobotOutput) {
    this.id = opts.id;
    this.dock = { ...opts.dock };
    this.pos = { ...(opts.start ?? opts.dock) };
    this.battery = opts.battery ?? 100;
    this.drainMultiplier = opts.drainMultiplier ?? 1;
    this.fallRatePerSec = (opts.fallRatePerHour ?? 0) / 3600;
    this.rng = opts.rng ?? Math.random;
    this.model = opts.model ?? 'SimDog Q1';
    this.firmware = opts.firmware ?? '0.1.0';
  }

  // ─── 時間推進 ────────────────────────────────────────

  /** 推進 dtMs 毫秒的物理與電量 */
  tick(dtMs: number, now: number): void {
    const dt = dtMs / 1000;

    if (this.state === 'fault') {
      this.speed = 0;
      if (now >= this.faultUntil) {
        this.state = this.stateBeforeInterrupt;
        this.emit('recovered', 'info', now);
      }
      this.drain(dt, false);
      return;
    }

    if (this.state === 'patrolling' || this.state === 'returning') {
      if (this.fallRatePerSec > 0 && this.rng() < this.fallRatePerSec * dt) {
        this.stateBeforeInterrupt = this.state;
        this.state = 'fault';
        this.speed = 0;
        this.faultUntil = now + FALL_RECOVERY_MS;
        this.emit('fall_detected', 'critical', now, { pos: { ...this.pos } });
        return;
      }
      this.move(dt, now);
      this.drain(dt, true);
      this.checkLowBattery(now);
      return;
    }

    this.speed = 0;
    if (this.state === 'charging') {
      this.battery = Math.min(100, this.battery + CHARGE_PER_SEC * dt);
      if (this.battery >= 100) {
        this.emit('charging_completed', 'info', now);
        this.lowBatteryReported = false;
        if (this.resumeMissionAfterCharge && this.mission) {
          this.resumeMissionAfterCharge = false;
          this.state = 'patrolling';
          this.emit('mission_started', 'info', now, { missionId: this.mission.id, resumed: true });
        } else {
          this.state = 'idle';
        }
      }
      return;
    }

    this.drain(dt, false);
  }

  private get currentSpeed(): number {
    return this.speedOverride ?? this.config.patrolSpeed;
  }

  private move(dt: number, now: number): void {
    const target = this.state === 'returning' ? this.dock : this.mission?.waypoints[this.waypointIndex];
    if (!target) {
      this.state = 'idle';
      this.speed = 0;
      return;
    }
    const dx = target.x - this.pos.x;
    const dy = target.y - this.pos.y;
    const dist = Math.hypot(dx, dy);
    const step = this.currentSpeed * dt;
    this.speed = this.currentSpeed;

    if (dist > 1e-6) {
      this.heading = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
    }
    if (dist <= step + ARRIVE_EPS) {
      this.pos = { x: target.x, y: target.y };
      this.arrived(now);
    } else {
      this.pos = { x: this.pos.x + (dx / dist) * step, y: this.pos.y + (dy / dist) * step };
    }
  }

  private arrived(now: number): void {
    if (this.state === 'returning') {
      this.state = 'charging';
      this.speed = 0;
      this.emit('charging_started', 'info', now, { battery: round1(this.battery) });
      return;
    }
    const m = this.mission;
    if (!m) return;
    if (this.waypointIndex < m.waypoints.length - 1) {
      this.waypointIndex++;
    } else if (m.loop) {
      this.waypointIndex = 0;
    } else {
      this.emit('mission_completed', 'info', now, { missionId: m.id });
      this.mission = null;
      this.waypointIndex = 0;
      this.state = 'idle';
      this.speed = 0;
    }
  }

  private drain(dt: number, moving: boolean): void {
    const rate = (moving ? DRAIN_PER_SEC_MOVING : DRAIN_PER_SEC_IDLE) * this.drainMultiplier;
    this.battery = Math.max(0, this.battery - rate * dt);
  }

  private checkLowBattery(now: number): void {
    if (this.state !== 'patrolling') return;
    if (this.battery > this.config.returnBatteryThreshold) return;
    if (!this.lowBatteryReported) {
      this.lowBatteryReported = true;
      this.emit('low_battery', 'warning', now, {
        battery: round1(this.battery),
        threshold: this.config.returnBatteryThreshold,
      });
    }
    this.resumeMissionAfterCharge = this.mission !== null;
    this.state = 'returning';
  }

  // ─── 遙測 ────────────────────────────────────────────

  telemetry(now: number): Telemetry {
    return {
      v: 1,
      robotId: this.id,
      ts: now,
      seq: this.seq++,
      pos: { x: round2(this.pos.x), y: round2(this.pos.y) },
      heading: round1(this.heading) % 360,
      battery: round1(this.battery),
      speed: round2(this.speed),
      state: this.state,
      missionId: this.mission?.id ?? null,
      waypointIndex: this.mission ? this.waypointIndex : null,
    };
  }

  // ─── 指令 ────────────────────────────────────────────

  handleCommand(cmd: Command, now: number): void {
    // 1. 去重：同一個 commandId 不執行第二次，只重發上次的結果
    const prev = this.processed.get(cmd.commandId);
    if (prev) {
      this.ack(cmd.commandId, prev.status, now, prev.reason, true);
      return;
    }

    // 2. 到期：晚到的指令不執行（急停例外，晚到的急停還是要停）
    if (cmd.type !== 'estop' && now > cmd.expiresAt) {
      this.finish(cmd.commandId, 'rejected', now, 'expired');
      return;
    }

    if (!(cmd.type in ALLOWED)) {
      this.finish(cmd.commandId, 'rejected', now, 'unknown_command');
      return;
    }

    this.ack(cmd.commandId, 'received', now);

    // 3. 狀態檢查
    const allowed = ALLOWED[cmd.type];
    if (allowed !== 'any' && !allowed.has(this.state)) {
      this.finish(cmd.commandId, 'rejected', now, this.state === 'estopped' ? 'estopped' : 'invalid_state');
      return;
    }

    // 4. 執行
    const reason = this.execute(cmd, now);
    if (reason) this.finish(cmd.commandId, 'rejected', now, reason);
    else this.finish(cmd.commandId, 'completed', now);
  }

  /** 回傳 undefined 表示成功，否則回傳拒絕原因 */
  private execute(cmd: Command, now: number): AckReason | undefined {
    switch (cmd.type) {
      case 'estop':
        if (this.state !== 'estopped') {
          this.stateBeforeInterrupt = this.state === 'fault' ? this.stateBeforeInterrupt : this.state;
          this.state = 'estopped';
          this.speed = 0;
          this.emit('estop_engaged', 'critical', now, { commandId: cmd.commandId });
        }
        return;
      case 'release_estop':
        this.state = 'idle';
        this.mission = null;
        this.resumeMissionAfterCharge = false;
        this.emit('estop_released', 'info', now, { commandId: cmd.commandId });
        return;
      case 'pause':
        this.stateBeforeInterrupt = this.state;
        this.state = 'paused';
        this.speed = 0;
        return;
      case 'resume':
        this.state = this.stateBeforeInterrupt === 'returning' ? 'returning' : this.mission ? 'patrolling' : 'idle';
        return;
      case 'return_to_dock':
        this.mission = null;
        this.resumeMissionAfterCharge = false;
        if (this.state !== 'charging') this.state = 'returning';
        return;
      case 'set_speed': {
        const s = Number(cmd.params?.['speed']);
        const lim = HARDWARE_LIMITS.patrolSpeed;
        if (!Number.isFinite(s) || s < lim.min || s > lim.max) return 'invalid_params';
        this.speedOverride = s;
        return;
      }
      case 'start_mission': {
        const p = cmd.params as Partial<StartMissionParams> | undefined;
        const wps = p?.waypoints;
        if (
          typeof p?.missionId !== 'string' ||
          !Array.isArray(wps) ||
          wps.length === 0 ||
          !wps.every((w) => typeof w?.x === 'number' && typeof w?.y === 'number' && insideSite(w))
        ) {
          return 'invalid_params';
        }
        if (this.state === 'charging' && this.battery <= this.config.returnBatteryThreshold) {
          return 'invalid_state';
        }
        if (this.mission && this.state === 'paused') {
          this.emit('mission_aborted', 'info', now, { missionId: this.mission.id, reason: 'replaced' });
        }
        this.mission = { id: p.missionId, waypoints: wps.map((w) => ({ x: w.x, y: w.y })), loop: p.loop === true };
        this.waypointIndex = 0;
        this.resumeMissionAfterCharge = false;
        this.speedOverride = null;
        this.state = 'patrolling';
        this.emit('mission_started', 'info', now, { missionId: p.missionId });
        return;
      }
      case 'cancel_mission':
        if (this.mission) this.emit('mission_aborted', 'info', now, { missionId: this.mission.id, reason: 'cancelled' });
        this.mission = null;
        this.speedOverride = null;
        this.state = 'idle';
        this.speed = 0;
        return;
    }
  }

  private finish(commandId: string, status: AckStatus, now: number, reason?: AckReason): void {
    this.processed.set(commandId, reason ? { status, reason } : { status });
    this.ack(commandId, status, now, reason);
  }

  private ack(commandId: string, status: AckStatus, now: number, reason?: AckReason, duplicate?: boolean): void {
    const a: CommandAck = { v: 1, robotId: this.id, commandId, status, ts: now };
    if (reason) a.reason = reason;
    if (duplicate) a.duplicate = true;
    this.out.ack(a);
  }

  // ─── 參數 desired／reported ──────────────────────────

  applyDesired(d: ConfigDesired, now: number): void {
    if (d.version < this.configVersion) return; // 舊版本，忽略
    if (d.version === this.configVersion) {
      // 同一版本重送（例如雲端沒收到 reported）：不重新套用，只再回報一次
      this.publishReported(now);
      return;
    }
    const rejected: string[] = [];
    const next = { ...this.config };
    for (const [key, value] of Object.entries(d.config ?? {})) {
      const lim = HARDWARE_LIMITS[key as keyof typeof HARDWARE_LIMITS];
      if (!lim || typeof value !== 'number' || value < lim.min || value > lim.max) {
        rejected.push(key);
        continue;
      }
      (next as Record<string, number>)[key] = value;
    }
    this.config = next;
    this.configVersion = d.version;
    this.configRejected = rejected;
    this.publishReported(now);
  }

  reportedMessage(now: number): ConfigReported {
    const r: ConfigReported = {
      v: 1,
      robotId: this.id,
      version: this.configVersion,
      ts: now,
      config: { ...this.config },
    };
    if (this.configRejected.length > 0) r.rejected = [...this.configRejected];
    return r;
  }

  publishReported(now: number): void {
    this.out.reported(this.reportedMessage(now));
  }

  // ─── 其他 ────────────────────────────────────────────

  startMission(m: Mission, now: number): void {
    this.mission = m;
    this.waypointIndex = 0;
    this.state = 'patrolling';
    this.emit('mission_started', 'info', now, { missionId: m.id });
  }

  private emit(type: EventType, severity: Severity, now: number, data?: Record<string, unknown>): void {
    const e: RobotEvent = { v: 1, robotId: this.id, eventId: randomUUID(), ts: now, type, severity };
    if (data) e.data = data;
    this.out.event(e);
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
