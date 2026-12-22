import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SqliteProject } from '../helpers/sqlite-project.js';
import type { nodeSqliteDb } from '../helpers/sqlite-project.js';
import { buildConfig } from '../../src/config.js';
import { commandApply } from '../../src/commands/apply.js';
import { commandVerify } from '../../src/commands/verify.js';

vi.mock('../../src/db.js', async (original) =>
  (await import('../helpers/sqlite-project.js')).nodeSqliteDb(original as Parameters<typeof nodeSqliteDb>[0]));

const A = '20260301_120000__a.sql';
const GROUP = '20260315_100000__rename';

let project: SqliteProject;
beforeEach(async () => { project = await SqliteProject.create(); });
afterEach(() => project.dispose());

describe('verify', () => {
  it('checks an applied file again once it has changed', async () => {
    await project.write(A, 'CREATE TABLE IF NOT EXISTS a (id INTEGER);');
    await commandApply(project.config);
    expect((await commandVerify(project.config)).files).toEqual([]);

    await project.write(A, 'CREATE TABLE IF NOT EXISTS a (id INTEGER); CREATE TABLE extra (id INTEGER);');
    expect(await commandVerify(project.config)).toMatchObject({ failed: 1, files: [{ fileName: A, passed: false }] });
  });

  it('checks every pending phase of a group, also those a later apply will run', async () => {
    await project.write(A, 'CREATE TABLE IF NOT EXISTS a (id INTEGER);');
    await commandApply(project.config);
    await project.write(`${GROUP}/1_expand.sql`, 'CREATE TABLE IF NOT EXISTS b (id INTEGER);');
    await project.write(`${GROUP}/2_backfill.sql`, 'INSERT INTO b VALUES (1);');
    await project.write(`${GROUP}/3_switch.sql`, 'CREATE VIEW IF NOT EXISTS v AS SELECT id FROM b;');
    await project.write(`${GROUP}/4_contract.sql`, 'DROP TABLE IF EXISTS a;');

    const result = await commandVerify(project.config);
    expect(result.files.map((f) => f.fileName)).toEqual(['1_expand', '3_switch', '4_contract'].map((p) => `${GROUP}/${p}.sql`));
    expect(result.failed).toBe(0);
  });

  it('still checks a failed file that later files have made uneditable', async () => {
    await project.write(A, 'BROKEN;');
    await commandApply(project.config);
    await project.write('20260302_120000__b.sql', 'CREATE TABLE IF NOT EXISTS b (id INTEGER);');
    expect((await commandVerify(project.config)).files.map((f) => f.fileName)).toEqual([A, '20260302_120000__b.sql']);
  });

  it.each([
    ['create', 'CREATE DATABASE', 'Could not create the shadow DB: ERROR 1044'],
    ['restore', 'CREATE TABLE', 'Could not restore the current DB to the shadow DB: ERROR 1044'],
  ])('fails when MySQL cannot %s the shadow database', async (_name, rejected, message) => {
    await project.write(A, 'CREATE TABLE IF NOT EXISTS a (id INT);');
    const tool = async (name: string, script: string): Promise<void> => {
      await writeFile(join(project.dir, 'bin', name), `#!/bin/sh\n${script}\n`);
      await chmod(join(project.dir, 'bin', name), 0o755);
    };
    await tool('mysql', `if grep -q '${rejected}'; then echo 'ERROR 1044' >&2; exit 1; fi`);
    await tool('mysqldump', "echo 'CREATE TABLE a (id int);'");
    const config = buildConfig({ dialect: 'mysql', migrationsDirs: ['migrations'] }, project.dir);
    await expect(commandVerify(config)).rejects.toThrow(message);
  });
});
