import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => void;
const dir = fileURLToPath(new URL('../../docs/schemas/', import.meta.url));
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
for (const f of readdirSync(dir).filter((f) => f.endsWith('.schema.json'))) {
  ajv.addSchema(JSON.parse(readFileSync(dir + f, 'utf8')));
}

/** Returns an array of error messages; an empty array means valid */
export function validate(name: string, data: unknown): string[] {
  const v = ajv.getSchema(`https://pawfleet.dev/schemas/${name}.schema.json`);
  if (!v) throw new Error(`schema ${name} not found`);
  return v(data) ? [] : (v.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);
}
