import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SqliteProject } from '../helpers/sqlite-project.js';
import type { nodeSqliteDb } from '../helpers/sqlite-project.js';
import { buildConfig } from '../../src/config.js';
import type { RawConfig } from '../../src/config.js';
import { checksumString } from '../../src/checksum.js';
import { loadMetadata, saveMetadata } from '../../src/metadata.js';
import { commandApply } from '../../src/commands/apply.js';
import { commandBaseline } from '../../src/commands/baseline.js';
import { commandCheck } from '../../src/commands/check.js';
import { commandGate } from '../../src/commands/gate.js';
import { commandLint } from '../../src/commands/lint.js';
import { commandNew } from '../../src/commands/new.js';
import { commandSquash } from '../../src/commands/squash.js';

vi.mock('../../src/db.js', async (original) =>
  (await import('../helpers/sqlite-project.js')).nodeSqliteDb(original as Parameters<typeof nodeSqliteDb>[0]));

const A = '20260301_120000__a.sql';
const B = '20260302_120000__b.sql';
const C = '20260303_120000__c.sql';
const GROUP = '20260315_100000__rename';

let project: SqliteProject;
async function start(raw: RawConfig = {}): Promise<SqliteProject> {
  project = await SqliteProject.create(raw);
  await project.write(A, 'CREATE TABLE a (id INTEGER);');
  return project;
}
beforeEach(() => start());
afterEach(() => project.dispose());
const restart = async (raw: RawConfig) => { await project.dispose(); await start(raw); };

async function expectRejected(message: string): Promise<void> {
  await expect(commandApply(project.config)).rejects.toThrow(message);
  expect(project.tables()).toEqual([]);
  await expect(commandCheck(project.config)).rejects.toThrow(message);
  await expect(commandLint(project.config)).rejects.toThrow(message);
}

describe('files that would silently be left out', () => {
  it.each(['seed.sql', '20260510__add_status.sql', '20260510_120000__add-status.sql'])('rejects %s', async (name) => {
    await project.write(name, 'SELECT 1;');
    await expectRejected(`migrations/${name}: the name does not match`);
  });

  it('rejects a misspelled phase file and a misnamed group', async () => {
    await project.write(`${GROUP}/1_expand.sql`, 'SELECT 1;');
    await project.write(`${GROUP}/2_backfil.sql`, 'SELECT 1;');
    await expectRejected(`migrations/${GROUP}/2_backfil.sql: not a phase file`);
  });

  it('rejects a group whose name does not match', async () => {
    await project.write('rename-user/1_expand.sql', 'SELECT 1;');
    await expectRejected('migrations/rename-user/: the name does not match');
  });

  it('rejects a configuration without any existing directory, except for the first migration', async () => {
    const config = buildConfig({ dialect: 'sqlite', migrationsDirs: ['db/migration'] }, project.dir);
    await expect(commandCheck(config)).rejects.toThrow('No migrations directory found: db/migration');
    await commandNew(config, 'first');
    expect((await commandCheck(config)).ok).toBe(true);
  });

  it('accepts other files, directories without phase files, and one missing directory among several', async () => {
    await project.write('README.md', 'notes');
    await project.write('archive/old.sql', 'SELECT 1;');
    await project.write(`._${A}`, 'not sql');
    const config = { ...project.config, migrationsDirs: ['migrations', 'services/auth'] };
    expect((await commandApply(config)).applied).toEqual([A]);
    expect(project.output).toContain('migrations directory not found: services/auth');
  });
});

describe('dependencies (DAG model)', () => {
  beforeEach(() => restart({ model: 'dag' }));

  it('rejects a depends-on that names no migration', async () => {
    await project.write(B, `-- migraguard:depends-on 20260301_120000__aa.sql\nCREATE TABLE b (id INTEGER);`);
    await expectRejected(`${B}: depends-on "20260301_120000__aa.sql"`);
  });

  it('rejects unknown names in the dependencies of the configuration', async () => {
    await restart({ model: 'dag', dependencies: { [A]: ['nope.sql'] } });
    await expectRejected('dependencies "nope.sql"');
    await restart({ model: 'dag', dependencies: { 'nope.sql': [A] } });
    await expectRejected('dependencies "nope.sql"');
  });

  it('rejects a cycle in apply and check', async () => {
    await restart({ model: 'dag', dependencies: { [A]: [B], [B]: [A] } });
    await project.write(B, 'CREATE TABLE b (id INTEGER);');
    await expect(commandApply(project.config)).rejects.toThrow('Dependency cycle: ');
    expect(project.tables()).toEqual([]);
    expect((await commandCheck(project.config)).errors.join()).toContain('Dependency cycle: ');
  });

  it('follows names that squash and baseline have taken over', async () => {
    await project.write(B, `-- migraguard:depends-on ${A}\nCREATE TABLE b (id INTEGER);`);
    await project.write(`${GROUP}/1_expand.sql`, `-- migraguard:depends-on ${A}\nCREATE TABLE g (id INTEGER);`);
    await commandSquash(project.config);
    const merged = '20260302_120000__a_and_b.sql';
    expect(await project.migrations()).toEqual([merged, `${GROUP}/1_expand.sql`]);
    expect((await commandCheck(project.config)).errors).toEqual([]);
    expect((await commandApply(project.config)).applied).toEqual([merged, `${GROUP}/1_expand.sql`]);

    await commandBaseline(project.config);
    expect(await project.migrations()).toEqual([`${GROUP}/1_expand.sql`]);
    expect((await commandCheck(project.config)).errors).toEqual([]);
    expect(await commandApply(project.config)).toMatchObject({ applied: [], errors: [] });
  });

  it('accepts a dependency on a baselined group', async () => {
    await project.write(`${GROUP}/1_expand.sql`, 'CREATE TABLE g (id INTEGER);');
    await project.write(`${GROUP}/4_contract.sql`, 'CREATE TABLE h (id INTEGER);');
    const last = '20260401_120000__last.sql';
    await project.write(last, `-- migraguard:depends-on ${GROUP}:contract\nCREATE TABLE l (id INTEGER);`);
    for (let i = 0; i < 3; i++) await commandApply(project.config);
    await commandBaseline(project.config, { keepSince: [last] });
    expect(await project.migrations()).toEqual([last]);
    expect((await commandCheck(project.config)).errors).toEqual([]);
  });
});

