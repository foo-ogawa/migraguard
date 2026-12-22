import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { existsSync } from 'node:fs';

export const CONFIG_FILE_NAME = 'migraguard.config.json';

export interface NamingConfig {
  pattern: string;
  timestamp: string;
  prefix: string;
  sortKey: string;
}

export interface ConnectionConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password?: string;
}

export interface DumpConfig {
  normalize: boolean;
  excludeOwners: boolean;
  excludePrivileges: boolean;
  pgDumpCommand?: string[];
}

export type Dialect = 'postgresql' | 'mysql' | 'sqlite';

export type RuleSeverity = 'error' | 'warn' | 'off';

export interface LintConfig {
  rules: Record<string, RuleSeverity>;
  customRulesDir?: string;
}

export interface MigraguardConfig {
  configDir: string;
  dialect: Dialect;
  model?: 'dag';
  dependencies?: Record<string, string[]>;
  migrationsDirs: string[];
  schemaFile: string;
  metadataFile: string;
  naming: NamingConfig;
  connection: ConnectionConfig;
  dump: DumpConfig;
  lint: LintConfig;
}

const DEFAULT_NAMING: NamingConfig = {
  pattern: '{timestamp}__{description}.sql',
  timestamp: 'YYYYMMDD_HHMMSS',
  prefix: '',
  sortKey: 'timestamp',
};

function getDefaultConnection(dialect: Dialect): ConnectionConfig {
  switch (dialect) {
    case 'mysql':
      return { host: 'localhost', port: 3306, database: 'mysql', user: 'root' };
    case 'sqlite':
      return { host: '', port: 0, database: './database.sqlite3', user: '' };
    default:
      return { host: 'localhost', port: 5432, database: 'postgres', user: 'postgres' };
  }
}

const DEFAULT_DUMP: DumpConfig = {
  normalize: true,
  excludeOwners: true,
  excludePrivileges: true,
};

const DEFAULT_PG_LINT_RULES: Record<string, RuleSeverity> = {
  'require-concurrent-index': 'error',
  'require-if-not-exists': 'error',
  'require-lock-timeout': 'error',
  'ban-concurrent-index-in-transaction': 'error',
  'ban-unterminated-transaction': 'error',
  'adding-not-nullable-field': 'error',
  'constraint-missing-not-valid': 'error',
  'require-analyze-after-index': 'error',
  'require-create-or-replace-view': 'error',
  'ban-drop-cascade': 'error',
  'require-statement-timeout': 'error',
  'require-reset-timeouts': 'error',
  'ban-truncate': 'error',
  'ban-update-without-where': 'error',
  'ban-delete-without-where': 'error',
  'ban-drop-column': 'error',
  'ban-alter-column-type': 'error',
  'require-drop-index-concurrently': 'error',
  'require-unique-via-concurrent-index': 'error',
  'ban-validate-constraint-same-file': 'error',
  'ban-bare-analyze': 'error',
  'require-if-not-exists-materialized-view': 'error',
  'ban-refresh-materialized-view-in-migration': 'error',
  'ban-select-star-in-view': 'error',
  'ban-unstable-list-predicate': 'error',
  'ban-rename-column': 'error',
  'ban-rename-table': 'error',
  'ban-drop-table': 'error',
  'require-pk-via-concurrent-index': 'error',
  'ban-set-not-null': 'error',
  'ban-alter-enum-in-transaction': 'error',
  'ban-vacuum-full': 'error',
  'ban-cluster': 'error',
  'ban-reindex': 'error',
  'ban-alter-system': 'error',
  'ban-set-session-replication-role': 'error',
};

const DEFAULT_GENERIC_LINT_RULES: Record<string, RuleSeverity> = {
  'require-if-not-exists': 'error',
  'ban-drop-column': 'error',
  'ban-alter-column-type': 'error',
  'ban-rename-column': 'error',
  'ban-rename-table': 'error',
  'ban-drop-table': 'error',
  'ban-update-without-where': 'error',
  'ban-delete-without-where': 'error',
  'ban-truncate': 'error',
  'ban-unterminated-transaction': 'error',
  'adding-not-nullable-field': 'error',
  'require-create-or-replace-view': 'error',
  'ban-select-star-in-view': 'error',
  'ban-drop-cascade': 'error',
  'backfill-requires-where-clause': 'error',
  'backfill-ban-ddl': 'error',
  'contract-requires-allow-directive': 'error',
  'expand-requires-idempotent-pattern': 'error',
};

