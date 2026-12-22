import { readFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import type { MigraguardConfig } from './config.js';
import { isStartFailure, runWithStdin } from './exec.js';
import type { CommandResult } from './exec.js';
import { executePsqlFile } from './psql.js';

export type SqlExecResult = CommandResult;

export interface ExecuteOptions {
  /** Aborts when the connection holding the apply lock is lost; the running SQL is then cancelled. */
  connectionLost?: AbortSignal;
}

/**
 * Runs a SQL file with the native CLI. SQL that fails is reported in the result.
 * It throws when nothing can be said about the SQL: the CLI could not be started,
 * or the lock was lost while it ran.
 */
export async function executeSqlFile(
  config: MigraguardConfig,
  filePath: string,
  options?: ExecuteOptions,
): Promise<SqlExecResult> {
  return guarded(filePath, options, async (interrupt) => {
    switch (config.dialect) {
      case 'mysql':
        return runMysql(config, await readFile(filePath, 'utf-8'), { database: config.connection.database, interrupt });
      case 'sqlite':
        return runSqlite(config, await readFile(filePath, 'utf-8'), interrupt);
      default:
        return executePsqlFile(config, filePath, { interrupt });
    }
  });
}

/**
 * Creates the objects of a schema dump in an empty database. The dump has been
 * stripped of the session settings its tool writes for a restore, so they are given
 * here. Nothing that exists is dropped: a database that already holds one of the
 * objects makes the restore fail.
 */
export async function restoreSchemaFile(
  config: MigraguardConfig,
  filePath: string,
  options?: ExecuteOptions,
): Promise<SqlExecResult> {
  return guarded(filePath, options, async (interrupt) => {
    switch (config.dialect) {
      case 'mysql': {
        const schema = withoutInitialDrops(await readFile(filePath, 'utf-8'));
        return runMysql(
          config, schema, { database: config.connection.database, settings: 'FOREIGN_KEY_CHECKS=0', interrupt },
        );
      }
      case 'sqlite': {
        // sqlite_sequence, sqlite_stat1 and the like: SQLite creates them itself and rejects this statement.
        const schema = (await readFile(filePath, 'utf-8')).replace(/^CREATE TABLE sqlite_\w+\(.*\);$/gm, '');
        return runSqlite(config, schema, interrupt);
      }
      default: {
        const pgOptions = `${process.env['PGOPTIONS'] ?? ''} -c check_function_bodies=off`.trim();
        return executePsqlFile(config, filePath, { interrupt, env: { PGOPTIONS: pgOptions } });
      }
    }
  });
}

/**
 * Either the block between two DELIMITER lines, which holds the body of a trigger, or a
 * DROP TABLE or DROP VIEW that begins a line, however mysqldump or a person wrote it.
 */
const BODY_OR_DROP =
  /^DELIMITER[ \t]+(?!;[ \t]*$)[\s\S]*?^DELIMITER[ \t]+;[ \t]*$|^[ \t]*(?:\/\*!\d+\s+)?DROP\s+(TABLE|VIEW)\s+(?:IF\s+EXISTS\s+)?([^;]*?)\s*(?:\*\/)?\s*;/gim;

/**
 * mysqldump drops every object before creating it. A view is created twice — a
 * placeholder first, for the views that read it — so only its first drop goes.
 */
export function withoutInitialDrops(schema: string): string {
  const seenViews = new Set<string>();
  return schema.replace(BODY_OR_DROP, (text: string, kind: string | undefined, name: string) => {
    if (!kind) return text;
    if (kind.toUpperCase() === 'VIEW') {
      if (seenViews.has(name)) return text;
      seenViews.add(name);
    }
    return '';
  });
}

async function guarded(
  filePath: string,
  options: ExecuteOptions | undefined,
  run: (interrupt: AbortSignal | undefined) => Promise<SqlExecResult>,
): Promise<SqlExecResult> {
  const lost = options?.connectionLost;
  if (lost?.aborted) {
    throw new Error(
      `The connection holding the apply lock was lost, so ${filePath} was not run. Run the command again.`,
      { cause: lost.reason },
    );
  }
  const result = await run(lost).catch((err: unknown) => {
    if (!isStartFailure(err)) throw err;
    throw new Error(
      `Could not run ${filePath}: ${(err as Error).message}. ` +
      'Install the database CLI (psql, mysql or sqlite3) or add it to PATH. Nothing was recorded.',
      { cause: err },
    );
  });
  if (lost?.aborted) {
    throw new Error(
      `The connection holding the apply lock was lost while ${filePath} was running. ` +
      'The running statement was cancelled and nothing was recorded for the file. ' +
      'Check what the file changed in the database, then run the command again.',
      { cause: lost.reason },
    );
  }
  return result;
}

/** Connection arguments shared by mysql and mysqldump. */
export function mysqlArgs(config: MigraguardConfig): string[] {
  const { host, port, user } = config.connection;
  return [`--host=${host}`, `--port=${port}`, `--user=${user}`];
}

export function mysqlEnv(config: MigraguardConfig): Record<string, string> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  if (config.connection.password) {
    env['MYSQL_PWD'] = config.connection.password;
  }
  return env;
}

/**
 * Runs SQL with the mysql client. Its option files are read, for they may hold what the
 * connection needs, such as TLS settings or the character set. Only what decides whether the
 * SQL takes effect is fixed: autocommit and an open transaction, which `init-command` can turn
 * off or leave behind, and `force`, which hides failures.
 */
export async function runMysql(
  config: MigraguardConfig,
  sql: string,
  options?: { database?: string; settings?: string; interrupt?: AbortSignal },
): Promise<SqlExecResult> {
  const args = [
    ...mysqlArgs(config),
    ...(options?.database ? [`--database=${options.database}`] : []),
    '--batch', '--skip-force',
  ];
  // On a line of its own, since DELIMITER is only recognized at the start of a line. The client
  // skips a byte order mark only there, too.
  const settings = ['autocommit=1', ...(options?.settings ? [options.settings] : [])].join(', ');
  const input = `COMMIT; SET ${settings};\n${sql.replace(/^\uFEFF/, '')}`;
  const result = await runWithStdin('mysql', args, input, mysqlEnv(config), options?.interrupt);
  return { ...result, stderr: withoutFirstLine(result.stderr) };
}

/**
 * Gives the line numbers of mysql errors as they are in the file, without the line put before
 * it. An error in a file read by `source` says `at line 2 in file: ...` and is right already.
 */
function withoutFirstLine(stderr: string): string {
  return stderr.replace(/^(ERROR(?: \d+ \(\w+\))? at line )(\d+)(?=:)/gm, (_, prefix: string, line: string) => `${prefix}${Number(line) - 1}`);
}

/** Runs SQL with the sqlite3 command; `-init` keeps the commands of the user's sqliterc out of it. */
function runSqlite(config: MigraguardConfig, sql: string, interrupt?: AbortSignal): Promise<SqlExecResult> {
  const args = ['-init', devNull, '-bail', config.connection.database];
  return runWithStdin('sqlite3', args, sql, undefined, interrupt);
}
