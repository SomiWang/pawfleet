import { RobotAgent, newStats } from './agent.ts';
import type { Chaos } from './robot.ts';
import { startControlServer } from './control.ts';
import { Faults } from './faults.ts';
import { ROUTES, dockFor } from '@pawfleet/protocol/site';
import type { Point } from '@pawfleet/protocol';
import { loadRootEnv } from './env.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

loadRootEnv();

/**
 * Starts N simulated robot dogs. All settings come from environment variables (see README).
 * All robots share one tick loop instead of one timer each, which saves CPU at 1000 robots.
 */

const env = process.env;
const num = (name: string, def: number) => {
  const v = env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got "${v}"`);
  return n;
};

const ROBOT_COUNT = num('ROBOT_COUNT', 10);
const ID_PREFIX = env.ROBOT_ID_PREFIX ?? 'dog';
const ID_OFFSET = num('ROBOT_ID_OFFSET', 1);
const MQTT_URL = env.MQTT_URL ?? 'mqtt://localhost:1883';
const TICK_MS = num('TICK_MS', 100);
const AUTO_PATROL = (env.AUTO_PATROL ?? 'true') !== 'false';
const STARTUP_SPREAD_MS = num('STARTUP_SPREAD_MS', Math.min(ROBOT_COUNT * 20, 10_000));
const CONTROL_PORT = num('CONTROL_PORT', 8090);
const CONTROL_HOST = env.CONTROL_HOST ?? '127.0.0.1';
const TELEMETRY_INTERVAL_MS = env.TELEMETRY_INTERVAL_MS ? num('TELEMETRY_INTERVAL_MS', 1000) : undefined;
/** AWS IoT Core: a folder with {robotId}.cert.pem and {robotId}.private.key per robot, plus the CA in MQTT_CA_FILE */
const CERT_DIR = env.MQTT_CERT_DIR;
const CA = env.MQTT_CA_FILE ? readFileSync(env.MQTT_CA_FILE) : undefined;

function tlsFor(id: string) {
  if (!CERT_DIR) return undefined;
  const cert = join(CERT_DIR, `${id}.cert.pem`);
  const key = join(CERT_DIR, `${id}.private.key`);
  if (!existsSync(cert) || !existsSync(key)) throw new Error(`missing certificate for ${id} in ${CERT_DIR}`);
  return { ca: CA, cert: readFileSync(cert), key: readFileSync(key) };
}

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

const faults = new Faults({
  dropRate: num('DROP_RATE', 0),
  latencyMs: num('LATENCY_MS', 0),
  disconnectRatePerMin: num('DISCONNECT_RATE', 0),
});
const stats = newStats();
let batteryTimeScale = num('BATTERY_TIME_SCALE', 1);
/** Simulated time runs this many times faster than real time (movement, battery, elevators, random events) */
let simSpeed = num('SIM_SPEED', 1);

export type ChaosLevel = 'off' | 'low' | 'high';
const CHAOS_PRESETS: Record<ChaosLevel, Chaos & { disconnectRatePerMin: number }> = {
  off: { fallRatePerHour: num('FALL_RATE_PER_HOUR', 0.5), obstacleRatePerHour: 0, sensorFaultRatePerHour: 0, speedJitter: 0, disconnectRatePerMin: 0 },
  low: { fallRatePerHour: 2, obstacleRatePerHour: 12, sensorFaultRatePerHour: 4, speedJitter: 0.1, disconnectRatePerMin: 0.01 },
  high: { fallRatePerHour: 6, obstacleRatePerHour: 40, sensorFaultRatePerHour: 12, speedJitter: 0.2, disconnectRatePerMin: 0.05 },
};
let chaosLevel: ChaosLevel = (['off', 'low', 'high'] as const).find((l) => l === env.CHAOS) ?? 'off';
/** Shared by every robot; robots read it on each tick */
const chaos: Chaos = { ...CHAOS_PRESETS[chaosLevel] };
if (env.CHAOS) queueMicrotask(() => setChaos(chaosLevel));
function setChaos(level: ChaosLevel): void {
  chaosLevel = level;
  const { disconnectRatePerMin, ...rest } = CHAOS_PRESETS[level];
  Object.assign(chaos, rest);
  faults.update({ disconnectRatePerMin });
}

const agents: RobotAgent[] = [];
/** Upper bound for live resizing; with IoT Core it is the number of robot certificates Terraform created */
const MAX_ROBOTS = num('MAX_ROBOTS', CERT_DIR ? ROBOT_COUNT : 1000);

/**
 * Where robot i starts: spread along its patrol loop by the golden ratio, so even 1000 robots on five routes
 * do not stack on the same spot. Returns the position and the waypoint it should head for next.
 */
function spawnPoint(w: Point[], i: number): { pos: Point; next: number } {
  const legs = w.map((a, k) => ({ a, b: w[(k + 1) % w.length]! }));
  const lens = legs.map(({ a, b }) => Math.hypot(b.x - a.x, b.y - a.y));
  let d = ((i * 0.618034) % 1) * lens.reduce((x, y) => x + y, 0);
  for (let k = 0; k < legs.length; k++) {
    if (d <= lens[k]! || k === legs.length - 1) {
      const f = lens[k]! > 0 ? Math.min(1, d / lens[k]!) : 0;
      const { a, b } = legs[k]!;
      return { pos: { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f }, next: (k + 1) % w.length };
    }
    d -= lens[k]!;
  }
  return { pos: w[0]!, next: 0 };
}

function createAgent(i: number): RobotAgent {
  const id = `${ID_PREFIX}-${String(i + ID_OFFSET).padStart(3, '0')}`;
  const dock = dockFor(i);
  const route = ROUTES[i % ROUTES.length]!;
  const place = spawnPoint(route.waypoints, i);
  const agent = new RobotAgent(
    {
      id,
      dock,
      // Stagger start points and battery levels so robots do not bunch up on screen or run flat at the same time
      start: place.pos,
      battery: 40 + ((i * 37) % 60),
      batteryTimeScale,
      floor: route.floor,
      chaos,
      telemetryIntervalMs: TELEMETRY_INTERVAL_MS,
    },
    {
      mqttUrl: MQTT_URL,
      username: env.MQTT_USERNAME ?? env.MQTT_ROBOT_USER,
      password: env.MQTT_PASSWORD ?? env.MQTT_ROBOT_PASSWORD,
      tls: tlsFor(id),
      keepaliveSec: num('KEEPALIVE_SEC', 10),
      faults,
      stats,
      log,
    },
  );
  if (AUTO_PATROL) {
    agent.robot.startMission({ id: `auto-${route.id}`, waypoints: route.waypoints, loop: true, floor: route.floor }, Date.now(), place.next);
  }
  return agent;
}

/** Connections are spread out (about 50 per second) so a big jump does not hit the broker all at once */
const CONNECT_EVERY_MS = 20;
let pendingStarts: NodeJS.Timeout[] = [];

/**
 * Grow or shrink the fleet while running (demo control API). New robots get the next ids;
 * removed robots are taken from the end and decommissioned (they disappear from the cloud's live view).
 */
async function setFleetSize(target: number): Promise<number> {
  const n = Math.max(0, Math.min(MAX_ROBOTS, Math.floor(target)));
  if (n > agents.length) {
    const from = agents.length;
    for (let i = from; i < n; i++) {
      const a = createAgent(i);
      agents.push(a);
      pendingStarts.push(setTimeout(() => a.start(), (i - from) * CONNECT_EVERY_MS));
    }
    log(`fleet grown ${from} → ${n}`);
  } else if (n < agents.length) {
    const removed = agents.splice(n);
    pendingStarts.forEach(clearTimeout);
    pendingStarts = [];
    // Robots still waiting for their staggered start never connected; start the ones that are still in the fleet now
    for (const a of agents) if (!a.started) a.start();
    for (let i = 0; i < removed.length; i += 50) {
      await Promise.all(removed.slice(i, i + 50).map((a) => a.decommission()));
    }
    log(`fleet shrunk to ${n} (removed ${removed.length})`);
  }
  return agents.length;
}

for (let i = 0; i < ROBOT_COUNT; i++) agents.push(createAgent(i));

log(`starting ${ROBOT_COUNT} robots → ${MQTT_URL} (spread ${STARTUP_SPREAD_MS} ms)`);
agents.forEach((a, i) => {
  pendingStarts.push(setTimeout(() => a.start(), ROBOT_COUNT > 1 ? (STARTUP_SPREAD_MS * i) / (ROBOT_COUNT - 1) : 0));
});

let last = Date.now();
const tickTimer = setInterval(() => {
  const now = Date.now();
  const dt = now - last;
  last = now;
  for (const a of agents) {
    a.tick(dt * simSpeed, now);
    if (a.connected && faults.shouldDisconnect(dt)) a.forceDisconnect();
  }
}, TICK_MS);

const snapshot = () => {
  const commands = { executed: 0, duplicates: 0, expired: 0, rejected: 0 };
  for (const a of agents) {
    const c = a.robot.commandCounters;
    commands.executed += c.executed;
    commands.duplicates += c.duplicates;
    commands.expired += c.expired;
    commands.rejected += c.rejected;
  }
  return { ...stats, robots: agents.length, connected: agents.filter((a) => a.connected).length, commands };
};

const statsTimer = setInterval(() => {
  const s = snapshot();
  log(
    `connected ${s.connected}/${s.robots} | published ${s.published} received ${s.received} ` +
      `dropped ${s.dropped} reconnects ${s.reconnects} forcedDisconnects ${s.forcedDisconnects}`,
  );
}, num('STATS_INTERVAL_MS', 10_000));

const control = startControlServer(CONTROL_PORT, CONTROL_HOST, {
  faults,
  stats: snapshot,
  disconnect: (count) => {
    const online = agents.filter((a) => a.connected);
    for (let i = online.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [online[i], online[j]] = [online[j]!, online[i]!];
    }
    const picked = online.slice(0, count);
    picked.forEach((a) => a.forceDisconnect());
    log(`forced disconnect: ${picked.map((a) => a.id).join(', ')}`);
    return picked.length;
  },
  fleet: { get: () => ({ robotCount: agents.length, maxRobots: MAX_ROBOTS, ids: agents.map((a) => a.id) }), set: setFleetSize },
  speed: { get: () => simSpeed, set: (v) => (simSpeed = v) },
  chaos: {
    get: () => chaosLevel,
    set: (level) => {
      setChaos(level);
      log(`chaos: ${level}`);
      return chaosLevel;
    },
  },
  battery: {
    get: () => batteryTimeScale,
    set: (m) => {
      batteryTimeScale = m;
      for (const a of agents) a.robot.batteryTimeScale = m;
      return m;
    },
  },
  log,
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal}: graceful shutdown`);
  clearInterval(tickTimer);
  clearInterval(statsTimer);
  control.close();
  await Promise.allSettled(agents.map((a) => a.stop()));
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
