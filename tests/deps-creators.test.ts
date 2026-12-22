import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildConfig } from '../src/config.js';
import { analyzeSql, buildDependencyGraph, detectCycles, topologicalSort } from '../src/deps.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'migraguard-creators-'));
  await mkdir(join(dir, 'm'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function graphOf(...sqls: string[]) {
  for (const [i, sql] of sqls.entries()) await writeFile(join(dir, 'm', `2026030${i + 1}_120000__f${i + 1}.sql`), sql);
  const graph = await buildDependencyGraph(buildConfig({ model: 'dag', migrationsDirs: ['m'] }, dir));
  const short = (name: string) => name.slice(-6, -4);
  return {
    edges: graph.edges.map((e) => `${short(e.from)}->${short(e.to)}`).sort(),
    order: topologicalSort(graph)?.map(short),
    cycles: detectCycles(graph),
  };
}

describe('the file a reference depends on', () => {
  it('is the closest creator before it, not a later replacement', async () => {
    const { edges, order } = await graphOf(
      'CREATE TABLE t (a INT); CREATE OR REPLACE VIEW v AS SELECT a FROM t;',
      'ALTER TABLE t ADD COLUMN x INT; GRANT SELECT ON v TO CURRENT_USER;',
      'CREATE OR REPLACE VIEW v AS SELECT a, x FROM t;',
      'GRANT SELECT ON v TO CURRENT_USER;',
    );
    expect(edges).toEqual(['f2->f1', 'f3->f1', 'f4->f3']);
    expect(order).toEqual(['f1', 'f2', 'f3', 'f4']);
  });

  it('is not a later replacement when schema.sql holds the original', async () => {
    const { edges, order, cycles } = await graphOf(
      'CREATE TABLE t2 (a INT); GRANT SELECT ON v TO CURRENT_USER;',
      'CREATE OR REPLACE VIEW v AS SELECT a FROM t2;',
    );
    expect(edges).toEqual(['f2->f1']);
    expect(order).toEqual(['f1', 'f2']);
    expect(cycles).toEqual([]);
  });

  it('is the only creator wherever it stands', async () => {
    expect((await graphOf('CREATE TABLE a (id INT);', 'ALTER TABLE a ADD COLUMN x INT;')).edges).toEqual(['f2->f1']);
    expect((await graphOf('ALTER TABLE b ADD COLUMN x INT;', 'CREATE TABLE b (id INT);')).edges).toEqual(['f1->f2']);
  });
});

describe('a DO block with conditions', () => {
  it('is read completely', async () => {
    const analysis = await analyzeSql(`DO $$ DECLARE n int := 1; BEGIN
      n := n + 1;
      IF NOT EXISTS (SELECT 1 FROM c) THEN ALTER TABLE d ADD COLUMN x INT; END IF;
    END $$;`);
    expect(analysis.parseFailures).toEqual([]);
    expect(analysis.references.map((r) => r.name)).toEqual(['d']);
  });
});
