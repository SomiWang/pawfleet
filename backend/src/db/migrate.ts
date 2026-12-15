import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

const DIR = fileURLToPath(new URL('../../../db/migrations/', import.meta.url));
/** Arbitrary fixed number; the advisory lock ensures only one backend instance runs migrations when several start together */
const LOCK_ID = 74_210_001;

/**
 * Runs db/migrations/*.sql in file-name order, one transaction per file, recorded in schema_migrations.
 * Databases from steps 1 and 2 were created by docker init running 001 and 002 directly, with no record;
 * when that is detected they are marked as applied (baseline) and not rerun.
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
        // TimescaleDB continuous aggregates cannot be created inside a transaction, so run statement by statement;
        // such files must be rerunnable (IF NOT EXISTS): fix and rerun on failure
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

/** Split a SQL file into single statements: handles single-quoted strings, $$ function bodies and -- comments */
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
