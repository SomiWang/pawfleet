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
import { COMMAND_ALLOWED_STATES } from '@pawfleet/protocol';
import { insideSite } from '@pawfleet/protocol/site';
import { Lru } from './lru.ts';

/**
 * Behavior model of one robot dog (pure logic, no networking).
 * The network layer (agent.ts) feeds received messages in and sends out the messages produced here,
 * so command dedup, expiry and state transitions can all be unit tested.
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

/** Hardware limits of this model; desired config beyond them is rejected (listed in reported.rejected) */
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
  /** Battery time scale: multiplies drain and charge rates; raise it in demos to see auto-return and recharge sooner */
  batteryTimeScale?: number;
  /** Chance of falling per hour (per robot) */
  fallRatePerHour?: number;
  rng?: () => number;
  model?: string;
  firmware?: string;
  /** Factory default telemetry interval (ms); the cloud can still change it through config/desired */
  telemetryIntervalMs?: number;
}

const DRAIN_PER_SEC_MOVING = 0.05; // %/s, about 33 minutes of patrol on a full charge
const DRAIN_PER_SEC_IDLE = 0.005;
const CHARGE_PER_SEC = 0.5;
const ARRIVE_EPS = 0.15; // m
const FALL_RECOVERY_MS = 8_000;

const ALLOWED = COMMAND_ALLOWED_STATES;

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
  /** Mission remembered when returning on low battery; resumed automatically once charged */
  private resumeMissionAfterCharge = false;
  /** State before paused / fault, restored on resume or recovery */
  private stateBeforeInterrupt: RobotState = 'idle';
  private speedOverride: number | null = null;
  private lowBatteryReported = false;
  private faultUntil = 0;

  config: Required<RobotConfig> = { ...FACTORY_CONFIG };
  configVersion = 0;
  private configRejected: string[] = [];

  /** Command stats: executed counts real executions (completed), duplicates counts resends blocked by dedup */
  readonly commandCounters = { executed: 0, duplicates: 0, expired: 0, rejected: 0 };

  /** Recently handled commands -> last ack status sent (for dedup) */
  private readonly processed = new Lru<string, { status: AckStatus; reason?: AckReason }>(1000);

  readonly dock: Point;
  /** Battery time scale (drain and charge); the control API changes it live during a demo */
  batteryTimeScale: number;
  private readonly fallRatePerSec: number;
  private readonly rng: () => number;

  constructor(opts: RobotOptions, private readonly out: RobotOutput) {
    this.id = opts.id;
    this.dock = { ...opts.dock };
    this.pos = { ...(opts.start ?? opts.dock) };
    this.battery = opts.battery ?? 100;
    this.batteryTimeScale = opts.batteryTimeScale ?? 1;
    this.fallRatePerSec = (opts.fallRatePerHour ?? 0) / 3600;
    this.rng = opts.rng ?? Math.random;
    this.model = opts.model ?? 'SimDog Q1';
    this.firmware = opts.firmware ?? '0.1.0';
    if (opts.telemetryIntervalMs !== undefined) this.config.telemetryIntervalMs = opts.telemetryIntervalMs;
  }

  // ─── Time ───────────────────────────────────────────

  /** Advance physics and battery by dtMs milliseconds */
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
      this.battery = Math.min(100, this.battery + CHARGE_PER_SEC * this.batteryTimeScale * dt);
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
    const rate = (moving ? DRAIN_PER_SEC_MOVING : DRAIN_PER_SEC_IDLE) * this.batteryTimeScale;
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

  // ─── Telemetry ──────────────────────────────────────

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

  // ─── Commands ───────────────────────────────────────

  handleCommand(cmd: Command, now: number): void {
    // 1. Dedup: never run the same commandId twice, just resend the last result
    const prev = this.processed.get(cmd.commandId);
    if (prev) {
      this.commandCounters.duplicates++;
      this.ack(cmd.commandId, prev.status, now, prev.reason, true);
      return;
    }

    // 2. Expiry: late commands are not run (except e-stop: a late e-stop must still stop)
    if (cmd.type !== 'estop' && now > cmd.expiresAt) {
      this.finish(cmd.commandId, 'rejected', now, 'expired');
      return;
    }

    if (!(cmd.type in ALLOWED)) {
      this.finish(cmd.commandId, 'rejected', now, 'unknown_command');
      return;
    }

    this.ack(cmd.commandId, 'received', now);

    // 3. State check
    const allowed = ALLOWED[cmd.type];
    if (allowed !== 'any' && !allowed.has(this.state)) {
      this.finish(cmd.commandId, 'rejected', now, this.state === 'estopped' ? 'estopped' : 'invalid_state');
      return;
    }

    // 4. Execute
    const reason = this.execute(cmd, now);
    if (reason) this.finish(cmd.commandId, 'rejected', now, reason);
    else this.finish(cmd.commandId, 'completed', now);
  }

  /** Returns undefined on success, otherwise the rejection reason */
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
      case 'release_estop': {
        // Releasing never makes the robot move on its own: a robot that was on a job comes back paused,
        // keeping its mission and waypoint, and an operator presses Resume (or Return to dock / Cancel mission).
        const before = this.stateBeforeInterrupt;
        if (before === 'returning' || ((before === 'patrolling' || before === 'paused') && this.mission)) {
          this.state = 'paused';
          this.stateBeforeInterrupt = before === 'returning' ? 'returning' : 'patrolling';
        } else if (before === 'charging') {
          this.state = 'charging';
        } else {
          this.state = 'idle';
          this.mission = null;
          this.resumeMissionAfterCharge = false;
        }
        this.emit('estop_released', 'info', now, {
          commandId: cmd.commandId,
          state: this.state,
          ...(this.state === 'paused' && this.mission ? { missionId: this.mission.id, waypointIndex: this.waypointIndex } : {}),
        });
        return;
      }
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
        // A new mission replaces the current one (patrolling or paused); say so in the event log
        if (this.mission && this.mission.id !== p.missionId && (this.state === 'paused' || this.state === 'patrolling')) {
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
    if (status === 'completed') this.commandCounters.executed++;
    else if (reason === 'expired') this.commandCounters.expired++;
    else this.commandCounters.rejected++;
    this.processed.set(commandId, reason ? { status, reason } : { status });
    this.ack(commandId, status, now, reason);
  }

  private ack(commandId: string, status: AckStatus, now: number, reason?: AckReason, duplicate?: boolean): void {
    const a: CommandAck = { v: 1, robotId: this.id, commandId, status, ts: now };
    if (reason) a.reason = reason;
    if (duplicate) a.duplicate = true;
    this.out.ack(a);
  }

  // ─── Config desired / reported ──────────────────────

  applyDesired(d: ConfigDesired, now: number): void {
    if (d.version < this.configVersion) return; // older version, ignore
    if (d.version === this.configVersion) {
      // Same version resent (e.g. the cloud missed the reported): do not reapply, just report again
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

  // ─── Other ──────────────────────────────────────────

  /** Start a mission locally (auto patrol at boot); startIndex is the waypoint to head for first */
  startMission(m: Mission, now: number, startIndex = 0): void {
    this.mission = m;
    this.waypointIndex = Math.min(Math.max(0, startIndex), m.waypoints.length - 1);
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
