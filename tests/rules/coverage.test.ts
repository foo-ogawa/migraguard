import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runGenericRules, ALL_GENERIC_RULES } from '../../src/generic/rules/index.js';
import { ALL_RULES, runRules } from '../../src/rules/index.js';
import type { Phase } from '../../src/naming.js';

async function violated(sql: string, phase?: Phase): Promise<string[]> {
  const rules = ALL_RULES.filter((r) => !r.applicablePhases || (phase && r.applicablePhases.includes(phase)));
  return [...new Set((await runRules(sql, rules)).map((v) => v.rule))].sort();
}
const SET = "SET lock_timeout = '5s'; SET statement_timeout = '30s';\n";
const RESET = '\nRESET lock_timeout; RESET statement_timeout;';
const doBlock = (body: string) => `${SET}DO $$ BEGIN ${body} END $$;${RESET}`;

describe('statements inside a DO block', () => {
  it.each([
    ['DROP TABLE IF EXISTS t CASCADE;', ['ban-drop-cascade', 'ban-drop-table']],
    ['IF true THEN DELETE FROM t; END IF;', ['ban-delete-without-where']],
    ['TRUNCATE t;', ['ban-truncate']],
    ['ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0);', ['constraint-missing-not-valid']],
  ])('are checked: %s', async (body, expected) => {
    expect(await violated(doBlock(body))).toEqual(expected);
  });

  it('need the timeouts as well', async () => {
    expect(await violated('DO $$ BEGIN ALTER TABLE t ADD COLUMN x INT; END $$;'))
      .toEqual(['require-lock-timeout', 'require-statement-timeout']);
  });

  it.each([
    'IF NOT EXISTS (SELECT 1 FROM pg_class) THEN CREATE TABLE t (id INT); END IF;',
    "IF NOT EXISTS (SELECT 1 FROM pg_views WHERE viewname = 'v') THEN CREATE VIEW v AS SELECT 1 AS a; END IF;",
    'CREATE TABLE t (id INT); EXCEPTION WHEN duplicate_table THEN NULL;',
    'IF NOT EXISTS (SELECT 1 FROM pg_constraint) THEN ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0) NOT VALID; END IF;',
  ])('pass when made idempotent by the block: %s', async (body) => {
    expect(await violated(doBlock(body), 'expand')).toEqual([]);
  });
});

describe('statements inside a WITH clause', () => {
  it('are checked', async () => {
    expect(await violated('WITH d AS (DELETE FROM t RETURNING id) SELECT count(*) FROM d;')).toEqual(['ban-delete-without-where']);
    expect(await violated('WITH u AS (UPDATE t SET a = 1 RETURNING id) INSERT INTO log SELECT id FROM u;')).toEqual(['ban-update-without-where']);
    expect(await violated('WITH d AS (DELETE FROM t WHERE a = 1 RETURNING id) SELECT count(*) FROM d;')).toEqual([]);
  });
});

