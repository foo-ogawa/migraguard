import { isStartFailure, runCapturing } from './exec.js';
import type { CommandResult } from './exec.js';
import type { ConnectionConfig, MigraguardConfig } from './config.js';

export type PsqlResult = CommandResult;

/**
 * Environment for psql and pg_dump. The connection is always the configured one:
 * libpq prefers PGSERVICE and PGHOSTADDR to the variables set here, while the
 * driver that writes schema_migrations does not read them.
 */
export function pgEnv(connection: ConnectionConfig, database = connection.database): Record<string, string> {
  const env: Record<string, string> = { ...process.env as Record<string, string> };
  delete env['PGSERVICE'];
  delete env['PGHOSTADDR'];
  env['PGHOST'] = connection.host;
  env['PGPORT'] = String(connection.port);
  env['PGDATABASE'] = database;
  env['PGUSER'] = connection.user;
  if (connection.password) {
    env['PGPASSWORD'] = connection.password;
  }
  return env;
}

/** Runs a file as it stands: `-X` keeps the settings of the user's psqlrc, such as AUTOCOMMIT, out of it. */
export async function executePsqlFile(
  config: MigraguardConfig,
  filePath: string,
  options?: { interrupt?: AbortSignal; env?: Record<string, string> },
): Promise<PsqlResult> {
  try {
    const { stdout, stderr } = await runCapturing(
      'psql',
      ['-X', '-v', 'ON_ERROR_STOP=1', '-f', filePath],
      { ...pgEnv(config.connection), ...options?.env },
      options?.interrupt,
    );
    return { success: true, stdout, stderr };
  } catch (err: unknown) {
    if (isStartFailure(err)) throw err;
    const execErr = err as { stdout?: string; stderr?: string };
    return {
      success: false,
      stdout: execErr.stdout ?? '',
      stderr: execErr.stderr ?? '',
    };
  }
}

export async function isPsqlAvailable(): Promise<boolean> {
  try {
    await runCapturing('psql', ['--version']);
    return true;
  } catch {
    return false;
  }
}
