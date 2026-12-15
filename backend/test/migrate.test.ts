import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { splitSql } from '../src/db/migrate.ts';

describe('splitSql', () => {
  it('不會在字串、$$ 函式本體、註解裡的分號切開', () => {
    const sql = `
      -- 註解裡的分號; 不算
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

  it('001_init.sql 切得開而且每句都是完整敘述', () => {
    const sql = readFileSync(new URL('../../db/migrations/001_init.sql', import.meta.url), 'utf8');
    const out = splitSql(sql);
    expect(out.length).toBeGreaterThan(20);
    expect(out.some((s) => s.startsWith('CREATE MATERIALIZED VIEW telemetry_1m'))).toBe(true);
    expect(out.find((s) => s.startsWith('CREATE FUNCTION audit_log_immutable'))).toContain('END;');
  });
});