describe('rules as they are described', () => {
  it('ban-concurrent-index-in-transaction knows START TRANSACTION', async () => {
    const index = 'CREATE INDEX CONCURRENTLY IF NOT EXISTS i ON t (a);';
    expect(await violated(`START TRANSACTION; ${index} COMMIT; ANALYZE t;`)).toEqual(['ban-concurrent-index-in-transaction']);
    expect(await violated(`START TRANSACTION; COMMIT; ${index} ANALYZE t;`)).toEqual([]);
  });

  it('timeouts count as set only while they have a value', async () => {
    const alter = 'ALTER TABLE t ADD COLUMN x INT;';
    const missing = ['require-lock-timeout', 'require-statement-timeout'];
    expect(await violated(`RESET lock_timeout; RESET statement_timeout; ${alter}`)).toEqual(missing);
    expect(await violated(`SET lock_timeout TO DEFAULT; SET statement_timeout TO DEFAULT; ${alter}`)).toEqual(expect.arrayContaining(missing));
    expect(await violated(`${SET}${alter}${RESET}`)).toEqual([]);
  });

  it('require-reset-timeouts leaves SET LOCAL alone', async () => {
    const local = "SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '5s'; ALTER TABLE t ADD COLUMN IF NOT EXISTS x INT;";
    expect(await violated(`DO $$ BEGIN ${local} END $$;`)).toEqual([]);
    expect(await violated(`BEGIN; ${local} COMMIT;`)).toEqual([]);
    expect(await violated(`DO $$ BEGIN ${local.replaceAll('LOCAL ', '')} END $$;`)).toEqual(['require-reset-timeouts']);
  });

  it('ban-drop-cascade covers ALTER TABLE', async () => {
    expect(await violated(`${SET}ALTER TABLE t DROP CONSTRAINT IF EXISTS c CASCADE;${RESET}`)).toEqual(['ban-drop-cascade']);
    expect(await violated(`${SET}ALTER TABLE t DROP COLUMN IF EXISTS c CASCADE;${RESET}`)).toEqual(['ban-drop-cascade', 'ban-drop-column']);
    expect(await violated(`${SET}ALTER TABLE t DROP CONSTRAINT IF EXISTS c;${RESET}`)).toEqual([]);
  });

  it('ban-select-star-in-view looks at each part of a UNION', async () => {
    expect(await violated('CREATE OR REPLACE VIEW v AS SELECT a FROM t UNION ALL SELECT a FROM s UNION SELECT * FROM u;')).toEqual(['ban-select-star-in-view']);
    expect(await violated('CREATE OR REPLACE VIEW v AS SELECT a FROM t UNION SELECT a FROM u;')).toEqual([]);
  });

  it('require-concurrent-index tells schemas apart', async () => {
    const sql = (created: string, indexed: string) =>
      `${SET}CREATE TABLE IF NOT EXISTS ${created} (id INT);\nCREATE INDEX IF NOT EXISTS i ON ${indexed} (id); ANALYZE ${indexed};${RESET}`;
    expect(await violated(sql('tmp.users', 'public.users'))).toEqual(['require-concurrent-index']);
    expect(await violated(sql('tmp.users', 'tmp.users'))).toEqual([]);
    expect(await violated(sql('users', 'public.users'))).toEqual([]);
  });

  it('contract-requires-allow-directive accepts the directive it asks for', async () => {
    const drops = `${SET}ALTER TABLE t DROP COLUMN IF EXISTS c;\nDROP INDEX CONCURRENTLY IF EXISTS i;${RESET}`;
    expect(await violated(drops, 'contract')).toEqual(['ban-drop-column', 'contract-requires-allow-directive']);
    expect(await violated(`-- migraguard:allow ban-drop-column\n${drops}`, 'contract')).toEqual([]);

    const generic = async (sql: string) => (await runGenericRules(sql, ALL_GENERIC_RULES.filter(
      (r) => r.id === 'contract-requires-allow-directive'), 'mysql')).length;
    expect(await generic('ALTER TABLE t DROP COLUMN c; DROP TABLE IF EXISTS u;')).toBe(2);
    expect(await generic('-- migraguard:allow ban-drop-column, ban-drop-table\nALTER TABLE t DROP COLUMN c; DROP TABLE IF EXISTS u;')).toBe(0);
  });
});

describe('the example migration group', () => {
  it('passes with the default rules', async () => {
    const dir = join(import.meta.dirname, '../../examples/social-app/db/migrations/20260401_100000__rename_username_to_handle');
    for (const name of await readdir(dir)) {
      const phase = /_(\w+)\.sql$/.exec(name)?.[1] as Phase;
      expect(await violated(await readFile(join(dir, name), 'utf-8'), phase), name).toEqual([]);
    }
  });

  it('passes for the DO block that the guide shows', async () => {
    const guide = await readFile(join(import.meta.dirname, '../../docs/expand-contract.md'), 'utf-8');
    const block = guide.split('### Switch\n')[1].split('```sql\n')[1].split('```')[0];
    expect(block).toContain('DO $$');
    expect(await violated(block, 'switch')).toEqual([]);
  });
});
