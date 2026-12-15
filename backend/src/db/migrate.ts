import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

const DIR = fileURLToPath(new URL('../../../db/migrations/', import.meta.url));
/** 任意固定數字，用 advisory lock 確保多個後端實例同時啟動時只有一個在跑 migration */
const LOCK_ID = 74_210_001;

/**
 * 依檔名順序執行 db/migrations/*.sql，每個檔案一個 transaction，記錄在 schema_migrations。
 * 第 1、2 步的資料庫是 docker 初始化時直接執行 001、002 建的，沒有紀錄；
 * 偵測到這種情況就把它們標記為已執行（baseline），不重跑。
 */
export async function migrate(db: pg.Pool, log: (msg: string) => void): Promise<string[]> {
  const client = await db.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);

    const done = new Set(
      (await client.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name),
    );
    if (done.size === 0) {
      const { rows } = await client.query(`SELECT to_regclass('public.robots') IS NOT NULL AS exists`);
      if (rows[0].exists) {
        for (const name of ['001_init.sql', '002_seed_dev.sql']) {
          await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
          done.add(name);
        }
        log('baselined existing database (001, 002)');
      }
    }

    const files = readdirSync(DIR).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
    for (const name of files) {
      if (done.has(name)) continue;
      const sql = readFileSync(DIR + name, 'utf8');
      if (/^--\s*migrate:no-transaction/m.test(sql)) {
        // TimescaleDB 的連續聚合不能在 transaction 裡建立，只能逐句執行；
        // 這類檔案要寫成可重跑（IF NOT EXISTS），失敗時修正後重跑即可
        for (const stmt of splitSql(sql)) {
          try {
            await client.query(stmt);
          } catch (err) {
            throw new Error(`migration ${name} failed at: ${stmt.slice(0, 80)}…: ${(err as Error).message}`);
          }
        }
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
      } else {
        try {
          await client.query('BEGIN');
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw new Error(`migration ${name} failed: ${(err as Error).message}`);
        }
      }
      applied.push(name);
      log(`applied migration ${name}`);
    }
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    client.release();
  }
}

/** 把 SQL 檔切成單一敘述：處理單引號字串、$$ 函式本體與 -- 註解 */
export function splitSql(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let i = 0;
  let dollarTag: string | null = null;
  let inQuote = false;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (dollarTag) {
      if (sql.startsWith(dollarTag, i)) {
        cur += dollarTag;
        i += dollarTag.length;
        dollarTag = null;
      } else {
        cur += ch;
        i++;
      }
      continue;
    }
    if (inQuote) {
      cur += ch;
      i++;
      if (ch === "'") {
        if (sql[i] === "'") {
          cur += "'";
          i++;
        } else inQuote = false;
      }
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i);
      i = nl === -1 ? sql.length : nl + 1;
      cur += '\n';
      continue;
    }
    if (ch === "'") {
      inQuote = true;
      cur += ch;
      i++;
      continue;
    }
    if (ch === '$') {
      const m = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (m) {
        dollarTag = m[0];
        cur += dollarTag;
        i += dollarTag.length;
        continue;
      }
    }
    if (ch === ';') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
