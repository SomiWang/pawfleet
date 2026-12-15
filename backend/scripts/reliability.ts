/**
 * Command reliability test: under packet loss / latency, send many commands through the real REST API and check that
 *   1. every command ends with a result (nothing gets stuck halfway)
 *   2. times the robots actually executed == commands the cloud recorded as completed (resends never cause double execution)
 * It also prints the attempt distribution and the latency from sending a command to receiving its result.
 *
 *   npm run reliability -w backend -- --commands 200 --drop 0.2 --latency 200
 *
 * Needs the backend (:3000) and the simulator (control API :8090) running; do not send commands by hand during the test.
 * Uses set_speed because it can run in any state except e-stop / fault, so the result depends only on the network.
 */
import { parseArgs } from 'node:util';
import type { CommandView } from '@pawfleet/protocol/api';

const { values } = parseArgs({
  options: {
    commands: { type: 'string', default: '200' },
    drop: { type: 'string', default: '0.2' },
    latency: { type: 'string', default: '200' },
    api: { type: 'string', default: 'http://localhost:3000' },
    sim: { type: 'string', default: 'http://localhost:8090' },
    rate: { type: 'string', default: '20' },
  },
});
const N = Number(values.commands);
const API = values.api!;
const SIM = values.sim!;
const RATE = Number(values.rate);

const json = async <T>(url: string, init?: RequestInit): Promise<T> => {
  const res = await fetch(url, { ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${url} → ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type SimStats = { commands: { executed: number; duplicates: number; expired: number; rejected: number }; dropped: number };

const robots = (await json<Array<{ id: string; live: { online: boolean; state: string | null; lastSeen: number } | null }>>(`${API}/api/robots`))
  .filter((r) => r.live?.online && Date.now() - r.live.lastSeen < 5000 && !['estopped', 'fault'].includes(r.live.state ?? ''))
  .map((r) => r.id);
if (robots.length === 0) throw new Error('No online robots available (release any e-stopped ones first)');

console.log(`${robots.length} robots, ${N} commands, packet loss ${values.drop}, latency up to ${values.latency} ms`);
await json(`${SIM}/faults`, { method: 'POST', body: JSON.stringify({ dropRate: Number(values.drop), latencyMs: Number(values.latency) }) });
const before = await json<SimStats>(`${SIM}/stats`);

const issued: string[] = [];
try {
  for (let i = 0; i < N; i++) {
    const robot = robots[i % robots.length]!;
    const speed = Math.round((0.5 + Math.random()) * 10) / 10;
    const c = await json<CommandView>(`${API}/api/robots/${robot}/commands`, {
      method: 'POST',
      body: JSON.stringify({ type: 'set_speed', params: { speed }, ttlMs: 20_000 }),
    });
    issued.push(c.id);
    await sleep(1000 / RATE);
  }

  // Wait until every command has a result (up to a few seconds past expiry)
  const deadline = Date.now() + 45_000; // 20 s validity + 10 s result grace, plus some margin
  let results: CommandView[] = [];
  while (Date.now() < deadline) {
    results = await Promise.all(issued.map((id) => json<CommandView>(`${API}/api/commands/${id}`)));
    if (results.every((c) => c.finishedAt !== null)) break;
    await sleep(500);
  }
  await sleep(1500); // let late duplicate acks arrive too
  const after = await json<SimStats>(`${SIM}/stats`);

  const byStatus = new Map<string, number>();
  const attempts = new Map<number, number>();
  const latencies: number[] = [];
  for (const c of results) {
    byStatus.set(c.status, (byStatus.get(c.status) ?? 0) + 1);
    attempts.set(c.attempts, (attempts.get(c.attempts) ?? 0) + 1);
    if (c.finishedAt) latencies.push(c.finishedAt - c.issuedAt);
  }
  latencies.sort((a, b) => a - b);
  const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.ceil((p / 100) * latencies.length) - 1)] ?? null;
  const executed = after.commands.executed - before.commands.executed;
  const completed = byStatus.get('completed') ?? 0;

  console.log('\nResults');
  console.log('  Status:', Object.fromEntries(byStatus));
  console.log('  Attempts distribution:', Object.fromEntries([...attempts].sort((a, b) => a[0] - b[0]).map(([k, v]) => [`${k}x`, v])));
  console.log(`  Command -> result: p50 ${pct(50)} ms, p95 ${pct(95)} ms, p99 ${pct(99)} ms, slowest ${latencies.at(-1)} ms`);
  console.log(`  Messages dropped by the simulator: ${after.dropped - before.dropped}`);
  console.log(`  Resends blocked by robot dedup: ${after.commands.duplicates - before.commands.duplicates}`);
  console.log(`  Executed by robots: ${executed}; recorded completed in the cloud: ${completed}`);

  const unfinished = results.filter((c) => c.finishedAt === null).length;
  const ok = unfinished === 0 && executed === completed;
  console.log(ok ? '\nPASS: every command has a result and nothing ran twice' : `\nFAIL: ${unfinished} unfinished, executed ${executed} != completed ${completed}`);
  process.exitCode = ok ? 0 : 1;
} finally {
  await json(`${SIM}/faults`, { method: 'POST', body: JSON.stringify({ dropRate: 0, latencyMs: 0 }) });
}
