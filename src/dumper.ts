import { runCapturing } from './exec.js';
import type { MigraguardConfig } from './config.js';
import { mysqlArgs, mysqlEnv } from './executor.js';
import { pgEnv } from './psql.js';

export async function dumpSchema(config: MigraguardConfig): Promise<string> {
  switch (config.dialect) {
    case 'mysql':
      return dumpMysqlSchema(config);
    case 'sqlite':
      return dumpSqliteSchema(config);
    default:
      return dumpPgSchema(config);
  }
}

/**
 * The part of a schema that `diff` and the drift check compare. MySQL writes the next
 * AUTO_INCREMENT value into a table's options; it changes with every inserted row.
 */
export function comparableSchema(schema: string, dialect: MigraguardConfig['dialect']): string {
  return dialect === 'mysql' ? schema.replace(/^(\) ENGINE=.*?) AUTO_INCREMENT=\d+/gm, '$1') : schema;
}

async function dumpPgSchema(config: MigraguardConfig): Promise<string> {
  const pgDumpCmd = config.dump.pgDumpCommand;

  const dumpArgs = ['--schema-only'];
  if (config.dump.excludeOwners) dumpArgs.push('--no-owner');
  if (config.dump.excludePrivileges) dumpArgs.push('--no-privileges');

  let stdout: string;

  if (pgDumpCmd && pgDumpCmd.length > 0) {
    const [cmd, ...baseArgs] = pgDumpCmd;
    const { stdout: out } = await runCapturing(cmd, [...baseArgs, ...dumpArgs]);
    stdout = out;
  } else {
    const { stdout: out } = await runCapturing('pg_dump', dumpArgs, pgEnv(config.connection));
    stdout = out;
  }

  if (config.dump.normalize) {
    return normalizeSchema(stdout);
  }
  return stdout;
}

async function dumpMysqlSchema(config: MigraguardConfig): Promise<string> {
  const { stdout } = await runCapturing(
    'mysqldump',
    ['--no-data', '--skip-comments', ...mysqlArgs(config), config.connection.database],
    mysqlEnv(config),
  );

  if (config.dump.normalize) {
    return normalizeMysqlSchema(stdout, config.dump.excludeOwners);
  }
  return stdout;
}

async function dumpSqliteSchema(config: MigraguardConfig): Promise<string> {
  const { stdout } = await runCapturing('sqlite3', [
    config.connection.database,
    '.schema',
  ]);

  if (config.dump.normalize) {
    return normalizeSqliteSchema(stdout);
  }
  return stdout;
}

const PG_DUMP_NOISE = [
  '--', 'SET ', 'SELECT pg_catalog.', 'COMMENT ON EXTENSION', '\\restrict', '\\unrestrict',
];

export function normalizeSchema(raw: string): string {
  const inside = linesInsideQuotes(raw);
  const filtered = raw.split('\n').filter(
    (line, i) => inside.has(i) || !PG_DUMP_NOISE.some((prefix) => line.startsWith(prefix)),
  );

  return collapseAndTrim(filtered);
}

/** Numbers of the lines that begin inside a function body, a string or a quoted name. */
function linesInsideQuotes(sql: string): Set<number> {
  const inside = new Set<number>();
  let line = 0;
  let counted = 0;
  const advanceTo = (offset: number, quoted: boolean): void => {
    for (let nl = sql.indexOf('\n', counted); nl !== -1 && nl < offset; nl = sql.indexOf('\n', nl + 1)) {
      line++;
      if (quoted) inside.add(line);
    }
    counted = offset;
  };

  for (const token of sql.matchAll(/--[^\n]*|\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$|'[^']*'|"[^"]*"/g)) {
    advanceTo(token.index, false);
    advanceTo(token.index + token[0].length, true);
  }
  return inside;
}

/**
 * mysqldump wraps two kinds of lines in executable comments: session settings, which are
 * noise, and parts of the schema — views, triggers, partitions — which are not. Trigger
 * bodies stand between DELIMITER lines and are kept as they are.
 */
export function normalizeMysqlSchema(raw: string, excludeOwners: boolean): string {
  let inBody = false;
  const filtered = raw.split('\n').filter((line) => {
    if (line.startsWith('DELIMITER ')) inBody = line !== 'DELIMITER ;';
    if (inBody) return true;
    if (line.startsWith('--')) return false;
    if (/^\/\*!\d+ SET /.test(line)) return false;
    if (line.startsWith('/*') && !line.startsWith('/*!')) return false;
    if (line.startsWith('SET ')) return false;
    if (line.startsWith('LOCK TABLES')) return false;
    if (line.startsWith('UNLOCK TABLES')) return false;
    return true;
  });

  return collapseAndTrim(excludeOwners ? filtered.map(withoutDefiner) : filtered);
}

/** The account a view or a trigger was created with; it differs between environments. */
function withoutDefiner(line: string): string {
  if (!line.startsWith('/*!')) return line;
  return line
    .replace(/\/\*!\d+ DEFINER=`(?:[^`]|``)*`@`(?:[^`]|``)*`\*\/ /, '')
    .replace(/^(\/\*!\d+ )DEFINER=`(?:[^`]|``)*`@`(?:[^`]|``)*` /, '$1');
}

function normalizeSqliteSchema(raw: string): string {
  const lines = raw.split('\n');
  const filtered = lines.filter((line) => !line.startsWith('--'));
  return collapseAndTrim(filtered);
}

function collapseAndTrim(lines: string[]): string {
  const result: string[] = [];
  let prevBlank = false;
  for (const line of lines) {
    const isBlank = line.trim() === '';
    if (isBlank && prevBlank) continue;
    result.push(line);
    prevBlank = isBlank;
  }

  while (result.length > 0 && result[0].trim() === '') result.shift();
  while (result.length > 0 && result[result.length - 1].trim() === '') result.pop();

  return result.join('\n') + '\n';
}
