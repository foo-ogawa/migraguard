import { randomBytes } from 'node:crypto';
import { writeFile, unlink, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import type { MigraguardConfig, ConnectionConfig } from '../config.js';
import { scanMigrations } from '../scanner.js';
import type { MigrationFile } from '../scanner.js';
import { checksumFile } from '../checksum.js';
import { executeSqlFile, mysqlArgs, mysqlEnv, runMysql } from '../executor.js';
import { runCapturing } from '../exec.js';
import { decideFileAction } from '../file-action.js';
import { loadMetadata, resolveEditability } from '../metadata.js';
import { executePsqlFile, pgEnv } from '../psql.js';
import { dumpSchema } from '../dumper.js';
import { createDb, safeGetAllRecords } from '../db.js';
import { writeJson, style } from '../output.js';
import type { OutputFormat } from '../output.js';

const { Client } = pg;

export interface VerifyOptions {
  all?: boolean;
  format?: OutputFormat;
}

export interface VerifyFileResult {
  fileName: string;
  passed: boolean;
  firstApplyError?: string;
  secondApplyError?: string;
  schemaDrift?: boolean;
}

export interface VerifyResult {
  files: VerifyFileResult[];
  passed: number;
  failed: number;
  shadowDbName: string;
}

function shadowId(): string {
  return randomBytes(4).toString('hex');
}

/* ---------- PostgreSQL shadow helpers ---------- */

async function createPgShadow(conn: ConnectionConfig, dbName: string): Promise<void> {
  const client = new Client({
    host: conn.host, port: conn.port, database: 'postgres',
    user: conn.user, password: conn.password,
    connectionTimeoutMillis: 10_000,
  });
  await client.connect();
  await client.query('SET statement_timeout = 30000');
  try { await client.query(`CREATE DATABASE "${dbName}"`); } finally { await client.end(); }
}

async function dropPgShadow(conn: ConnectionConfig, dbName: string): Promise<void> {
  const client = new Client({
    host: conn.host, port: conn.port, database: 'postgres',
    user: conn.user, password: conn.password,
    connectionTimeoutMillis: 10_000,
  });
  await client.connect();
  await client.query('SET statement_timeout = 30000');
  try { await client.query(`DROP DATABASE IF EXISTS "${dbName}"`); } finally { await client.end(); }
}

async function dumpPgSourceToShadow(config: MigraguardConfig, shadowName: string): Promise<void> {
  const conn = config.connection;
  const pgDumpCmd = config.dump.pgDumpCommand;

  let dumpOutput: string;
  if (pgDumpCmd && pgDumpCmd.length > 0) {
    const [cmd, ...baseArgs] = pgDumpCmd;
    const { stdout } = await runCapturing(cmd, [...baseArgs, '--no-owner', '--no-privileges']);
    dumpOutput = stdout;
  } else {
    const { stdout } = await runCapturing('pg_dump', ['--no-owner', '--no-privileges'], pgEnv(conn));
    dumpOutput = stdout;
  }

  const tmpFile = join(tmpdir(), `migraguard-dump-${randomBytes(4).toString('hex')}.sql`);
  await writeFile(tmpFile, dumpOutput, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
  try {
    const { success, stderr } = await executePsqlFile(buildShadowConfig(config, shadowName), tmpFile);
    if (!success) throw new Error(`Could not restore the current DB to the shadow DB: ${stderr.trim()}`);
  } finally {
    await unlink(tmpFile).catch(() => {});
  }
}

/* ---------- MySQL shadow helpers ---------- */

async function runOnShadow(config: MigraguardConfig, sql: string, purpose: string, database?: string): Promise<void> {
  const { success, stderr } = await runMysql(config, sql, { database });
  if (!success) throw new Error(`Could not ${purpose}: ${stderr.trim()}`);
}

function quoteMysqlName(name: string): string {
  return `\`${name.replace(/`/g, '``')}\``;
}

async function createMysqlShadow(config: MigraguardConfig, dbName: string): Promise<void> {
  await runOnShadow(config, `CREATE DATABASE ${quoteMysqlName(dbName)};`, 'create the shadow DB');
}