function getDefaultLintRules(dialect: Dialect): Record<string, RuleSeverity> {
  return dialect === 'postgresql' ? DEFAULT_PG_LINT_RULES : DEFAULT_GENERIC_LINT_RULES;
}

const DEFAULT_LINT: LintConfig = {
  rules: DEFAULT_PG_LINT_RULES,
};

export interface RawConfig {
  dialect?: Dialect;
  model?: 'dag';
  dependencies?: Record<string, string[]>;
  migrationsDir?: string;
  migrationsDirs?: string[];
  schemaFile?: string;
  metadataFile?: string;
  naming?: Partial<NamingConfig>;
  connection?: Partial<ConnectionConfig>;
  dump?: Partial<DumpConfig>;
  lint?: Partial<LintConfig>;
}

function applyEnvOverrides(connection: ConnectionConfig, dialect: Dialect): ConnectionConfig {
  switch (dialect) {
    case 'mysql':
      return {
        host: process.env['MYSQL_HOST'] ?? connection.host,
        port: process.env['MYSQL_TCP_PORT'] ? parseInt(process.env['MYSQL_TCP_PORT'], 10) : connection.port,
        database: process.env['MYSQL_DATABASE'] ?? connection.database,
        user: process.env['MYSQL_USER'] ?? connection.user,
        password: process.env['MYSQL_PWD'] ?? connection.password,
      };
    case 'sqlite':
      return {
        ...connection,
        database: process.env['SQLITE_DATABASE'] ?? connection.database,
      };
    default:
      return {
        host: process.env['PGHOST'] ?? connection.host,
        port: process.env['PGPORT'] ? parseInt(process.env['PGPORT'], 10) : connection.port,
        database: process.env['PGDATABASE'] ?? connection.database,
        user: process.env['PGUSER'] ?? connection.user,
        password: process.env['PGPASSWORD'] ?? connection.password,
      };
  }
}

function resolveMigrationsDirs(raw: RawConfig): string[] {
  if (raw.migrationsDirs && raw.migrationsDirs.length > 0) {
    return raw.migrationsDirs;
  }
  if (raw.migrationsDir) {
    return [raw.migrationsDir];
  }
  return ['db/migrations'];
}

export function findConfigFile(startDir: string): string | undefined {
  let dir = resolve(startDir);
  const root = dirname(dir) === dir ? dir : undefined;

  while (true) {
    const candidate = resolve(dir, CONFIG_FILE_NAME);
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir || dir === root) {
      return undefined;
    }
    dir = parent;
  }
}

export function buildConfig(raw: RawConfig, configDir: string): MigraguardConfig {
  const dialect: Dialect = raw.dialect ?? 'postgresql';
  const connection: ConnectionConfig = {
    ...getDefaultConnection(dialect),
    ...raw.connection,
  };

  const defaultRules = getDefaultLintRules(dialect);

  return {
    configDir,
    dialect,
    ...(raw.model ? { model: raw.model } : {}),
    ...(raw.dependencies ? { dependencies: raw.dependencies } : {}),
    migrationsDirs: resolveMigrationsDirs(raw),
    schemaFile: raw.schemaFile ?? 'db/schema.sql',
    metadataFile: raw.metadataFile ?? 'db/.migraguard/metadata.json',
    naming: { ...DEFAULT_NAMING, ...raw.naming },
    connection: applyEnvOverrides(
      dialect === 'sqlite'
        ? { ...connection, database: resolve(configDir, connection.database) }
        : connection,
      dialect,
    ),
    dump: { ...DEFAULT_DUMP, ...raw.dump },
    lint: {
      ...DEFAULT_LINT,
      ...raw.lint,
      rules: { ...defaultRules, ...raw.lint?.rules },
    },
  };
}

export async function loadConfig(startDir?: string): Promise<MigraguardConfig> {
  const cwd = startDir ?? process.cwd();
  const configPath = findConfigFile(cwd);

  if (!configPath) {
    return buildConfig({}, cwd);
  }

  const content = await readFile(configPath, 'utf-8');
  let raw: RawConfig;
  try {
    raw = JSON.parse(content) as RawConfig;
  } catch {
    throw new Error(`Invalid JSON in ${configPath}`);
  }

  return buildConfig(raw, dirname(configPath));
}

export function resolveFromConfig(config: MigraguardConfig, relativePath: string): string {
  return resolve(config.configDir, relativePath);
}
