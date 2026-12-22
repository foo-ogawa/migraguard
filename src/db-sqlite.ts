import type { MigraguardConfig } from './config.js';
import type { MigraguardDbAdapter, MigrationRecord, MigrationStatus, InsertRecordOptions } from './db.js';
import type { Phase } from './naming.js';
import type { MigrationClass } from './scanner.js';

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    file_name       TEXT    NOT NULL,
    checksum        TEXT    NOT NULL,
    status          TEXT    NOT NULL DEFAULT 'applied',
    applied_at      TEXT    NOT NULL DEFAULT (datetime('now')),
    resolved_at     TEXT,
    migration_class TEXT    DEFAULT 'safe',
    phase           TEXT,
    group_name      TEXT,
    tag             TEXT
);
`;

interface SqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
  pragma(pragma: string): unknown;
}

export class MigraguardDbSqlite implements MigraguardDbAdapter {
  private config: MigraguardConfig;
  private database: SqliteDatabase | null = null;
  /** Never aborts: a local file has no connection to lose. */
  readonly connectionLost: AbortSignal = new AbortController().signal;

  constructor(config: MigraguardConfig) {
    this.config = config;
  }

  async connect(): Promise<void> {
    let Database: new (filename: string) => SqliteDatabase;
    try {
      const id = 'better-sqlite3';
      const mod = await import(/* @vite-ignore */ id);
      Database = mod.default as unknown as new (filename: string) => SqliteDatabase;
    } catch {
      throw new Error(
        'better-sqlite3 is required for SQLite dialect. Install it: npm install better-sqlite3',
      );
    }
    this.database = new Database(this.config.connection.database);
    this.db().pragma('journal_mode = WAL');
  }

  async close(): Promise<void> {
    this.database?.close();
  }

  async ensureTable(): Promise<void> {
    this.db().exec(CREATE_TABLE_SQL);
    const cols = this.db().prepare(`PRAGMA table_info(schema_migrations)`).all();
    const hasTag = cols.some((c: Record<string, unknown>) => c['name'] === 'tag');
    if (!hasTag) {
      this.db().exec(`ALTER TABLE schema_migrations ADD COLUMN tag TEXT`);
    }
  }

  async acquireAdvisoryLock(): Promise<void> {
    /* SQLite uses file-level locking; no advisory lock needed */
  }

  async releaseAdvisoryLock(): Promise<void> {
    /* no-op */
  }

  async getAllRecords(): Promise<MigrationRecord[]> {
    const rows = this.db().prepare(
      `SELECT * FROM schema_migrations
       ORDER BY applied_at ASC, id ASC`,
    ).all();
    return rows.map(mapRow);
  }

  async getRecordsForFile(fileName: string): Promise<MigrationRecord[]> {
    const rows = this.db().prepare(
      `SELECT * FROM schema_migrations
       WHERE file_name = ?
       ORDER BY applied_at ASC, id ASC`,
    ).all(fileName);
    return rows.map(mapRow);
  }

  async insertRecord(
    fileName: string,
    checksum: string,
    status: MigrationStatus,
    options?: InsertRecordOptions,
  ): Promise<void> {
    const migrationClass = options?.migrationClass ?? 'safe';
    const phase = options?.phase ?? null;
    const groupName = options?.groupName ?? null;
    const tag = options?.tag ?? null;

    if (status === 'skipped') {
      this.db().prepare(
        `INSERT INTO schema_migrations (file_name, checksum, status, resolved_at, migration_class, phase, group_name, tag)
         VALUES (?, ?, ?, datetime('now'), ?, ?, ?, ?)`,
      ).run(fileName, checksum, status, migrationClass, phase, groupName, tag);
    } else {
      this.db().prepare(
        `INSERT INTO schema_migrations (file_name, checksum, status, migration_class, phase, group_name, tag)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(fileName, checksum, status, migrationClass, phase, groupName, tag);
    }
  }

  private db(): SqliteDatabase {
    if (!this.database) throw new Error('Not connected');
    return this.database;
  }
}

/** datetime('now') writes UTC without saying so: `YYYY-MM-DD HH:MM:SS`. */
function parseUtc(value: string): Date {
  return new Date(`${value.replace(' ', 'T')}Z`);
}

function mapRow(row: Record<string, unknown>): MigrationRecord {
  return {
    fileName: row['file_name'] as string,
    checksum: row['checksum'] as string,
    status: row['status'] as MigrationStatus,
    appliedAt: parseUtc(row['applied_at'] as string),
    resolvedAt: row['resolved_at'] ? parseUtc(row['resolved_at'] as string) : null,
    migrationClass: (row['migration_class'] as MigrationClass | undefined) ?? 'safe',
    phase: (row['phase'] as Phase | null) ?? null,
    groupName: (row['group_name'] as string | null) ?? null,
    tag: (row['tag'] as string | null) ?? null,
  };
}
