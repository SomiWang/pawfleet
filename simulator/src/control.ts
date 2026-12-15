import http from 'node:http';
import type { Faults, FaultSettings } from './faults.ts';
import type { Stats } from './agent.ts';

/**
 * 模擬器的控制 API（只綁 localhost／容器內），用來在展示中即時調整故障：
 *   GET  /faults                      目前設定
 *   POST /faults  {"dropRate":0.2}    修改（部分欄位即可）
 *   GET  /stats                       連線數與訊息統計
 *   POST /disconnect {"count":10}     立刻讓 N 台突然斷線
 */
export function startControlServer(
  port: number,
  host: string,
  deps: {
    faults: Faults;
    stats: () => Stats & { robots: number; connected: number; commands: Record<string, number> };
    disconnect: (count: number) => number;
    log: (msg: string) => void;
  },
): http.Server {
  const server = http.createServer(async (req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === 'GET' && req.url === '/faults') return send(200, deps.faults.settings);
      if (req.method === 'GET' && req.url === '/stats') return send(200, deps.stats());
      if (req.method === 'POST' && req.url === '/faults') {
        const patch = (await readJson(req)) as Partial<FaultSettings>;
        const next = deps.faults.update(patch);
        deps.log(`faults updated: ${JSON.stringify(next)}`);
        return send(200, next);
      }
      if (req.method === 'POST' && req.url === '/disconnect') {
        const body = (await readJson(req)) as { count?: number };
        const n = deps.disconnect(Math.max(1, Math.floor(Number(body.count ?? 1))));
        return send(200, { disconnected: n });
      }
      send(404, { error: 'not found' });
    } catch (err) {
      send(400, { error: (err as Error).message });
    }
  });
  // 控制 API 只是展示輔助，埠被占用時不要讓整個模擬器掛掉
  server.on('error', (err) => deps.log(`control API disabled: ${err.message}`));
  server.listen(port, host, () => deps.log(`control API on http://${host}:${port}`));
  return server;
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new Error('body too large');
  }
  return raw ? JSON.parse(raw) : {};
}
