import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 在本機直接跑時讀取 repo 根目錄的 .env（容器裡由 compose 注入環境變數，檔案不存在就略過） */
export function loadRootEnv(): void {
  const path = fileURLToPath(new URL('../../.env', import.meta.url));
  if (existsSync(path)) process.loadEnvFile(path);
}
