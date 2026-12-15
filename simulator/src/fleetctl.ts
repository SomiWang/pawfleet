import { randomUUID } from 'node:crypto';
import mqtt from 'mqtt';
import {
  DEFAULT_COMMAND_TTL_MS,
  TERMINAL_ACK,
  parseTopic,
  topics,
  type Command,
  type CommandAck,
  type CommandType,
  type ConfigDesired,
  type ConfigReported,
} from '@pawfleet/protocol';
import { loadRootEnv } from './env.ts';

/**
 * fleetctl: a dev tool from before the backend existed; it talks MQTT directly as the "backend".
 * Its resend logic matches the backend command service, so it can verify the simulator's ack, dedup and expiry behavior on its own.
 *
 *   npm run fleetctl -- watch [robotId]            watch all (or one robot's) messages; telemetry shown as a summary
 *   npm run fleetctl -- cmd dog-001 pause          send a command, wait for acks, resend on timeout
 *   npm run fleetctl -- cmd dog-001 set_speed '{"speed":0.5}'
 *   npm run fleetctl -- config dog-001 '{"patrolSpeed":0.8}'
 */

loadRootEnv();
const env = process.env;

const [, , sub, ...args] = process.argv;

const client = mqtt.connect(env.MQTT_URL ?? 'mqtt://localhost:1883', {
  clientId: `fleetctl-${randomUUID().slice(0, 8)}`,
  username: env.MQTT_BACKEND_USER,
  password: env.MQTT_BACKEND_PASSWORD,
  protocolVersion: 5,
  reconnectPeriod: 1000,
});
client.on('error', (e) => console.error('mqtt error:', e.message));

const t0 = Date.now();
const elapsed = () => `+${String(Date.now() - t0).padStart(5)}ms`;

switch (sub) {
  case 'watch':
    await watch(args[0]);
    break;
  case 'cmd':
    await sendCommand(args[0], args[1] as CommandType, args[2]);
    break;
  case 'config':
    await setConfig(args[0], args[1]);
    break;
  default:
    console.log('Usage: fleetctl watch [robotId] | cmd <robotId> <type> [paramsJson] | config <robotId> <configJson>');
    process.exit(1);
}

async function connected(): Promise<void> {
  if (client.connected) return;
  await new Promise<void>((resolve) => client.once('connect', () => resolve()));
}

async function watch(robotId?: string): Promise<void> {
  await connected();
  const id = robotId ?? '+';
  await client.subscribeAsync(`fleet/${id}/#`, { qos: 1 });
  console.log(`watching fleet/${id}/#  (Ctrl+C to quit)`);
  client.on('message', (topic, payload) => {
    const t = parseTopic(topic);
    if (!t) return;
    const msg = JSON.parse(payload.toString());
    const time = new Date().toISOString().slice(11, 23);
    if (t.kind === 'telemetry') {
      console.log(
        `${time} ${t.robotId} telemetry  ${msg.state.padEnd(10)} (${msg.pos.x.toFixed(1)}, ${msg.pos.y.toFixed(1)}) ` +
          `battery ${msg.battery}% speed ${msg.speed} seq ${msg.seq}`,
      );
    } else {
      console.log(`${time} ${t.robotId} ${t.kind.padEnd(10)} ${JSON.stringify(msg)}`);
    }
  });
  await new Promise(() => {});
}