async function dropMysqlShadow(config: MigraguardConfig, dbName: string): Promise<void> {
  await runOnShadow(config, `DROP DATABASE IF EXISTS ${quoteMysqlName(dbName)};`, 'drop the shadow DB');
}

async function dumpMysqlSourceToShadow(config: MigraguardConfig, shadowName: string): Promise<void> {
  const { stdout } = await runCapturing(
    'mysqldump', [...mysqlArgs(config), config.connection.database], mysqlEnv(config),
  );
  await runOnShadow(config, stdout, 'restore the current DB to the shadow DB', shadowName);
}

/* ---------- SQLite shadow helpers ---------- */

async function dumpSqliteSourceToShadow(config: MigraguardConfig, shadowPath: string): Promise<void> {
  await copyFile(config.connection.database, shadowPath);
}

async function dropSqliteShadow(shadowPath: string): Promise<void> {
  await unlink(shadowPath).catch(() => {});
  await unlink(shadowPath + '-wal').catch(() => {});
  await unlink(shadowPath + '-shm').catch(() => {});
}

/* ---------- Dialect dispatcher ---------- */

function shadowName(config: MigraguardConfig, id: string): string {
  if (config.dialect === 'sqlite') {
    return join(tmpdir(), `migraguard_shadow_${id}.sqlite3`);
  }
  return `migraguard_shadow_${id}`;
}

async function createShadow(config: MigraguardConfig, name: string): Promise<void> {
  switch (config.dialect) {
    case 'mysql': return createMysqlShadow(config, name);
    case 'sqlite': return; // created on first access
    default: return createPgShadow(config.connection, name);
  }
}

async function dropShadow(config: MigraguardConfig, name: string): Promise<void> {
  switch (config.dialect) {
    case 'mysql': return dropMysqlShadow(config, name);
    case 'sqlite': return dropSqliteShadow(name);
    default: return dropPgShadow(config.connection, name);
  }
}

async function cloneSourceToShadow(config: MigraguardConfig, name: string): Promise<void> {
  switch (config.dialect) {
    case 'mysql': return dumpMysqlSourceToShadow(config, name);
    case 'sqlite': return dumpSqliteSourceToShadow(config, name);
    default: return dumpPgSourceToShadow(config, name);
  }
}

function buildShadowConfig(config: MigraguardConfig, name: string): MigraguardConfig {
  return {
    ...config,
    connection: { ...config.connection, database: name },
    dump: { ...config.dump, pgDumpCommand: undefined },
  };
}

function buildShadowDumpConfig(config: MigraguardConfig, name: string): MigraguardConfig {
  if (config.dialect !== 'postgresql') {
    return buildShadowConfig(config, name);
  }
  const basePgDumpCmd = config.dump.pgDumpCommand;
  let pgDumpCommand: string[] | undefined;
  if (basePgDumpCmd && basePgDumpCmd.length > 0) {
    pgDumpCommand = [...basePgDumpCmd];
    const dbFlagIdx = pgDumpCommand.indexOf('-d');
    if (dbFlagIdx >= 0 && dbFlagIdx + 1 < pgDumpCommand.length) {
      pgDumpCommand[dbFlagIdx + 1] = name;
    } else {
      pgDumpCommand.push('-d', name);
    }
  }
  return {
    ...config,
    connection: { ...config.connection, database: name },
    dump: { ...config.dump, pgDumpCommand },
  };
}

/* ---------- Core verify logic ---------- */

/**
 * The files whose own records and content call for running them. Phases that wait for an
 * earlier one and files blocked by an open group are included: they run in a later apply.
 */
async function findPendingFiles(config: MigraguardConfig, files: MigrationFile[]): Promise<MigrationFile[]> {
  const db = createDb(config);
  try {
    await db.connect();
    const records = await safeGetAllRecords(db);
    const { editable } = await resolveEditability(config, await loadMetadata(config), files);
    const pending: MigrationFile[] = [];
    for (const file of files) {
      const action = decideFileAction(
        records.filter((r) => r.fileName === file.fileName),
        await checksumFile(file.filePath, config.dialect),
        editable.has(file.fileName),
      );
      if (['apply', 'retry', 'reapply', 'unresolved'].includes(action)) pending.push(file);
    }
    return pending;
  } finally {
    await db.close();
  }
}

