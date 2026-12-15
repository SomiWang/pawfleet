import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import type {
  Command,
  CommandAck,
  ConfigDesired,
  ConfigReported,
  RobotEvent,
  StatusMessage,
  Telemetry,
} from '@pawfleet/protocol';

/**
 * Every incoming MQTT message is validated against the JSON Schemas in docs/schemas;
 * the schemas are the contract between frontend, backend and robots. Invalid messages are counted and dropped so bad data never reaches the database.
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
export const isCommand = get<Command>('command');
export const isConfigDesired = get<ConfigDesired>('config-desired');

/** Reason for the last validation failure (for API 400 responses) */
export function ajvErrors(fn: unknown): string[] {
  const errors = (fn as ValidateFunction).errors ?? [];
  return errors.map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`.trim());
}
