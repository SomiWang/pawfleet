import mqtt, { type MqttClient } from 'mqtt';
import {
  topics,
  type Command,
  type ConfigDesired,
  type StatusMessage,
} from '@pawfleet/protocol';
import { RobotModel, type RobotOptions } from './robot.ts';
import type { Faults } from './faults.ts';

export interface AgentOptions {
  mqttUrl: string;
  username?: string;
  password?: string;
  /** TLS client certificate (AWS IoT Core: one certificate per robot); replaces username/password */
  tls?: { ca?: Buffer; cert: Buffer; key: Buffer };
  keepaliveSec: number;
  faults: Faults;
  stats: Stats;
  log: (msg: string) => void;
}

export interface Stats {
  published: number;
  received: number;
  dropped: number;
  reconnects: number;
  forcedDisconnects: number;
}

export function newStats(): Stats {
  return { published: 0, received: 0, dropped: 0, reconnects: 0, forcedDisconnects: 0 };
}

const RECONNECT_BASE_MS = 1000;
const RECONNECT_CAP_MS = 30_000;

/**
 * The network layer of one robot dog: one MQTT connection + fault injection + its own backoff reconnect.
 * All behavior lives in RobotModel; this class only sends and receives.
 */
export class RobotAgent {
  readonly robot: RobotModel;
  private client: MqttClient | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private lastTelemetryAt = 0;

  constructor(robotOpts: RobotOptions, private readonly opts: AgentOptions) {
    this.robot = new RobotModel(robotOpts, {
      event: (e) => this.publish(topics.event(this.id), e, 1, false),
      ack: (a) => this.publish(topics.cmdAck(this.id), a, 1, false),
      reported: (r) => this.publish(topics.configReported(this.id), r, 1, true),
    });
  }

  get id(): string {
    return this.robot.id;
  }

  get connected(): boolean {
    return this.client?.connected ?? false;
  }

  /** Whether start() was called (robots added in a batch connect one after another) */
  started = false;

  start(): void {
    this.started = true;
    const lwt: StatusMessage = { v: 1, robotId: this.id, online: false, reason: 'lwt', ts: Date.now() };
    this.client = mqtt.connect(this.opts.mqttUrl, {
      clientId: this.id,
      ...(this.opts.tls ?? { username: this.opts.username, password: this.opts.password }),
      protocolVersion: 5,
      keepalive: this.opts.keepaliveSec,
      // Persistent session: the broker keeps QoS 1 commands while offline and delivers them on reconnect (the robot then checks expiresAt)
      clean: false,
      properties: { sessionExpiryInterval: 3600 },
      // Reconnect is handled here to get exponential backoff + jitter
      reconnectPeriod: 0,
      connectTimeout: 10_000,
      // Do not queue telemetry while disconnected, so a reconnect does not flood old positions
      queueQoSZero: false,
      will: {
        topic: topics.status(this.id),
        payload: Buffer.from(JSON.stringify(lwt)),
        qos: 1,
        retain: true,
      },
    });

    this.client.on('connect', () => {
      if (this.reconnectAttempt > 0) this.opts.stats.reconnects++;
      this.reconnectAttempt = 0;
      const online: StatusMessage = {
        v: 1,
        robotId: this.id,
        online: true,
        reason: 'connected',
        ts: Date.now(),
        model: this.robot.model,
        firmware: this.robot.firmware,
        dock: { ...this.robot.dock },
      };
      this.publish(topics.status(this.id), online, 1, true, { bypassFaults: true });
      this.robot.publishReported(Date.now());
      // Send a full state right after reconnecting so the map updates immediately instead of at the next interval
      this.sendTelemetry(Date.now());
      this.client!.subscribe(
        {
          [topics.cmd(this.id)]: { qos: 1 },
          [topics.configDesired(this.id)]: { qos: 1 },
        },
        (err) => {
          if (err) this.opts.log(`[${this.id}] subscribe failed: ${err.message}`);
        },
      );
    });

    this.client.on('message', (topic, payload) => {
      this.opts.stats.received++;
      if (this.opts.faults.shouldDrop()) {
        this.opts.stats.dropped++;
        return;
      }
      this.opts.faults.delay(() => this.onMessage(topic, payload));
    });

    this.client.on('close', () => this.scheduleReconnect());
    this.client.on('error', (err) => {
      // Errors such as auth failures are followed by close, which the reconnect logic handles
      if (this.reconnectAttempt === 0) this.opts.log(`[${this.id}] mqtt error: ${err.message}`);
    });
  }

