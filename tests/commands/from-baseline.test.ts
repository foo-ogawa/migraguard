import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteProject } from '../helpers/sqlite-project.js';
import type { nodeSqliteDb } from '../helpers/sqlite-project.js';
import { loadMetadata, saveMetadata } from '../../src/metadata.js';
import { commandApply } from '../../src/commands/apply.js';
import { commandBaseline } from '../../src/commands/baseline.js';
import { commandCheck } from '../../src/commands/check.js';
import { commandDiff } from '../../src/commands/diff.js';
import { commandDump } from '../../src/commands/dump.js';
import { commandSquash } from '../../src/commands/squash.js';

vi.mock('../../src/db.js', async (original) =>
  (await import('../helpers/sqlite-project.js')).nodeSqliteDb(original as Parameters<typeof nodeSqliteDb>[0]));

const USERS = '20260301_120000__users.sql';
const POSTS = '20260302_120000__posts.sql';
const TAGS = '20260303_120000__tags.sql';
const GROUP = '20260315_100000__rename';

let project: SqliteProject;
beforeEach(async () => { project = await SqliteProject.create(); });
afterEach(() => project.dispose());

const names = () => project.migrations();

async function applyThree(): Promise<void> {
  await project.write(USERS, 'CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT);');
  await project.write(POSTS, 'CREATE TABLE posts (id INTEGER, user_id INTEGER REFERENCES users(id));');
  await project.write(TAGS, 'CREATE TABLE tags (id INTEGER);');
  await commandApply(project.config);
}

describe('apply --from-baseline', () => {
  it('builds an empty database from the schema that baseline wrote, then applies the rest', async () => {
    await applyThree();
    await commandBaseline(project.config, { keepSince: [TAGS] });
    expect(await names()).toEqual([TAGS]);

    const fresh = project.withDatabase('fresh.sqlite3');
    // schema.sql comes from the first database and already holds the tags table.
    await project.write(TAGS, 'CREATE TABLE IF NOT EXISTS tags (id INTEGER);');
    const result = await commandApply(fresh, { fromBaseline: true });

    expect(result).toMatchObject({ applied: [USERS, POSTS, TAGS], errors: [] });
    expect(project.tables(fresh)).toEqual(['posts', 'schema_migrations', 'tags', 'users']);
    expect(project.records(fresh)).toEqual([`${USERS} applied`, `${POSTS} applied`, `${TAGS} applied`]);
    expect(await commandApply(fresh)).toMatchObject({ applied: [], errors: [] });
  });

  it('fails on a database that holds data, keeps it, and applies nothing', async () => {
    await applyThree();
    project.query('INSERT INTO tags VALUES (7) RETURNING id');
    await commandDump(project.config);
    await project.write('20260401_120000__later.sql', 'CREATE TABLE later (id INTEGER);');
    const before = project.records();

    const result = await commandApply(project.config, { fromBaseline: true });

    expect(result.applied).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(project.output).toContain('already exists');
    expect(project.query('SELECT id FROM tags')).toEqual([{ id: 7 }]);
    expect(project.records()).toEqual(before);
    expect(project.tables()).not.toContain('later');
  });

  it('changes nothing in a dry run and lists what a real run applies', async () => {
    await applyThree();
    await commandBaseline(project.config, { keepSince: [TAGS] });
    await project.write(TAGS, 'CREATE TABLE IF NOT EXISTS tags (id INTEGER);');

    const fresh = project.withDatabase('fresh.sqlite3');
    const result = await commandApply(fresh, { fromBaseline: true, dryRun: true });

    expect(result).toMatchObject({ applied: [], errors: [] });
    expect(project.query('SELECT name FROM sqlite_master', fresh)).toEqual([]);
    expect(project.output).toContain('2 baselined file(s) would be recorded');
    expect(project.output).toContain(`1 migration(s) would be applied:\n  ${TAGS}`);
  });

  it('continues a group whose expand alone was baselined by an earlier version', async () => {
    await project.write('schema.sql', 'CREATE TABLE users (id INTEGER, handle TEXT);\n', '.');
    await project.write(`${GROUP}/3_switch.sql`, 'CREATE VIEW names AS SELECT handle FROM users;');
    await saveMetadata(project.config, {
      migrations: [],
      baselines: [{ date: '2026-04-01T00:00:00Z', includes: [{ file: `${GROUP}/1_expand.sql`, checksum: 'x' }] }],
    });

    const result = await commandApply(project.config, { fromBaseline: true });
    expect(result).toMatchObject({ applied: [`${GROUP}/1_expand.sql`, `${GROUP}/3_switch.sql`], errors: [] });
  });
});

describe('baseline', () => {
  it('leaves schema.sql in sync with the database', async () => {
    await applyThree();
    await commandBaseline(project.config, { keepSince: [TAGS] });

    expect((await commandDiff(project.config)).identical).toBe(true);
    await project.write('20260401_120000__later.sql', 'CREATE TABLE later (id INTEGER);');
    expect(await commandApply(project.config, { withDriftCheck: true })).toMatchObject({ errors: [] });
    expect((await loadMetadata(project.config)).baselines?.[0].includes.map((i) => i.file)).toEqual([USERS, POSTS]);
  });

  it('rejects an unknown --keep-since and changes no file', async () => {
    await applyThree();
    const before = await names();

    const result = await commandBaseline(project.config, { keepSince: ['20260302_120000__post.sql'] });

    expect(result.success).toBe(false);
    expect(result.error).toContain('20260302_120000__post.sql');
    expect(await names()).toEqual(before);
    await expect(project.read('schema.sql')).rejects.toThrow('ENOENT');
    await expect(project.read('metadata.json')).rejects.toThrow('ENOENT');
  });

  async function applyGroup(): Promise<void> {
    await project.write(`${GROUP}/1_expand.sql`, 'ALTER TABLE users ADD COLUMN handle TEXT;');
    await project.write(`${GROUP}/3_switch.sql`, 'CREATE VIEW names AS SELECT handle FROM users;');
    await project.write(`${GROUP}/4_contract.sql`, 'CREATE TABLE done (id INTEGER);');
    for (let i = 0; i < 3; i++) await commandApply(project.config);
  }
  const phases = [`${GROUP}/1_expand.sql`, `${GROUP}/3_switch.sql`, `${GROUP}/4_contract.sql`];

  it('keeps a named group with all its phases, and every later file', async () => {
    await applyThree();
    await applyGroup();
    await project.write('20260401_120000__independent.sql', 'CREATE TABLE independent (id INTEGER);');
    await commandApply(project.config);

    const result = await commandBaseline(project.config, { keepSince: [GROUP] });

    expect(result.squashedFiles).toEqual([USERS, POSTS, TAGS]);
    expect(await names()).toEqual([...phases, '20260401_120000__independent.sql']);
  });

  it('keeps or removes the phases of a group together', async () => {
    await applyThree();
    await applyGroup();
    await project.write(
      '20260401_120000__uses_expand.sql',
      `-- migraguard:depends-on ${GROUP}:expand\nCREATE TABLE uses_expand (id INTEGER);`,
    );
    await commandApply(project.config);
    await commandSquash(project.config, { recordOnly: true });

    await commandBaseline(project.config);
    expect(await names()).toEqual(expect.arrayContaining(phases));
    expect((await commandCheck(project.config)).errors).toEqual([]);

    await commandBaseline(project.config, { keepSince: ['20260401_120000__uses_expand.sql'] });
    expect(await names()).toEqual(['20260401_120000__uses_expand.sql']);
    expect((await commandCheck(project.config)).errors).toEqual([]);
  });
});
