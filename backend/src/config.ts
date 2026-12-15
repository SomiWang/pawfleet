import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 本機直接跑時讀 repo 根目錄的 .env；容器裡由 compose 注入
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
    /** shared subscription 群組名；多個後端實例用同一個群組即可分攤遙測 */
    shareGroup: env.MQTT_SHARE_GROUP ?? 'ingest',
  },

  db: {
    connectionString:
      env.DATABASE_URL ??
      `postgres://${env.POSTGRES_USER ?? 'pawfleet'}:${env.POSTGRES_PASSWORD ?? ''}@${env.POSTGRES_HOST ?? 'localhost'}:5432/${env.POSTGRES_DB ?? 'pawfleet'}`,
    poolSize: num('DB_POOL_SIZE', 10),
  },

  redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',

  ingest: {
    /** 批次寫入：每隔多久或累積多少筆就寫一次 */
    flushIntervalMs: num('INGEST_FLUSH_MS', 500),
    batchSize: num('INGEST_BATCH_SIZE', 1000),
    /** 資料庫跟不上時最多暫存幾筆，超過就丟最舊的（並計數） */
    maxBuffered: num('INGEST_MAX_BUFFERED', 50_000),
    /** 最新狀態寫進 Redis 並廣播的週期 */
    stateFlushMs: num('STATE_FLUSH_MS', 250),
  },

  ws: {
    /** 推給瀏覽器的節流週期 */
    pushIntervalMs: num('WS_PUSH_MS', 500),
    /** 客戶端送不出去的資料超過這個量就跳過這一輪（下一輪會送最新狀態） */
    maxBufferedBytes: num('WS_MAX_BUFFERED_BYTES', 1_000_000),
  },
} as const;

export type Config = typeof config;
