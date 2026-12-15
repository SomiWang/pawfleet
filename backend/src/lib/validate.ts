import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import type {
  CommandAck,
  ConfigReported,
  RobotEvent,
  StatusMessage,
  Telemetry,
} from '@pawfleet/protocol';

/**
 * 進來的 MQTT 訊息一律用 docs/schemas 的 JSON Schema 驗證；
 * schema 是前後端與機器人之間的契約，不合格的訊息記數後丟棄，不讓髒資料進資料庫。
 */
const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => void;
const dir = fileURLToPath(new URL('../../../docs/schemas/', import.meta.url));
const ajv = new Ajv2020({ allErrors: false, strict: false });
addFormats(ajv);
for (const f of readdirSync(dir).filter((f) => f.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(dir + f, 'utf8')));
}

function get<T>(name: string): (data: unknown) => data is T {
  const fn = ajv.getSchema(`https://pawfleet.dev/schemas/${name}.schema.json`) as ValidateFunction<T> | undefined;
  if (!fn) throw new Error(`schema ${name} not found`);
  return fn as unknown as (data: unknown) => data is T;
}

export const isTelemetry = get<Telemetry>('telemetry');
export const isStatus = get<StatusMessage>('status');
export const isEvent = get<RobotEvent>('event');
export const isCommandAck = get<CommandAck>('command-ack');
export const isConfigReported = get<ConfigReported>('config-reported');
