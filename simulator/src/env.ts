import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** When run directly, read .env from the repo root (in containers compose injects the variables; skipped if the file is missing) */
export function loadRootEnv(): void {
  const path = fileURLToPath(new URL('../../.env', import.meta.url));
  if (existsSync(path)) process.loadEnvFile(path);
}
