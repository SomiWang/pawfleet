import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { splitSql } from '../src/db/migrate.ts';

describe('splitSql', () => {
  it('does not split on semicolons inside strings, $$ function bodies or comments', () => {
    const sql = `
      -- a semicolon in a comment; does not count
      CREATE TABLE a (x text DEFAULT ';');
      CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'no; way';
      END;
      $$;
      SELECT 'it''s; fine';`;
    const out = splitSql(sql);
    expect(out).toHaveLength(3);
    expect(out[1]).toContain("RAISE EXCEPTION 'no; way'");
    expect(out[2]).toBe("SELECT 'it''s; fine'");
  });

  it('splits 001_init.sql into complete statements', () => {
    const sql = readFileSync(new URL('../../db/migrations/001_init.sql', import.meta.url), 'utf8');
    const out = splitSql(sql);
    expect(out.length).toBeGreaterThan(20);
    expect(out.some((s) => s.startsWith('CREATE MATERIALIZED VIEW telemetry_1m'))).toBe(true);
    expect(out.find((s) => s.startsWith('CREATE FUNCTION audit_log_immutable'))).toContain('END;');
  });
});