  private onMessage(topic: string, payload: Buffer): void {
    let msg: unknown;
    try {
      msg = JSON.parse(payload.toString('utf8'));
    } catch {
      this.opts.log(`[${this.id}] invalid JSON on ${topic}`);
      return;
    }
    const now = Date.now();
    if (topic === topics.cmd(this.id)) {
      this.robot.handleCommand(msg as Command, now);
    } else if (topic === topics.configDesired(this.id)) {
      this.robot.applyDesired(msg as ConfigDesired, now);
    }
  }

  /** Called by the global tick: advance the model and send telemetry when due */
  tick(dtMs: number, now: number): void {
    this.robot.tick(dtMs, now);
    // Report on schedule, and also right at each corner of the path (report-on-change), so the track
    // follows the path even when the robot covers many meters between periodic reports.
    if (this.robot.takeCorner() || now - this.lastTelemetryAt >= this.robot.config.telemetryIntervalMs) {
      this.sendTelemetry(now);
    }
  }

  private sendTelemetry(now: number): void {
    this.lastTelemetryAt = now;
    if (!this.connected) return; // offline robots keep moving but do not report (seq does not advance either)
    this.publish(topics.telemetry(this.id), this.robot.telemetry(now), 0, false);
  }

  private publish(
    topic: string,
    payload: unknown,
    qos: 0 | 1,
    retain: boolean,
    opt: { bypassFaults?: boolean } = {},
  ): void {
    const c = this.client;
    if (!c) return;
    if (!opt.bypassFaults && this.opts.faults.shouldDrop()) {
      this.opts.stats.dropped++;
      return;
    }
    const send = () => {
      // QoS 1 is queued by mqtt.js while offline and sent on reconnect; QoS 0 is dropped (queueQoSZero=false)
      c.publish(topic, JSON.stringify(payload), { qos, retain });
      this.opts.stats.published++;
    };
    if (opt.bypassFaults) send();
    else this.opts.faults.delay(send);
  }

  /** Simulate a sudden network loss (no DISCONNECT sent), so the broker publishes the Last Will */
  forceDisconnect(): void {
    if (!this.client?.connected) return;
    this.opts.stats.forcedDisconnects++;
    this.client.stream.destroy();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    // Full jitter: delay = random(0, min(cap, base * 2^n))
    const ceiling = Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * 2 ** this.reconnectAttempt);
    const delay = Math.random() * ceiling;
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) this.client?.reconnect();
    }, delay);
  }

  /**
   * Take the robot out of the fleet: graceful offline, then clear its retained status and reported config
   * so the cloud drops it from the live view (an empty retained message deletes the retained one).
   */
  async decommission(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const c = this.client;
    if (!c) return;
    if (c.connected) {
      const bye: StatusMessage = { v: 1, robotId: this.id, online: false, reason: 'graceful', ts: Date.now() };
      await c.publishAsync(topics.status(this.id), JSON.stringify(bye), { qos: 1, retain: true }).catch(() => {});
      await c.publishAsync(topics.configReported(this.id), '', { qos: 1, retain: true }).catch(() => {});
      await c.publishAsync(topics.status(this.id), '', { qos: 1, retain: true }).catch(() => {});
    }
    await c.endAsync().catch(() => {});
  }

  /** Clean shutdown: publish a graceful offline status first, then disconnect (no Last Will) */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const c = this.client;
    if (!c) return;
    if (c.connected) {
      const bye: StatusMessage = { v: 1, robotId: this.id, online: false, reason: 'graceful', ts: Date.now() };
      await c.publishAsync(topics.status(this.id), JSON.stringify(bye), { qos: 1, retain: true }).catch(() => {});
    }
    await c.endAsync().catch(() => {});
  }
}
