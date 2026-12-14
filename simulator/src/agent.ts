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
 * 一台機器狗的網路層：一條 MQTT 連線 + 故障注入 + 自己實作的退避重連。
 * 行為邏輯都在 RobotModel，這裡只負責收發。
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

  start(): void {
    const lwt: StatusMessage = { v: 1, robotId: this.id, online: false, reason: 'lwt', ts: Date.now() };
    this.client = mqtt.connect(this.opts.mqttUrl, {
      clientId: this.id,
      username: this.opts.username,
      password: this.opts.password,
      protocolVersion: 5,
      keepalive: this.opts.keepaliveSec,
      // 持久 session：離線期間的 QoS1 指令由 broker 保留，重連後送達（機器人再用 expiresAt 判斷要不要執行）
      clean: false,
      properties: { sessionExpiryInterval: 3600 },
      // 自己控制重連，才能做指數退避 + 抖動
      reconnectPeriod: 0,
      connectTimeout: 10_000,
      // 斷線期間不累積遙測，重連後不要一次灌一堆舊位置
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
      };
      this.publish(topics.status(this.id), online, 1, true, { bypassFaults: true });
      this.robot.publishReported(Date.now());
      // 重連後馬上送一筆完整狀態，讓地圖立刻更新，不用等下一個週期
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
      // 認證失敗等錯誤也會接著觸發 close，交給重連處理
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

  /** 全域 tick 呼叫：推進模型，到時間就送遙測 */
  tick(dtMs: number, now: number): void {
    this.robot.tick(dtMs, now);
    if (now - this.lastTelemetryAt >= this.robot.config.telemetryIntervalMs) {
      this.sendTelemetry(now);
    }
  }

  private sendTelemetry(now: number): void {
    this.lastTelemetryAt = now;
    if (!this.connected) return; // 離線時機器人仍在動，只是不回報（seq 照樣不前進）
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
      // QoS 1 在離線時由 mqtt.js 暫存，重連後送出；QoS 0 直接丟掉（queueQoSZero=false）
      c.publish(topic, JSON.stringify(payload), { qos, retain });
      this.opts.stats.published++;
    };
    if (opt.bypassFaults) send();
    else this.opts.faults.delay(send);
  }

  /** 模擬網路突然中斷（不送 DISCONNECT），broker 會發出 Last Will */
  forceDisconnect(): void {
    if (!this.client?.connected) return;
    this.opts.stats.forcedDisconnects++;
    this.client.stream.destroy();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    // Full jitter：delay = random(0, min(cap, base * 2^n))
    const ceiling = Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * 2 ** this.reconnectAttempt);
    const delay = Math.random() * ceiling;
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) this.client?.reconnect();
    }, delay);
  }

  /** 正常關機：先發 graceful 離線狀態，再斷線（不觸發 Last Will） */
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
