import { describe, it, expect, vi } from 'vitest';
import { buildConfig } from '../src/config.js';
import { executeSqlFile } from '../src/executor.js';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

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

  it('executeSqlFile returns psql dispatch for postgresql', async () => {
    const bin = await mkdtemp(join(tmpdir(), 'mg-exec-'));
    await writeFile(join(bin, 'psql'), '#!/bin/sh\necho "psql $*" >&2\nexit 3\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
    const result = await executeSqlFile(buildConfig({ dialect: 'postgresql' }, '/tmp'), 'file.sql');
    vi.unstubAllEnvs();
    expect(result).toMatchObject({ success: false, stderr: 'psql -v ON_ERROR_STOP=1 -f file.sql\n' });
    await rm(bin, { recursive: true, force: true });
  });
});