describe('gate --contract-file', () => {
  const gate = async (contract: unknown) => {
    await writeFile(join(project.dir, 'contract.json'), JSON.stringify(contract));
    return commandGate(project.config, { contractFile: join(project.dir, 'contract.json') });
  };

  it('rejects a file that states no condition under a known key', async () => {
    await expect(gate({ required: [`group:${GROUP}.expand_applied`] })).rejects.toThrow('neither requiredSchemaState');
    await expect(gate({ requiredSchemaState: `group:${GROUP}.expand_applied` })).rejects.toThrow('must be an array');
  });

  it('reads the conditions from a file with other keys', async () => {
    const stack = { name: 'user-service', dependsOn: ['vpc'], requiredSchemaState: [`group:${GROUP}.expand_applied`] };
    expect((await gate(stack)).pass).toBe(false);
    expect((await gate({ ...stack, requiredSchemaState: [] })).pass).toBe(true);
  });
});

describe('custom lint rules', () => {
  const lint = () => commandLint(buildConfig(
    { migrationsDirs: ['migrations'], lint: { customRulesDir: 'rules' } }, project.dir,
  ));

  it('fails when the directory or a file cannot be loaded', async () => {
    await expect(lint()).rejects.toThrow('Could not read lint.customRulesDir "rules"');
    await mkdir(join(project.dir, 'rules'));
    await writeFile(join(project.dir, 'rules', 'broken.mjs'), 'export default {');
    await expect(lint()).rejects.toThrow('Could not load the custom rule rules/broken.mjs');
  });

  it('ignores a helper module that exports no rule', async () => {
    await mkdir(join(project.dir, 'rules'));
    await writeFile(join(project.dir, 'rules', 'helper.mjs'), 'export const x = 1;');
    await expect(lint()).resolves.toBeDefined();
  });
});

describe('a pattern with the description first', () => {
  const pattern = { naming: { pattern: '{description}.{timestamp}.sql', timestamp: 'YYYYMMDD' } };
  const [first, second] = ['zebra.20260301.sql', 'apple.20260302.sql'];
  const sql = (name: string) => `CREATE TABLE IF NOT EXISTS ${name} (id INTEGER);`;

  /** Earlier versions ordered these files by description: apple before zebra, zebra being the last. */
  async function recordInOldOrder(): Promise<void> {
    await project.dispose();
    project = await SqliteProject.create(pattern);
    const migrations = [];
    for (const [file, name] of [[second, 'apple'], [first, 'zebra']]) {
      await project.write(file, sql(name));
      await commandApply(project.config);
      migrations.push({ file, checksum: checksumString(sql(name), 'sqlite') });
    }
    await saveMetadata(project.config, { migrations });
    expect(project.records()).toEqual([`${second} applied`, `${first} applied`]);
  }

  it('applies by date', async () => {
    await project.dispose();
    project = await SqliteProject.create(pattern);
    await project.write(first, sql('zebra'));
    await project.write(second, sql('apple'));
    expect((await commandApply(project.config)).applied).toEqual([first, second]);
  });

  it('continues on a database and a metadata.json written in the order of descriptions', async () => {
    await recordInOldOrder();
    expect((await commandCheck(project.config)).errors).toEqual([]);
    expect(await commandApply(project.config)).toMatchObject({ applied: [], errors: [] });

    await project.write('mango.20260303.sql', sql('mango'));
    expect((await commandCheck(project.config)).errors).toEqual([]);
    expect(await commandApply(project.config)).toMatchObject({ applied: ['mango.20260303.sql'], errors: [] });
  });

  it('needs a new record for a file that was fixed as the last one of the old order', async () => {
    await recordInOldOrder();
    const fixed = 'CREATE TABLE IF NOT EXISTS zebra (id INTEGER, fixed TEXT);';
    await project.write(first, fixed);
    project.query(`INSERT INTO schema_migrations (file_name, checksum, status) VALUES ('${first}', '${checksumString(fixed, 'sqlite')}', 'applied') RETURNING id`);
    expect(await commandApply(project.config)).toMatchObject({ applied: [], errors: [] });
    expect((await commandCheck(project.config)).errors).toEqual([expect.stringContaining(first)]);

    // The remedy the changelog gives: drop the entry, then record the file as it is.
    const metadata = await loadMetadata(project.config);
    await saveMetadata(project.config, { ...metadata, migrations: metadata.migrations.filter((m) => m.file !== first) });
    await commandSquash(project.config, { recordOnly: true });
    expect((await commandCheck(project.config)).errors).toEqual([]);
  });
});

