import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteProject } from '../helpers/sqlite-project.js';
import type { nodeSqliteDb } from '../helpers/sqlite-project.js';
import { commandAdvance } from '../../src/commands/advance.js';
import { commandApply } from '../../src/commands/apply.js';
import type { MigraguardConfig } from '../../src/config.js';

vi.mock('../../src/db.js', async (original) =>
  (await import('../helpers/sqlite-project.js')).nodeSqliteDb(original as Parameters<typeof nodeSqliteDb>[0]));

const A = '20260301_120000__a.sql';
const B = '20260302_120000__b.sql';
const GROUP = '20260315_100000__rename';
const phase = (name: string) => `${GROUP}/${name}.sql`;

describe.each(['linear', 'dag'] as const)('apply --dry-run (%s model)', (model) => {
  let project: SqliteProject;
  let config: MigraguardConfig;
  beforeEach(async () => {
    project = await SqliteProject.create(model === 'dag' ? { model } : {});
    config = project.config;
    await project.write(A, 'CREATE TABLE IF NOT EXISTS a (id INTEGER);');
  });
  afterEach(() => project.dispose());

  /** Runs a dry run and then a real one; both must name the same files. */
  async function previewThenApply(): Promise<string[]> {
    project.logged.length = 0;
    const schema = project.query('SELECT sql FROM sqlite_master');
    await commandApply(config, { dryRun: true });
    expect(project.query('SELECT sql FROM sqlite_master')).toEqual(schema);
    const listed = /would be applied:\n((?: {2}\S+\n?)+)/.exec(`${project.output}\n`)?.[1].trim().split(/\s+/) ?? [];
    const { applied } = await commandApply(config);
    expect(listed).toEqual(applied);
    return listed;
  }

  it('lists what the next run applies, stage by stage', async () => {
    await project.write(phase('1_expand'), 'ALTER TABLE a ADD COLUMN x TEXT;');
    await project.write(phase('2_backfill'), "UPDATE a SET x = '';");
    await project.write(phase('3_switch'), 'CREATE VIEW v AS SELECT x FROM a;');
    await project.write(phase('4_contract'), 'CREATE TABLE done (id INTEGER);');

    expect(await previewThenApply()).toEqual([A, phase('1_expand')]);
    expect(await previewThenApply()).toEqual([]);
    await commandAdvance(config, { group: GROUP, phase: 'backfill', status: 'completed' });
    expect(await previewThenApply()).toEqual([phase('3_switch')]);
    expect(await previewThenApply()).toEqual([phase('4_contract')]);
  });

  it('lists a changed editable file', async () => {
    await previewThenApply();
    await project.write(A, 'CREATE TABLE IF NOT EXISTS a (id INTEGER, note TEXT);');
    expect(await previewThenApply()).toEqual([A]);
  });

  it('tells where a run would stop, without failing', async () => {
    await previewThenApply();
    const original = await project.read(`migrations/${A}`);
    await project.write(A, 'CREATE TABLE IF NOT EXISTS a (id INTEGER, note TEXT);');
    await previewThenApply();
    await project.write(A, original);

    project.logged.length = 0;
    const result = await commandApply(config, { dryRun: true });
    expect(result.errors).toEqual([]);
    expect(project.output).toContain('apply would stop: Ancestor revert detected');
    expect((await commandApply(config)).errors[0]).toContain('Ancestor revert detected');
  });

  it('reads a schema_migrations table written by an old version', async () => {
    project.query(`CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, file_name TEXT, checksum TEXT,
      status TEXT, applied_at TEXT DEFAULT (datetime('now')), resolved_at TEXT)`);
    project.query(`INSERT INTO schema_migrations (file_name, checksum, status) VALUES ('${B}', 'x', 'applied') RETURNING id`);
    await commandApply(config, { dryRun: true });
    expect(project.output).toContain(`1 migration(s) would be applied:\n  ${A}`);
  });
});