async function verifyFile(
  file: { fileName: string; filePath: string },
  sConfig: MigraguardConfig,
  sDumpConfig: MigraguardConfig,
): Promise<VerifyFileResult> {
  const firstApply = await executeSqlFile(sConfig, file.filePath);
  if (!firstApply.success) {
    return { fileName: file.fileName, passed: false, firstApplyError: firstApply.stderr.trim() };
  }

  const snapshot1 = await dumpSchema(sDumpConfig);

  const secondApply = await executeSqlFile(sConfig, file.filePath);
  if (!secondApply.success) {
    return { fileName: file.fileName, passed: false, secondApplyError: secondApply.stderr.trim() };
  }

  const snapshot2 = await dumpSchema(sDumpConfig);
  const drift = snapshot1 !== snapshot2;
  return { fileName: file.fileName, passed: !drift, schemaDrift: drift || undefined };
}

export async function commandVerify(
  config: MigraguardConfig,
  options?: VerifyOptions,
): Promise<VerifyResult> {
  const allMode = options?.all ?? false;
  const json = options?.format === 'json';
  // Progress lines go to stderr in json format so that stdout carries the result document only.
  const log = json ? console.error : console.log;
  const id = shadowId();
  const name = shadowName(config, id);
  const files = await scanMigrations(config);
  const results: VerifyFileResult[] = [];

  if (files.length === 0) {
    log(style.yellow('No migration files to verify.'));
  } else {
    log(style.bold(`\nVerifying idempotency using shadow DB: ${name}`));
    if (allMode) {
      log(style.gray('  Mode: --all (verify all migrations from scratch)\n'));
    } else {
      log(style.gray('  Mode: incremental (restore current DB, verify pending)\n'));
    }

    await createShadow(config, name);
    try {
      const sConfig = buildShadowConfig(config, name);
      const sDumpConfig = buildShadowDumpConfig(config, name);

      const verifiableFiles = files.filter((f) => f.phase !== 'backfill');

      if (allMode) {
        for (const file of verifiableFiles) {
          const r = await verifyFile(file, sConfig, sDumpConfig);
          results.push(r);
          printVerifyFileResult(log, r);
        }
      } else {
        log(style.blue('  Restoring current DB schema to shadow...'));
        await cloneSourceToShadow(config, name);
        log(style.green('  ✓ Schema restored.\n'));

        const pendingFiles = (await findPendingFiles(config, files)).filter((f) => f.phase !== 'backfill');

        if (pendingFiles.length === 0) {
          log(style.green('  All migrations already applied. Nothing to verify.'));
        } else {
          log(style.gray(`  ${pendingFiles.length} pending to verify\n`));
          for (const file of pendingFiles) {
            const r = await verifyFile(file, sConfig, sDumpConfig);
            results.push(r);
            printVerifyFileResult(log, r);
          }
        }
      }
    } finally {
      await dropShadow(config, name);
      log(style.gray(`\n  Shadow DB "${name}" dropped.`));
    }
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;

  log('');
  if (failed === 0 && results.length > 0) {
    log(style.green(`✓ All ${passed} migration(s) are idempotent.`));
  } else if (failed > 0) {
    log(style.red(`✗ ${failed}/${results.length} migration(s) failed idempotency check.`));
  }

  const result: VerifyResult = { files: results, passed, failed, shadowDbName: name };
  if (json) writeJson(result);
  return result;
}

function printVerifyFileResult(log: (message: string) => void, r: VerifyFileResult): void {
  if (r.passed) {
    log(style.green(`  ✓ ${r.fileName}`));
  } else {
    log(style.red(`  ✗ ${r.fileName}`));
    if (r.firstApplyError) log(style.red(`      1st apply error: ${r.firstApplyError}`));
    if (r.secondApplyError) log(style.red(`      2nd apply error: ${r.secondApplyError}`));
    if (r.schemaDrift) log(style.red(`      Schema changed between 1st and 2nd apply`));
  }
}
