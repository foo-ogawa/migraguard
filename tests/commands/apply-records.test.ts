import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SqliteProject } from '../helpers/sqlite-project.js';
import type { nodeSqliteDb } from '../helpers/sqlite-project.js';
import { buildConfig } from '../../src/config.js';
import { runWithStdin } from '../../src/exec.js';
import { executeSqlFile } from '../../src/executor.js';
import { commandApply } from '../../src/commands/apply.js';
import { commandLint } from '../../src/commands/lint.js';

vi.mock('../../src/db.js', async (original) =>
  (await import('../helpers/sqlite-project.js')).nodeSqliteDb(original as Parameters<typeof nodeSqliteDb>[0]));

const A = '20260301_120000__a.sql';

let project: SqliteProject;
beforeEach(async () => { project = await SqliteProject.create({ migrationsDirs: ['migrations', 'billing'] }); });
afterEach(() => project.dispose());

describe('what apply records', () => {
  it('records nothing and says why when the database CLI cannot be started', async () => {
    await project.write(A, 'CREATE TABLE a (id INTEGER);');
    process.env['PATH'] = '/nonexistent';

    await expect(commandApply(project.config)).rejects.toThrow(/spawn sqlite3 ENOENT.*Nothing was recorded/s);
    expect(project.records()).toEqual([]);
  });

  it('records a file whose SQL fails, and shows the reason on every kind of run', async () => {
    await project.write(A, 'CREATE TABLE a (id INTEGER); BROKEN;');
    expect((await commandApply(project.config)).failed).toBe(A);
    project.logged.length = 0;
    expect((await commandApply(project.config)).failed).toBe(A);
    expect(project.output).toContain('retry failed');
    expect(project.output).toContain('already exists');
    expect(project.records()).toEqual([`${A} failed`, `${A} failed`]);
  });

  it('rejects files of the same name in two directories', async () => {
    await project.write(A, 'CREATE TABLE a (id INTEGER);');
    await project.write(A, 'CREATE TABLE b (id INTEGER);', 'billing');

    await expect(commandApply(project.config)).rejects.toThrow(`billing/${A}: migrations has a file of the same name`);
    expect(project.tables()).toEqual([]);
  });

  it('applies files of different names from several directories', async () => {
    await project.write(A, 'CREATE TABLE a (id INTEGER);');
    await project.write('20260301_130000__b.sql', 'CREATE TABLE b (id INTEGER);', 'billing');
    expect((await commandApply(project.config)).applied).toEqual([A, '20260301_130000__b.sql']);
    expect(project.tables()).toEqual(['a', 'b', 'schema_migrations']);
  });
});

describe('the connection given to psql', () => {
  it('is the configured one, whatever libpq service the environment names', async () => {
    const tool = join(project.dir, 'bin', 'psql');
    await writeFile(tool, '#!/bin/sh\nenv | grep "^PG" | sort\n');
    await chmod(tool, 0o755);
    vi.stubEnv('PGSERVICE', 'production');
    vi.stubEnv('PGHOSTADDR', '192.0.2.1');
    const config = buildConfig({ connection: { host: 'db.example', database: 'app' } }, project.dir);

    const { stdout } = await executeSqlFile(config, 'x.sql');
    vi.unstubAllEnvs();

    expect(stdout).toContain('PGHOST=db.example');
    expect(stdout).toContain('PGDATABASE=app');
    expect(stdout).not.toMatch(/PGSERVICE|PGHOSTADDR/);
  });
});

describe('losing the connection that holds the lock', () => {
  const lost = () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('terminated')), 300);
    return controller.signal;
  };

  it('interrupts the running command, so that it cancels its statement', async () => {
    const script = "process.on('SIGINT', () => { console.log('cancelled'); process.exit(3); }); setInterval(() => {}, 1000);";
    const result = await runWithStdin('node', ['-e', script], '', undefined, lost());
    expect(result).toMatchObject({ success: false, stdout: 'cancelled\n' });
  });

  it('is reported instead of a result', async () => {
    const tool = join(project.dir, 'bin', 'psql');
    await writeFile(tool, '#!/bin/sh\nexec sleep 30\n');
    await chmod(tool, 0o755);
    const config = buildConfig({}, project.dir);
    await expect(executeSqlFile(config, 'x.sql', { connectionLost: lost() }))
      .rejects.toThrow(/lock was lost while x\.sql was running.*nothing was recorded/s);
  });
});

describe('a lock that is already lost', () => {
  it('keeps the next file from being run', async () => {
    const config = buildConfig({}, project.dir);
    process.env['PATH'] = '/nonexistent';
    await expect(executeSqlFile(config, 'x.sql', { connectionLost: AbortSignal.abort() }))
      .rejects.toThrow('was lost, so x.sql was not run');
  });
});

describe('a file that ends inside a transaction', () => {
  const lint = async (dialect: 'postgresql' | 'mysql', sql: string) => {
    await project.write(A, sql);
    const config = { ...buildConfig({ dialect, migrationsDirs: ['migrations'] }, project.dir) };
    const { violations } = await commandLint(config);
    return violations.map((v) => v.rule).filter((r) => r === 'ban-unterminated-transaction');
  };

  it.each([
    ['postgresql', 'BEGIN; SELECT 1;'],
    ['postgresql', 'START TRANSACTION; SELECT 1;'],
    ['postgresql', 'BEGIN; SELECT 1; COMMIT AND CHAIN;'],
    ['postgresql', 'BEGIN; SAVEPOINT a; ROLLBACK TO a;'],
    ['mysql', 'START TRANSACTION; UPDATE a SET b = 1 WHERE b = 2;'],
  ] as const)('fails lint: %s %s', async (dialect, sql) => {
    expect(await lint(dialect, sql)).toEqual(['ban-unterminated-transaction']);
  });

  it.each([
    ['postgresql', 'BEGIN; SELECT 1; COMMIT;'],
    ['postgresql', 'BEGIN; SELECT 1; END;'],
    ['postgresql', 'START TRANSACTION; SELECT 1; ROLLBACK;'],
    ['postgresql', "BEGIN; SELECT 1; PREPARE TRANSACTION 'x';"],
    ['postgresql', 'SELECT 1;'],
    ['mysql', 'START TRANSACTION; UPDATE a SET b = 1 WHERE b = 2; COMMIT;'],
    ['mysql', 'BEGIN; CREATE TABLE IF NOT EXISTS t (id INT);'],
  ] as const)('passes a closed one: %s %s', async (dialect, sql) => {
    expect(await lint(dialect, sql)).toEqual([]);
  });
});
