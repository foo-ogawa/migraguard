import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { vi } from 'vitest';
import { buildConfig } from '../../src/config.js';
import type { MigraguardConfig, RawConfig } from '../../src/config.js';
import type * as Db from '../../src/db.js';

/**
 * Factory for `vi.mock('.../src/db.js')`: the commands run against a real SQLite file, with
 * Node's own driver in place of the optional better-sqlite3 package.
 */
export async function nodeSqliteDb(importOriginal: () => Promise<typeof Db>): Promise<typeof Db> {
  const { MigraguardDbSqlite } = await import('../../src/db-sqlite.js');
  class NodeSqliteDb extends MigraguardDbSqlite {
    constructor(private readonly target: MigraguardConfig) { super(target); }
    override async connect(): Promise<void> {
      Object.assign(this, { database: new DatabaseSync(this.target.connection.database) });
    }
  }
  return { ...await importOriginal(), createDb: (config: MigraguardConfig) => new NodeSqliteDb(config) };
}

/** Stands in for the sqlite3 command where it is not installed: `-bail <db>` with SQL on stdin, and `<db> .schema`. */
const SQLITE3_CLI = `
const { DatabaseSync } = require('node:sqlite');
const args = process.argv.slice(2).filter((a, i, all) => a !== '-bail' && a !== '-init' && all[i - 1] !== '-init');
const db = new DatabaseSync(args[0]);
if (args[1] === '.schema') {
  for (const { sql } of db.prepare('SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid').all()) {
    console.log(sql + ';');
  }
} else {
  try {
    db.exec(require('node:fs').readFileSync(0, 'utf-8'));
  } catch (err) {
    console.error('Error: ' + err.message);
    process.exitCode = 1;
  }
}
`;

/** A project directory with a SQLite database and a `sqlite3` command on PATH. */
export class SqliteProject {
  readonly logged: string[] = [];
  private constructor(readonly dir: string, readonly config: MigraguardConfig, private readonly path: string | undefined) {}

  static async create(raw: RawConfig = {}): Promise<SqliteProject> {
    const dir = await mkdtemp(join(tmpdir(), 'migraguard-project-'));
    const config = buildConfig(
      { dialect: 'sqlite', migrationsDirs: ['migrations'], schemaFile: 'schema.sql', metadataFile: 'metadata.json', connection: { database: join(dir, 'app.sqlite3') }, ...raw },
      dir,
    );
    await mkdir(join(dir, 'migrations'));
    const path = process.env['PATH'];
    await mkdir(join(dir, 'bin'));
    if (spawnSync('sqlite3', ['--version']).status !== 0) {
      await writeFile(join(dir, 'bin', 'sqlite3.cjs'), SQLITE3_CLI);
      await writeFile(join(dir, 'bin', 'sqlite3'), '#!/bin/sh\nexec node --no-warnings "$0.cjs" "$@"\n');
      await chmod(join(dir, 'bin', 'sqlite3'), 0o755);
    }
    process.env['PATH'] = `${join(dir, 'bin')}:${path}`;
    const project = new SqliteProject(dir, config, path);
    const capture = (...args: unknown[]): void => { project.logged.push(args.join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    return project;
  }

  async dispose(): Promise<void> {
    vi.restoreAllMocks();
    process.env['PATH'] = this.path;
    await rm(this.dir, { recursive: true, force: true });
  }

  async write(fileName: string, sql: string, dir = 'migrations'): Promise<void> {
    const path = join(this.dir, dir, fileName);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, sql);
  }

  read(path: string): Promise<string> {
    return readFile(join(this.dir, path), 'utf-8');
  }

  async migrations(): Promise<string[]> {
    const entries = await readdir(join(this.dir, 'migrations'), { recursive: true, withFileTypes: true });
    return entries.filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name).slice(join(this.dir, 'migrations').length + 1)).sort();
  }

  /** The same project pointed at another, initially empty, database. */
  withDatabase(name: string): MigraguardConfig {
    return { ...this.config, connection: { ...this.config.connection, database: join(this.dir, name) } };
  }

  query(sql: string, config = this.config): Array<Record<string, unknown>> {
    const db = new DatabaseSync(config.connection.database);
    try {
      return db.prepare(sql).all().map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  }

  tables(config = this.config): unknown[] {
    return this.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name", config)
      .map((r) => r['name']);
  }

  records(config = this.config): unknown[] {
    return this.query('SELECT file_name, status FROM schema_migrations ORDER BY id', config)
      .map((r) => `${r['file_name']} ${r['status']}`);
  }

  get output(): string {
    return this.logged.join('\n');
  }
}
