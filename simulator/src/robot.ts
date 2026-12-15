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
import { DEFAULT_FLOOR, DOCK_FLOOR, ELEVATOR_RIDE_SEC, isFloor } from '@pawfleet/protocol/site';
import { isWalkable, planTrip, type NavStep, type Place } from '@pawfleet/protocol/nav';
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
  /** Floor the waypoints are on */
  floor: number;
}

/**
 * Random trouble for demos ("chaos"), shared by all robots and changed live through the control API.
 * Rates are per robot per hour of simulated time.
 */
export interface Chaos {
  fallRatePerHour: number;
  /** Something in the way: the robot stops for a few seconds, then carries on */
  obstacleRatePerHour: number;
  /** A sensor (lidar, camera, IMU) degrades: the robot slows to half speed until it recovers */
  sensorFaultRatePerHour: number;
  /** Speed varies by up to this fraction on every leg (0.1 = ±10%) */
  speedJitter: number;
}

export const CALM: Chaos = { fallRatePerHour: 0, obstacleRatePerHour: 0, sensorFaultRatePerHour: 0, speedJitter: 0 };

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
  /** Floor the robot starts on (default 1F) */
  floor?: number;
  battery?: number;
  /** Battery time scale: multiplies drain and charge rates; raise it in demos to see auto-return and recharge sooner */
  batteryTimeScale?: number;
  /** Chance of falling per hour (per robot); ignored when chaos is given */
  fallRatePerHour?: number;
  /** Shared random-trouble settings; the object is read on every tick, so live changes apply at once */
  chaos?: Chaos;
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
const SENSORS = ['lidar', 'depth camera', 'IMU'] as const;

const ALLOWED = COMMAND_ALLOWED_STATES;

export class RobotModel {
  readonly id: string;
  readonly model: string;
  readonly firmware: string;

  pos: Point;
  floor: number;
  heading = 0;
  battery: number;
  speed = 0;
  /**
   * Set when the robot reaches a corner of its planned path (a waypoint or a turn around a wall).
   * The agent then reports at once, so the cloud's track passes through every corner instead of
   * cutting across it between two periodic reports. Cleared by takeCorner().
   */
  private atCorner = false;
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

  /** Simulated time (ms), advanced by tick(); runs faster than real time when the simulator speeds up */
  private simClock = 0;
  /** Planned trip to the current target, and which target it was planned for */
  private plan: NavStep[] = [];
  private planFor = '';
  private rideUntil = 0;
  private obstacleUntil = 0;
  private sensorUntil = 0;
  private sensorName = '';
  private legSpeedFactor = 1;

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
  private readonly chaos: Chaos;
  private readonly rng: () => number;

  constructor(opts: RobotOptions, private readonly out: RobotOutput) {
    this.id = opts.id;
    this.dock = { ...opts.dock };
    this.pos = { ...(opts.start ?? opts.dock) };
    this.floor = opts.start ? (opts.floor ?? DEFAULT_FLOOR) : DOCK_FLOOR;
    this.battery = opts.battery ?? 100;
    this.batteryTimeScale = opts.batteryTimeScale ?? 1;
    this.chaos = opts.chaos ?? { ...CALM, fallRatePerHour: opts.fallRatePerHour ?? 0 };
    this.rng = opts.rng ?? Math.random;
    this.model = opts.model ?? 'SimDog Q1';
    this.firmware = opts.firmware ?? '0.1.0';
    if (opts.telemetryIntervalMs !== undefined) this.config.telemetryIntervalMs = opts.telemetryIntervalMs;
  }

  // ─── Time ───────────────────────────────────────────