/** Same logic as the backend command service: send -> wait for ack -> resend on timeout (same commandId) -> timed_out if still no result at expiry */
async function sendCommand(robotId: string | undefined, type: CommandType, paramsJson?: string): Promise<void> {
  if (!robotId || !type) throw new Error('cmd <robotId> <type> [paramsJson]');
  if (!(type in DEFAULT_COMMAND_TTL_MS)) throw new Error(`Unknown command ${type}`);
  await connected();

  const now = Date.now();
  const emergency = type === 'estop';
  const cmd: Command = {
    v: 1,
    commandId: randomUUID(),
    type,
    issuedAt: now,
    expiresAt: now + Number(env.CMD_TTL_MS ?? DEFAULT_COMMAND_TTL_MS[type]),
    priority: emergency ? 'emergency' : 'normal',
    attempt: 0,
  };
  if (paramsJson) cmd.params = JSON.parse(paramsJson);
  const retryMs = Number(env.CMD_RETRY_MS ?? (emergency ? 500 : 2000));

  await client.subscribeAsync(topics.cmdAck(robotId), { qos: 1 });

  const result = await new Promise<CommandAck | 'timed_out'>((resolve) => {
    let timer: NodeJS.Timeout;
    const send = () => {
      if (Date.now() > cmd.expiresAt && !emergency) return done('timed_out');
      cmd.attempt++;
      console.log(`${elapsed()} → send ${type} attempt ${cmd.attempt} (${cmd.commandId})`);
      client.publish(topics.cmd(robotId), JSON.stringify(cmd), { qos: 1 });
      timer = setTimeout(send, retryMs);
    };
    const done = (r: CommandAck | 'timed_out') => {
      clearTimeout(timer);
      client.removeListener('message', onMessage);
      resolve(r);
    };
    const onMessage = (_topic: string, payload: Buffer) => {
      const ack = JSON.parse(payload.toString()) as CommandAck;
      if (ack.commandId !== cmd.commandId) return;
      console.log(
        `${elapsed()} ← ack ${ack.status}${ack.reason ? ` (${ack.reason})` : ''}${ack.duplicate ? ' [duplicate]' : ''}`,
      );
      if (ack.status === 'received') {
        // Delivered: no more resends, just wait for the result
        clearTimeout(timer);
        timer = setTimeout(() => done('timed_out'), Math.max(0, cmd.expiresAt - Date.now()));
      }
      if (TERMINAL_ACK.has(ack.status)) done(ack);
    };
    client.on('message', onMessage);
    send();
  });

  console.log(
    result === 'timed_out'
      ? `Result: timed_out (${cmd.attempt} attempts)`
      : `Result: ${result.status}${result.reason ? ` / ${result.reason}` : ''} (${cmd.attempt} attempts)`,
  );
  await client.endAsync();
  process.exit(result === 'timed_out' || result.status !== 'completed' ? 2 : 0);
}

/** desired version = current retained desired version + 1, then wait for the robot to report the same version */
async function setConfig(robotId: string | undefined, configJson?: string): Promise<void> {
  if (!robotId || !configJson) throw new Error('config <robotId> <configJson>');
  await connected();

  const current = await new Promise<ConfigDesired | null>((resolve) => {
    const t = setTimeout(() => resolve(null), 1000);
    client.on('message', (topic, payload) => {
      if (topic !== topics.configDesired(robotId) || payload.length === 0) return;
      clearTimeout(t);
      resolve(JSON.parse(payload.toString()));
    });
    void client.subscribeAsync(topics.configDesired(robotId), { qos: 1 });
  });
  client.removeAllListeners('message');

  const desired: ConfigDesired = {
    v: 1,
    version: (current?.version ?? 0) + 1,
    ts: Date.now(),
    config: { ...(current?.config ?? {}), ...JSON.parse(configJson) },
  };

  await client.subscribeAsync(topics.configReported(robotId), { qos: 1 });
  const reported = new Promise<ConfigReported | null>((resolve) => {
    const t = setTimeout(() => resolve(null), 10_000);
    client.on('message', (topic, payload) => {
      if (topic !== topics.configReported(robotId)) return;
      const r = JSON.parse(payload.toString()) as ConfigReported;
      if (r.version === desired.version) {
        clearTimeout(t);
        resolve(r);
      }
    });
  });

  console.log(`${elapsed()} → desired v${desired.version} ${JSON.stringify(desired.config)}`);
  await client.publishAsync(topics.configDesired(robotId), JSON.stringify(desired), { qos: 1, retain: true });
  const r = await reported;
  if (!r) console.log('No reported config with the same version within 10 s (robot offline? It will get the retained desired when it comes online)');
  else
    console.log(
      `${elapsed()} ← reported v${r.version} ${JSON.stringify(r.config)}${r.rejected ? ` rejected=${r.rejected.join(',')}` : ''}`,
    );
  await client.endAsync();
  process.exit(r ? 0 : 2);
}
