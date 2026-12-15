import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import mqtt from 'mqtt';
import { Redis } from 'ioredis';
import pg from 'pg';
import { config } from './config.ts';
import { IngestService } from './ingest/ingestService.ts';
import { WsHub } from './ws/hub.ts';
import { registerRoutes } from './api/routes.ts';
import { registerCommandRoutes } from './api/commandRoutes.ts';
import { registerMissionRoutes } from './api/missionRoutes.ts';
import { registerDemoRoutes } from './api/demoRoutes.ts';
import { createIssuer } from './commands/issue.ts';
import { CommandDispatcher } from './commands/dispatcher.ts';
import { migrate } from './db/migrate.ts';

/**
 * Roles (ROLE):
 *   all    — one process runs everything (development, single-host deployment)
 *   ingest — only receives MQTT and writes the database and Redis (scale out; shared subscription splits the load)
 *   api    — only serves REST and WebSocket (scale out; state comes from Redis)
 */
const ROLE = (process.env.ROLE ?? 'all') as 'all' | 'ingest' | 'api';
const runIngest = ROLE === 'all' || ROLE === 'ingest';
const runApi = ROLE === 'all' || ROLE === 'api';

const app = Fastify({ logger: { level: config.logLevel } });
const log = app.log;

const db = new pg.Pool({ connectionString: config.db.connectionString, max: config.db.poolSize });
db.on('error', (err) => log.error({ err }, 'pg pool error'));
const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 3 });

await migrate(db, (m) => log.info(m));

let ingest: IngestService | null = null;
let hub: WsHub | null = null;
let mqttClient: mqtt.MqttClient | null = null;
let dispatcher: CommandDispatcher | null = null;

if (runIngest) {
  const instance = process.env.INSTANCE_ID ?? hostname();
  const { caFile, certFile, keyFile } = config.mqtt;
  // AWS IoT Core authenticates with an X.509 client certificate; local Mosquitto uses username/password
  const auth =
    certFile && keyFile
      ? { cert: readFileSync(certFile), key: readFileSync(keyFile), ca: caFile ? readFileSync(caFile) : undefined }
      : { username: config.mqtt.username, password: config.mqtt.password };
  mqttClient = mqtt.connect(config.mqtt.url, {
    clientId: `backend-${instance}`.slice(0, 64),
    ...auth,
    protocolVersion: 5,
    // Persistent session: the broker keeps QoS 1 events while the backend briefly restarts
    clean: false,
    properties: { sessionExpiryInterval: 300 },
    reconnectPeriod: 2000,
  });
  mqttClient.on('connect', () => log.info('mqtt connected'));
  mqttClient.on('error', (err) => log.error({ err }, 'mqtt error'));
  await new Promise<void>((resolve) => mqttClient!.once('connect', () => resolve()));
  ingest = new IngestService(config, mqttClient, db, redis, log);
  dispatcher = new CommandDispatcher(db, mqttClient, redis, new Redis(config.redisUrl), log);
  ingest.dispatcher = dispatcher;
  await ingest.start();
  await dispatcher.start();
}

if (runApi) {
  hub = new WsHub(redis, new Redis(config.redisUrl), config.ws);
  await hub.start();
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
  app.get('/ws', { websocket: true }, (socket) => hub!.addClient(socket));
  registerCommandRoutes(app, { db, redis, hub });
  registerMissionRoutes(app, { db, issue: createIssuer(db, redis) });
  registerDemoRoutes(app, config.simControlUrl, Number(process.env.DEMO_DEFAULT_ROBOTS ?? 10) || 10, { redis, hub: hub! });
  registerRoutes(app, {
    db,
    hub,
    metrics: () => ({
      role: ROLE,
      broker: config.mqtt.certFile ? 'iot-core' : 'mosquitto',
      deployment: process.env.DEPLOYMENT ?? 'local',
      ingest: ingest?.metrics() ?? null,
      commands: dispatcher?.metrics() ?? null,
      ws: { clients: hub!.clientCount, ...hub!.stats },
      memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
    }),
  });
}

await app.listen({ port: config.port, host: config.host });

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  log.info(`${signal}: shutting down`);
  hub?.stop();
  dispatcher?.stop();
  await app.close();
  await ingest?.stop();
  await mqttClient?.endAsync();
  await db.end();
  redis.disconnect();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