  /** Advance physics and battery by dtMs milliseconds */
  tick(dtMs: number, now: number): void {
    const dt = dtMs / 1000;
    this.simClock += dtMs;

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
      const chaos = this.chaos;
      if (chaos.fallRatePerHour > 0 && this.rng() < (chaos.fallRatePerHour / 3600) * dt) {
        this.stateBeforeInterrupt = this.state;
        this.state = 'fault';
        this.speed = 0;
        this.faultUntil = now + FALL_RECOVERY_MS;
        this.emit('fall_detected', 'critical', now, { pos: { ...this.pos } });
        return;
      }
      this.updateTrouble(dt, now);
      if (this.simClock < this.obstacleUntil) {
        this.speed = 0;
        this.drain(dt, false);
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

  /** Random obstacles and sensor faults (chaos settings); both clear on their own */
  private updateTrouble(dt: number, now: number): void {
    const chaos = this.chaos;
    if (this.obstacleUntil > 0 && this.simClock >= this.obstacleUntil) {
      this.obstacleUntil = 0;
      this.emit('obstacle_cleared', 'info', now, { pos: this.place() });
    } else if (this.obstacleUntil === 0 && chaos.obstacleRatePerHour > 0 && this.rng() < (chaos.obstacleRatePerHour / 3600) * dt) {
      const sec = 3 + this.rng() * 7;
      this.obstacleUntil = this.simClock + sec * 1000;
      this.emit('obstacle_detected', 'warning', now, { pos: this.place(), waitSec: Math.round(sec) });
    }
    if (this.sensorUntil > 0 && this.simClock >= this.sensorUntil) {
      this.sensorUntil = 0;
      this.emit('sensor_recovered', 'info', now, { sensor: this.sensorName });
    } else if (this.sensorUntil === 0 && chaos.sensorFaultRatePerHour > 0 && this.rng() < (chaos.sensorFaultRatePerHour / 3600) * dt) {
      this.sensorName = SENSORS[Math.floor(this.rng() * SENSORS.length)]!;
      this.sensorUntil = this.simClock + (20 + this.rng() * 40) * 1000;
      this.emit('sensor_fault', 'warning', now, { sensor: this.sensorName, effect: 'half speed' });
    }
  }

  private place(): Place & { pos: Point } {
    return { floor: this.floor, pos: { x: round2(this.pos.x), y: round2(this.pos.y) } };
  }

  /** Where the robot is heading: its dock when returning, otherwise the current mission waypoint */
  private target(): Place | null {
    if (this.state === 'returning') return { floor: DOCK_FLOOR, pos: this.dock };
    const m = this.mission;
    const wp = m?.waypoints[this.waypointIndex];
    return m && wp ? { floor: m.floor, pos: wp } : null;
  }

  private move(dt: number, now: number): void {
    const target = this.target();
    if (!target) {
      this.state = 'idle';
      this.speed = 0;
      return;
    }
    const key = `${this.state === 'returning' ? 'dock' : this.mission!.id + ':' + this.waypointIndex}`;
    if (key !== this.planFor) {
      this.planFor = key;
      // Plan around walls and racks (A*), through an elevator when the target is on another floor.
      // If there is no way there, walk straight as a last resort rather than freeze.
      this.plan = planTrip({ floor: this.floor, pos: this.pos }, target) ?? [{ kind: 'walk', floor: target.floor, to: target.pos }];
      this.rideUntil = 0;
      this.newLeg();
    }

    const step = this.plan[0];
    if (!step) {
      this.planFor = '';
      this.arrived(now);
      return;
    }
    if (step.kind === 'ride') {
      this.speed = 0;
      if (this.rideUntil === 0) this.rideUntil = this.simClock + ELEVATOR_RIDE_SEC * 1000;
      if (this.simClock >= this.rideUntil) {
        this.rideUntil = 0;
        this.floor = step.to;
        this.plan.shift();
      }
      return;
    }

    const goal = step.to;
    const dx = goal.x - this.pos.x;
    const dy = goal.y - this.pos.y;
    const dist = Math.hypot(dx, dy);
    const v = this.currentSpeed * this.legSpeedFactor * (this.sensorUntil > 0 ? 0.5 : 1);
    const stepLen = v * dt;
    this.speed = v;

    if (dist > 1e-6) {
      this.heading = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
    }
    if (dist <= stepLen + ARRIVE_EPS) {
      this.pos = { x: goal.x, y: goal.y };
      this.atCorner = true;
      this.plan.shift();
      this.newLeg();
      if (this.plan.length === 0) {
        this.planFor = '';
        this.arrived(now);
      }
    } else {
      this.pos = { x: this.pos.x + (dx / dist) * stepLen, y: this.pos.y + (dy / dist) * stepLen };
    }
  }

  /** True once per corner reached since the last call */
  takeCorner(): boolean {
    const c = this.atCorner;
    this.atCorner = false;
    return c;
  }

  private newLeg(): void {
    const j = this.chaos.speedJitter;
    this.legSpeedFactor = j > 0 ? 1 + j * (this.rng() * 2 - 1) : 1;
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
      floor: this.floor,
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
        const floor = p?.floor ?? DEFAULT_FLOOR;
        if (
          typeof p?.missionId !== 'string' ||
          !isFloor(floor) ||
          !Array.isArray(wps) ||
          wps.length === 0 ||
          !wps.every((w) => typeof w?.x === 'number' && typeof w?.y === 'number' && isWalkable(floor, w))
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
        this.mission = { id: p.missionId, waypoints: wps.map((w) => ({ x: w.x, y: w.y })), loop: p.loop === true, floor };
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
