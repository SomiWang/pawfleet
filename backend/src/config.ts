import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// When run directly, read .env from the repo root; in containers compose injects the variables
const envPath = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envPath)) process.loadEnvFile(envPath);

const env = process.env;
const num = (name: string, def: number): number => {
  const v = env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
};

export const config = {
  port: num('PORT', 3000),
  host: env.HOST ?? '0.0.0.0',
  logLevel: env.LOG_LEVEL ?? 'info',

  mqtt: {
    url: env.MQTT_URL ?? 'mqtt://localhost:1883',
    username: env.MQTT_BACKEND_USER ?? 'backend',
    password: env.MQTT_BACKEND_PASSWORD ?? '',
    /** Shared subscription group name; backend instances in the same group share the telemetry load */
    shareGroup: env.MQTT_SHARE_GROUP ?? 'ingest',
    /** TLS client certificate (AWS IoT Core): paths to the CA, certificate and private key; unset = username/password */
    caFile: env.MQTT_CA_FILE,
    certFile: env.MQTT_CERT_FILE,
    keyFile: env.MQTT_KEY_FILE,
    /**
     * Read retained status/config snapshots with a separate subscription on startup.
     * Needs subscription identifiers and retained delivery on wildcard subscriptions, which Mosquitto has
     * but AWS IoT Core does not; turn it off there (live state is restored from Redis instead).
     */
    retainedSnapshot: (env.MQTT_RETAINED_SNAPSHOT ?? 'true') !== 'false',
  },

  db: {
    connectionString:
      env.DATABASE_URL ??
      `postgres://${env.POSTGRES_USER ?? 'pawfleet'}:${env.POSTGRES_PASSWORD ?? ''}@${env.POSTGRES_HOST ?? 'localhost'}:5432/${env.POSTGRES_DB ?? 'pawfleet'}`,
    poolSize: num('DB_POOL_SIZE', 10),
  },

  redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',

  /** Simulator control API for the web demo controls (battery speed, packet loss); unset = disabled */
  simControlUrl: env.SIM_CONTROL_URL || undefined,

  ingest: {
    /** Batch writes: flush after this interval or this many rows */
    flushIntervalMs: num('INGEST_FLUSH_MS', 500),
    batchSize: num('INGEST_BATCH_SIZE', 1000),
    /** Max rows buffered when the database falls behind; beyond that the oldest are dropped (and counted) */
    maxBuffered: num('INGEST_MAX_BUFFERED', 50_000),
    /** How often the latest state is written to Redis and broadcast */
    stateFlushMs: num('STATE_FLUSH_MS', 250),
  },

  ws: {
    /** Throttle interval for browser pushes */
    pushIntervalMs: num('WS_PUSH_MS', 500),
    /** Skip a client for this round when its unsent data exceeds this size (the next round sends the latest state) */
    maxBufferedBytes: num('WS_MAX_BUFFERED_BYTES', 1_000_000),
  },
} as const;

export type Config = typeof config;