describe('squash', () => {
  it('records a fix of the last recorded file, before or after the next file is added', async () => {
    await commandSquash(project.config);
    await project.write(A, 'CREATE TABLE a (id INTEGER, fixed TEXT);');
    await project.write(B, 'CREATE TABLE b (id INTEGER);');
    await commandSquash(project.config, { dryRun: true });
    expect(project.output).toContain(`Would update the checksum of: ${A}`);
    await commandSquash(project.config);
    expect((await commandCheck(project.config)).errors).toEqual([]);

    await project.write(B, 'CREATE TABLE b (id INTEGER, fixed TEXT);');
    await commandSquash(project.config);
    await project.write(C, 'CREATE TABLE c (id INTEGER);');
    expect((await commandCheck(project.config)).errors).toEqual([]);
  });

  it('does not hide a change to a file that may no longer change', async () => {
    await commandSquash(project.config);
    await project.write(B, 'CREATE TABLE b (id INTEGER);');
    await commandSquash(project.config, { recordOnly: true });
    await project.write(A, 'CREATE TABLE a (id INTEGER, changed TEXT);');
    await project.write(B, 'CREATE TABLE b (id INTEGER, changed TEXT);');
    await project.write(C, 'CREATE TABLE c (id INTEGER);');
    await commandSquash(project.config);
    const { errors } = await commandCheck(project.config);
    expect(errors).toEqual([expect.stringContaining(`"${A}"`), expect.stringContaining(`"${B}"`)]);
  });

  it('rejects an insertion before the last recorded file and changes nothing', async () => {
    await project.write(C, 'CREATE TABLE c (id INTEGER);');
    await commandSquash(project.config);
    const recorded = await loadMetadata(project.config);
    await project.write('20260302_110000__x.sql', 'CREATE TABLE x (id INTEGER);');
    await project.write('20260302_120000__y.sql', 'CREATE TABLE y (id INTEGER);');
    const before = await project.migrations();

    await expect(commandSquash(project.config)).rejects.toThrow('before the last recorded file: 20260302_120000__y.sql');
    expect(await project.migrations()).toEqual(before);
    expect(await loadMetadata(project.config)).toEqual(recorded);

    await commandSquash(project.config, { recordOnly: true });
    expect((await loadMetadata(project.config)).migrations).toHaveLength(3);
  });

  it('merges an earlier file into one dated after the last recorded file', async () => {
    await project.write(B, 'CREATE TABLE b (id INTEGER);');
    await commandSquash(project.config);
    await project.write('20260302_110000__early.sql', 'CREATE TABLE early (id INTEGER);');
    await project.write(C, 'CREATE TABLE c (id INTEGER);');
    await commandSquash(project.config);
    expect((await commandCheck(project.config)).errors).toEqual([]);
  });

  it.each([
    ['V{timestamp}__{description}.sql', 'NNNN', '', ['V0001__a.sql', 'V0002__b.sql'], 'V0002__a_and_b.sql'],
    ['{prefix}_{timestamp}__{description}.sql', 'NNNN', 'billing', ['billing_0001__a.sql', 'billing_0002__b.sql'], 'billing_0002__a_and_b.sql'],
    ['{description}.{timestamp}.sql', 'YYYYMMDD', '', ['a.20260301.sql', 'b.20260302.sql'], 'a_and_b.20260302.sql'],
  ])('names the merged file by the pattern %s', async (pattern, timestamp, prefix, [first, second], merged) => {
    await project.dispose();
    project = await SqliteProject.create({ naming: { pattern, timestamp, prefix } });
    await project.write(first, 'CREATE TABLE a (id INTEGER);');
    await project.write(second, 'CREATE TABLE b (id INTEGER);');
    await commandSquash(project.config);
    expect(await project.migrations()).toEqual([merged]);
    expect((await commandCheck(project.config)).errors).toEqual([]);
    expect((await commandApply(project.config)).applied).toEqual([merged]);
  });
});
