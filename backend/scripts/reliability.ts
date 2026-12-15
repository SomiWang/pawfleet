/**
 * 指令可靠性測試：在掉封包／延遲之下，經由正式 REST API 下大量指令，確認
 *   1. 每個指令最後都有結果（不會卡在半路）
 *   2. 機器狗實際執行的次數 == 雲端記錄為 completed 的數量（重送沒有造成重複執行）
 * 並輸出嘗試次數分布與下指令到收到結果的延遲。
 *
 *   npm run reliability -w backend -- --commands 200 --drop 0.2 --latency 200
 *
 * 需要後端（:3000）與模擬器（控制 API :8090）在跑；測試期間不要手動下指令。
 * 使用 set_speed，因為它在急停／異常以外的狀態都能執行，結果只取決於網路。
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
if (robots.length === 0) throw new Error('沒有可用的在線機器狗（急停中的先解除）');

console.log(`機器狗 ${robots.length} 台，指令 ${N} 個，掉封包 ${values.drop}，延遲最多 ${values.latency} ms`);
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

  // 等全部有結果（最多到有效期結束後幾秒）
  const deadline = Date.now() + 45_000; // 有效期 20 秒 + 問結果 10 秒，再留一點餘裕
  let results: CommandView[] = [];
  while (Date.now() < deadline) {
    results = await Promise.all(issued.map((id) => json<CommandView>(`${API}/api/commands/${id}`)));
    if (results.every((c) => c.finishedAt !== null)) break;
    await sleep(500);
  }
  await sleep(1500); // 讓遲到的重複 ack 也到齊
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

  console.log('\n結果');
  console.log('  狀態：', Object.fromEntries(byStatus));
  console.log('  送出次數分布：', Object.fromEntries([...attempts].sort((a, b) => a[0] - b[0]).map(([k, v]) => [`${k} 次`, v])));
  console.log(`  下指令 → 收到結果：p50 ${pct(50)} ms、p95 ${pct(95)} ms、p99 ${pct(99)} ms、最慢 ${latencies.at(-1)} ms`);
  console.log(`  模擬器丟掉的訊息：${after.dropped - before.dropped} 則`);
  console.log(`  機器狗去重擋下的重送：${after.commands.duplicates - before.commands.duplicates} 次`);
  console.log(`  機器狗實際執行：${executed} 次；雲端記錄 completed：${completed} 個`);

  const unfinished = results.filter((c) => c.finishedAt === null).length;
  const ok = unfinished === 0 && executed === completed;
  console.log(ok ? '\n通過：每個指令都有結果，而且沒有重複執行' : `\n不通過：未完成 ${unfinished} 個，執行次數 ${executed} ≠ completed ${completed}`);
  process.exitCode = ok ? 0 : 1;
} finally {
  await json(`${SIM}/faults`, { method: 'POST', body: JSON.stringify({ dropRate: 0, latencyMs: 0 }) });
}
