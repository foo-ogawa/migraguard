import { describe, it, expect, vi } from 'vitest';
import { buildConfig } from '../src/config.js';
import { executeSqlFile } from '../src/executor.js';
import { mkdir, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const hasSqlite3 = spawnSync('sqlite3', ['--version']).status === 0;

describe('executeSqlFile', () => {
  it('dispatches to sqlite3 CLI for sqlite dialect', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'mg-exec-'));
    const dbPath = join(tmpDir, 'test.db');
    const sqlPath = join(tmpDir, 'migration.sql');

    await writeFile(sqlPath, 'CREATE TABLE test_table (id INTEGER PRIMARY KEY, name TEXT);', 'utf-8');

    const config = buildConfig({
      dialect: 'sqlite',
      connection: { database: dbPath },
    }, tmpDir);

    const result = await executeSqlFile(config, sqlPath);
    expect(result.success).toBe(true);

    const verifyPath = join(tmpDir, 'verify.sql');
    await writeFile(verifyPath, "SELECT name FROM sqlite_master WHERE type='table' AND name='test_table';", 'utf-8');
    const verify = await executeSqlFile(config, verifyPath);
    expect(verify.success).toBe(true);
    expect(verify.stdout).toContain('test_table');

    await rm(tmpDir, { recursive: true, force: true });
  });

  it('sqlite3 fails with -bail on error', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'mg-exec-'));
    const dbPath = join(tmpDir, 'test.db');
    const sqlPath = join(tmpDir, 'bad.sql');

    await writeFile(sqlPath, 'THIS IS NOT SQL;', 'utf-8');

    const config = buildConfig({
      dialect: 'sqlite',
      connection: { database: dbPath },
    }, tmpDir);

    const result = await executeSqlFile(config, sqlPath);
    expect(result.success).toBe(false);

    await rm(tmpDir, { recursive: true, force: true });
  });

  it('fixes only what decides whether SQL given to mysql takes effect', async () => {
    const bin = await mkdtemp(join(tmpdir(), 'mg-exec-'));
    await writeFile(join(bin, 'mysql'), `#!/bin/sh\necho "$*"\ncat\necho "ERROR 1146 (42S02) at line 3: near 'x' at line 9" >&2\necho "ERROR 1146 (42S02) at line 2 in file: 'b.sql': no such table" >&2\nexit 1\n`, { mode: 0o755 });
    await writeFile(join(bin, 'file.sql'), '\uFEFFDELIMITER ;;\nSELECT 1;;');
    vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
    const result = await executeSqlFile(buildConfig({ dialect: 'mysql', connection: { database: 'app' } }, bin), join(bin, 'file.sql'));
    vi.unstubAllEnvs();
    const [args, ...input] = result.stdout.split('\n');
    expect(args).toContain('--database=app --batch --skip-force');
    expect(args).not.toMatch(/init-command|no-defaults/);
    expect(input).toEqual(['COMMIT; SET autocommit=1;', 'DELIMITER ;;', 'SELECT 1;;']);
    expect(result.stderr).toBe(
      "ERROR 1146 (42S02) at line 2: near 'x' at line 9\nERROR 1146 (42S02) at line 2 in file: 'b.sql': no such table\n",
    );
    await rm(bin, { recursive: true, force: true });
  });

  it.skipIf(!hasSqlite3)('keeps the sqliterc of the user out of sqlite3', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mg-exec-'));
    const sql = 'CREATE TABLE a (id INTEGER);';
    const rc = join(dir, '.config', 'sqlite3', 'sqliterc');
    await mkdir(dirname(rc), { recursive: true });
    await writeFile(rc, 'BEGIN;\n');
    await writeFile(join(dir, 'a.sql'), sql);
    const tables = (db: string) => spawnSync('sqlite3', ['-init', '/dev/null', join(dir, db), '.tables'], { encoding: 'utf-8' }).stdout.trim();

    // Such a file leaves a transaction open: sqlite3 succeeds, and the table is rolled back.
    expect(spawnSync('sqlite3', ['-init', rc, '-bail', join(dir, 'plain.db')], { input: sql }).status).toBe(0);
    expect(tables('plain.db')).toBe('');

    // sqlite3 looks for its file in these places first, where the version supports it.
    vi.stubEnv('HOME', dir);
    vi.stubEnv('XDG_CONFIG_HOME', join(dir, '.config'));
    const config = buildConfig({ dialect: 'sqlite', connection: { database: 'app.db' } }, dir);
    const result = await executeSqlFile(config, join(dir, 'a.sql'));
    vi.unstubAllEnvs();
    expect(result).toMatchObject({ success: true, stderr: '' });
    expect(tables('app.db')).toBe('a');
    await rm(dir, { recursive: true, force: true });
  });

  it('executeSqlFile returns psql dispatch for postgresql', async () => {
    const bin = await mkdtemp(join(tmpdir(), 'mg-exec-'));
    await writeFile(join(bin, 'psql'), '#!/bin/sh\necho "psql $*" >&2\nexit 3\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
    const result = await executeSqlFile(buildConfig({ dialect: 'postgresql' }, '/tmp'), 'file.sql');
    vi.unstubAllEnvs();
    expect(result).toMatchObject({ success: false, stderr: 'psql -X -v ON_ERROR_STOP=1 -f file.sql\n' });
    await rm(bin, { recursive: true, force: true });
  });
});
