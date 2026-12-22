import libpg from 'libpg-query';
import { maskPlaceholders } from './placeholders.js';

/**
 * AST nodes as plain records. The dependency analyzer and the lint rules both
 * walk the parse tree by key, so they share one view of it and one parse
 * boundary.
 */
export type RawStatement = Record<string, Record<string, unknown>>;

export interface RawStatementEntry {
  stmt: RawStatement;
  /** Offset of the statement in the parsed SQL. */
  location: number;
  /** Length of the statement, absent for the last one in the string. */
  length?: number;
}

/** Returns null when the SQL does not parse even with its placeholders read as values; each caller reports that. */
export async function parseStatements(sql: string): Promise<RawStatementEntry[] | null> {
  try {
    const ast = await libpg.parse(maskPlaceholders(sql));
    return (ast.stmts ?? []).map((entry) => ({
      stmt: (entry.stmt ?? {}) as RawStatement,
      location: entry.stmt_location ?? 0,
      length: entry.stmt_len,
    }));
  } catch {
    return null;
  }
}

/**
 * Reads the source text of one statement back out of the parsed SQL. The
 * parser counts offsets in bytes, while a JavaScript string is indexed in
 * UTF-16 code units, so the two drift apart after any multi-byte character
 * and the text has to be cut out of the encoded form.
 */
export function statementText(sql: string, entry: RawStatementEntry): string {
  const bytes = Buffer.from(sql, 'utf8');
  const end = entry.length === undefined
    ? bytes.length
    : entry.location + entry.length;
  return bytes.subarray(entry.location, end).toString('utf8');
}

/** The name of a relation as references are matched: `public` is what an unqualified name means. */
export function relationName(rel: { relname?: string; schemaname?: string } | undefined): string {
  if (!rel?.relname) return '';
  return rel.schemaname && rel.schemaname !== 'public' ? `${rel.schemaname}.${rel.relname}` : rel.relname;
}

export type PlPgSqlParse =
  | { ok: true; tree: unknown }
  | { ok: false; reason: string };

/**
 * Parses a PL/pgSQL carrying statement (`DO`, `CREATE FUNCTION`) into its
 * PL/pgSQL tree. A rejected body is reported with the reason the parser gave:
 * it means the migration is broken or the analyzer cut the statement out
 * wrongly, and neither may pass as "this file has no dependencies".
 */
export async function parsePlPgSql(statement: string): Promise<PlPgSqlParse> {
  try {
    return { ok: true, tree: await libpg.parsePlPgSQL(statement) };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export interface DoBlockBody {
  /** The SQL the block runs, each as a statement of its own; expressions are given as `SELECT <expression>`. */
  statements: string[];
  /** Number of `EXECUTE` statements, whose SQL exists only at run time. */
  dynamic: number;
}

/** Reads the statements of a `DO` block, including those nested in `IF`, `LOOP` and `EXCEPTION`. */
export async function readDoBlock(
  sql: string,
  entry: RawStatementEntry,
): Promise<({ ok: true } & DoBlockBody) | { ok: false; reason: string }> {
  const parsed = await parsePlPgSql(statementText(sql, entry));
  if (!parsed.ok) return parsed;
  const body: DoBlockBody = { statements: [], dynamic: 0 };
  collectPlPgSqlStatements(parsed.tree, body);
  return { ok: true, ...body };
}

/**
 * PL/pgSQL carries the SQL it runs as text. `EXECUTE` is the exception: its
 * statement is built at run time, so it stays unreadable.
 */
function collectPlPgSqlStatements(node: unknown, out: DoBlockBody): void {
  if (node === null || node === undefined || typeof node !== 'object') return;

  const obj = node as Record<string, unknown>;

  if ('PLpgSQL_stmt_dynexecute' in obj) {
    out.dynamic++;
    return;
  }

  const expr = obj.PLpgSQL_expr as { query?: string; parseMode?: number } | undefined;
  if (expr?.query) out.statements.push(asStatement(expr.query, expr.parseMode ?? 0));

  for (const value of Object.values(obj)) {
    if (Array.isArray(value)) {
      for (const item of value) collectPlPgSqlStatements(item, out);
    } else if (typeof value === 'object' && value !== null) {
      collectPlPgSqlStatements(value, out);
    }
  }
}

/** PostgreSQL's RawParseMode: 0 is a statement, 2 an expression, 3 to 5 an assignment. */
function asStatement(query: string, parseMode: number): string {
  if (parseMode === 0) return query;
  return `SELECT ${parseMode >= 3 ? query.replace(/^[^=]*?:?=/, '') : query}`;
}

/**
 * The statements that run as part of this one: the body of a `DO` block, and the
 * INSERT, UPDATE, DELETE and MERGE of its `WITH` clauses.
 */
export async function nestedStatements(
  sql: string,
  entry: RawStatementEntry,
): Promise<{ stmt: RawStatement; inDoBlock: boolean }[]> {
  if (!('DoStmt' in entry.stmt)) {
    return dataModifyingCtes(entry.stmt).map((stmt) => ({ stmt, inDoBlock: false }));
  }
  const body = await readDoBlock(sql, entry);
  if (!body.ok) return [];
  const nested: { stmt: RawStatement; inDoBlock: boolean }[] = [];
  for (const text of body.statements) {
    for (const { stmt } of await parseStatements(text) ?? []) {
      nested.push(...[stmt, ...dataModifyingCtes(stmt)].map((s) => ({ stmt: s, inDoBlock: true })));
    }
  }
  return nested;
}

const DATA_MODIFYING = ['InsertStmt', 'UpdateStmt', 'DeleteStmt', 'MergeStmt'];

function dataModifyingCtes(stmt: RawStatement): RawStatement[] {
  return Object.values(stmt).flatMap((node) => {
    const ctes = (node?.withClause as { ctes?: Array<Record<string, Record<string, unknown>>> } | undefined)?.ctes ?? [];
    return ctes.flatMap((cte) => {
      const query = cte.CommonTableExpr?.ctequery as RawStatement | undefined;
      if (!query) return [];
      const own = DATA_MODIFYING.some((key) => key in query) ? [query] : [];
      return [...own, ...dataModifyingCtes(query)];
    });
  });
}
