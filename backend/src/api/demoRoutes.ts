import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { REDIS_KEYS } from '../lib/redisKeys.ts';
import type { WsHub } from '../ws/hub.ts';
import type { SimulatorSettings } from '@pawfleet/protocol/api';

/**
 * Demo controls: the backend proxies a few simulator knobs (fleet size, battery speed, packet loss, latency)
 * so a live demo can show auto-return and command resending from the web UI.
 * Only enabled when SIM_CONTROL_URL is set; the simulator control API itself is never exposed.
 * With real robots this route simply does not exist.
 */
/** A large demo fleet shrinks back on its own, so a forgotten 1000-robot run does not keep a small instance busy */
const LARGE_FLEET_RESET_MS = 15 * 60_000;

export function registerDemoRoutes(
  app: FastifyInstance,
  simControlUrl: string | undefined,
  defaultRobots: number,
  deps: { redis: Redis; hub: WsHub },
): void {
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
    if (!res.ok) {
      const detail = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(detail.error ?? `simulator ${path}: HTTP ${res.status}`);
    }
    return (await res.json()) as Record<string, number>;
  };
  const read = async (): Promise<SimulatorSettings & { resetAt: number | null }> => {
    const [fleet, battery, faults, speed, chaos] = await Promise.all([
      call('/fleet'), call('/battery'), call('/faults'), call('/speed'), call('/chaos'),
    ]);
    return {
      robotCount: fleet.robotCount!,
      maxRobots: fleet.maxRobots!,
      batteryTimeScale: battery.batteryTimeScale!,
      simSpeed: speed.simSpeed!,
      chaos: chaos.level as unknown as SimulatorSettings['chaos'],
      dropRate: faults.dropRate!,
      latencyMs: faults.latencyMs!,
      resetAt,
    };
  };
  /**
   * Drop offline robots that are no longer part of the simulated fleet (left over from an earlier, larger run),
   * so "Offline" only ever means a robot that is really in the fleet and lost its connection.
   */
  const pruneGhosts = async (): Promise<number> => {
    const res = await fetch(base + '/fleet/ids', { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return 0;
    const ids = new Set(((await res.json()) as { ids: string[] }).ids);
    const ghosts = deps.hub.snapshot().filter((l) => !l.online && !ids.has(l.id)).map((l) => l.id);
    if (ghosts.length === 0) return 0;
    await deps.redis.multi().hdel(REDIS_KEYS.state, ...ghosts).publish(REDIS_KEYS.removedChannel, JSON.stringify(ghosts)).exec();
    app.log.info({ count: ghosts.length }, 'removed robots that left the simulated fleet');
    return ghosts.length;
  };

  let resetTimer: NodeJS.Timeout | null = null;
  let resetAt: number | null = null;
  const scheduleReset = (count: number) => {
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = null;
    resetAt = null;
    if (count <= defaultRobots) return;
    resetAt = Date.now() + LARGE_FLEET_RESET_MS;
    resetTimer = setTimeout(() => {
      resetTimer = null;
      resetAt = null;
      call('/fleet', { robotCount: defaultRobots }).then(
        () => app.log.info({ robotCount: defaultRobots }, 'demo fleet reset to default size'),
        (err: Error) => app.log.error({ err }, 'demo fleet reset failed'),
      );
    }, LARGE_FLEET_RESET_MS);
    resetTimer.unref();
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
    if (b.robotCount !== undefined && !(Number.isInteger(b.robotCount) && b.robotCount >= 1)) return reply.code(400).send({ error: 'robotCount must be a positive integer' });
    if (b.simSpeed !== undefined && !inRange(b.simSpeed, 1, 20)) return reply.code(400).send({ error: 'simSpeed must be 1-20' });
    if (b.chaos !== undefined && !['off', 'low', 'high'].includes(b.chaos)) return reply.code(400).send({ error: 'chaos must be off, low or high' });
    if (b.batteryTimeScale !== undefined && !inRange(b.batteryTimeScale, 0, 100)) return reply.code(400).send({ error: 'batteryTimeScale must be 0-100' });
    if (b.dropRate !== undefined && !inRange(b.dropRate, 0, 0.9)) return reply.code(400).send({ error: 'dropRate must be 0-0.9' });
    if (b.latencyMs !== undefined && !inRange(b.latencyMs, 0, 10_000)) return reply.code(400).send({ error: 'latencyMs must be 0-10000' });
    try {
      if (b.robotCount !== undefined) {
        // The simulator checks the upper bound (its MAX_ROBOTS) and answers 400 beyond it
        await call('/fleet', { robotCount: b.robotCount });
        scheduleReset(b.robotCount);
        // Robots that were just removed may still be finishing their goodbye; tidy up once they are gone
        setTimeout(() => void pruneGhosts().catch(() => {}), 5000).unref();
        await pruneGhosts();
      }
      if (b.simSpeed !== undefined) await call('/speed', { simSpeed: b.simSpeed });
      if (b.chaos !== undefined) await call('/chaos', { level: b.chaos });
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
