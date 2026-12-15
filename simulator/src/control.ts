import http from 'node:http';
import type { Faults, FaultSettings } from './faults.ts';
import type { Stats } from './agent.ts';

/**
 * Simulator control API (bound to localhost / inside the container only), for adjusting faults live during a demo:
 *   GET  /faults                      current settings
 *   POST /faults  {"dropRate":0.2}    update (partial fields are fine)
 *   GET  /stats                       connection and message stats
 *   POST /disconnect {"count":10}     drop N robots immediately
 *   GET  /fleet                       {"robotCount","maxRobots"}
 *   POST /fleet {"robotCount":500}    grow or shrink the simulated fleet live
 *   GET  /fleet/ids                   ids of the robots currently in the simulated fleet
 *   GET  /speed, POST /speed {"simSpeed":5}       simulated time runs 5x faster (1-20)
 *   GET  /chaos, POST /chaos {"level":"high"}     random obstacles, sensor faults, falls, disconnects (off | low | high)
 *   GET  /battery                     current battery time scale
 *   POST /battery {"batteryTimeScale":10}  drain and charge batteries faster (all robots) to show auto-return
 */
export function startControlServer(
  port: number,
  host: string,
  deps: {
    faults: Faults;
    stats: () => Stats & { robots: number; connected: number; commands: Record<string, number> };
    disconnect: (count: number) => number;
    fleet: { get: () => { robotCount: number; maxRobots: number; ids: string[] }; set: (count: number) => Promise<number> };
    speed: { get: () => number; set: (v: number) => number };
    chaos: { get: () => 'off' | 'low' | 'high'; set: (level: 'off' | 'low' | 'high') => string };
    battery: { get: () => number; set: (multiplier: number) => number };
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
      if (req.method === 'GET' && req.url === '/fleet') {
        const { robotCount, maxRobots } = deps.fleet.get();
        return send(200, { robotCount, maxRobots });
      }
      if (req.method === 'GET' && req.url === '/fleet/ids') return send(200, { ids: deps.fleet.get().ids });
      if (req.method === 'POST' && req.url === '/fleet') {
        const body = (await readJson(req)) as { robotCount?: unknown };
        const n = Number(body.robotCount);
        const max = deps.fleet.get().maxRobots;
        if (!Number.isInteger(n) || n < 1 || n > max) return send(400, { error: `robotCount must be 1-${max}` });
        await deps.fleet.set(n);
        const { robotCount, maxRobots } = deps.fleet.get();
        return send(200, { robotCount, maxRobots });
      }
      if (req.method === 'GET' && req.url === '/speed') return send(200, { simSpeed: deps.speed.get() });
      if (req.method === 'POST' && req.url === '/speed') {
        const v = Number(((await readJson(req)) as { simSpeed?: unknown }).simSpeed);
        if (!Number.isFinite(v) || v < 1 || v > 20) return send(400, { error: 'simSpeed must be 1-20' });
        deps.speed.set(v);
        deps.log(`sim speed: ${v}x`);
        return send(200, { simSpeed: deps.speed.get() });
      }
      if (req.method === 'GET' && req.url === '/chaos') return send(200, { level: deps.chaos.get() });
      if (req.method === 'POST' && req.url === '/chaos') {
        const level = ((await readJson(req)) as { level?: unknown }).level;
        if (level !== 'off' && level !== 'low' && level !== 'high') return send(400, { error: 'level must be off, low or high' });
        deps.chaos.set(level);
        return send(200, { level: deps.chaos.get() });
      }
      if (req.method === 'GET' && req.url === '/battery') return send(200, { batteryTimeScale: deps.battery.get() });
      if (req.method === 'POST' && req.url === '/battery') {
        const body = (await readJson(req)) as { batteryTimeScale?: unknown };
        const m = Number(body.batteryTimeScale);
        if (!Number.isFinite(m) || m < 0 || m > 100) return send(400, { error: 'batteryTimeScale must be 0-100' });
        const next = deps.battery.set(m);
        deps.log(`battery drain multiplier: ${next}`);
        return send(200, { batteryTimeScale: next });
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
  // The control API is only a demo aid; a port already in use must not crash the whole simulator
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
