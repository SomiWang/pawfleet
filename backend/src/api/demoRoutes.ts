import type { FastifyInstance } from 'fastify';
import type { SimulatorSettings } from '@pawfleet/protocol/api';

/**
 * Demo controls: the backend proxies a few simulator knobs (battery speed, packet loss, latency)
 * so a live demo can show auto-return and command resending from the web UI.
 * Only enabled when SIM_CONTROL_URL is set; the simulator control API itself is never exposed.
 * With real robots this route simply does not exist.
 */
export function registerDemoRoutes(app: FastifyInstance, simControlUrl: string | undefined): void {
  if (!simControlUrl) {
    app.get('/api/demo/simulator', async (_req, reply) => reply.code(404).send({ error: 'demo controls disabled' }));
    return;
  }
  const base = simControlUrl.replace(/\/$/, '');
  const call = async (path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`simulator ${path}: HTTP ${res.status}`);
    return (await res.json()) as Record<string, number>;
  };
  const read = async (): Promise<SimulatorSettings> => {
    const [battery, faults] = await Promise.all([call('/battery'), call('/faults')]);
    return { batteryTimeScale: battery.batteryTimeScale!, dropRate: faults.dropRate!, latencyMs: faults.latencyMs! };
  };

  app.get('/api/demo/simulator', async (_req, reply) => {
    try {
      return await read();
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    }
  });

  app.post<{ Body: Partial<SimulatorSettings> }>('/api/demo/simulator', async (req, reply) => {
    const b = req.body ?? {};
    const inRange = (v: unknown, min: number, max: number) => typeof v === 'number' && v >= min && v <= max;
    if (b.batteryTimeScale !== undefined && !inRange(b.batteryTimeScale, 0, 100)) return reply.code(400).send({ error: 'batteryTimeScale must be 0-100' });
    if (b.dropRate !== undefined && !inRange(b.dropRate, 0, 0.9)) return reply.code(400).send({ error: 'dropRate must be 0-0.9' });
    if (b.latencyMs !== undefined && !inRange(b.latencyMs, 0, 10_000)) return reply.code(400).send({ error: 'latencyMs must be 0-10000' });
    try {
      if (b.batteryTimeScale !== undefined) await call('/battery', { batteryTimeScale: b.batteryTimeScale });
      const faults: Record<string, number> = {};
      if (b.dropRate !== undefined) faults.dropRate = b.dropRate;
      if (b.latencyMs !== undefined) faults.latencyMs = b.latencyMs;
      if (Object.keys(faults).length > 0) await call('/faults', faults);
      req.log.info({ demo: b }, 'simulator settings changed');
      return await read();
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    }
  });
}
