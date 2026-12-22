import { nestedStatements, parseStatements, relationName } from '../sql-ast.js';
import type { RawStatement } from '../sql-ast.js';
import type { Phase } from '../naming.js';

export interface LintViolation {
  rule: string;
  severity: 'error' | 'warn';
  message: string;
  hint: string;
}

export interface RuleReport {
  message: string;
  hint: string;
}

export interface RuleContext {
  report(violation: RuleReport): void;
  createdTables: ReadonlySet<string>;
  lockTimeoutSet: boolean;
  inTransaction: boolean;
  /** The statement stands in a `DO` block, where a condition or an exception handler can make it idempotent. */
  inDoBlock: boolean;
  /** Rule names the file lists in `migraguard:allow` directives. */
  allowed: ReadonlySet<string>;
}

export interface RawViolation {
  rule: string;
  message: string;
  hint: string;
}

type NodeHandler = (node: Record<string, unknown>, ctx: RuleContext) => void;

export type NodeVisitors = Record<string, NodeHandler | undefined>;

export interface LintRule {
  id: string;
  description: string;
  applicablePhases?: Phase[];
  create(): NodeVisitors;
}

const ALLOW_DIRECTIVE_RE = /^--\s*migraguard:allow\s+(.+)$/gm;

export function parseAllowDirectives(sql: string): Set<string> {
  const allowed = new Set<string>();
  let match;
  while ((match = ALLOW_DIRECTIVE_RE.exec(sql)) !== null) {
    for (const id of match[1].split(/[,\s]+/).filter(Boolean)) {
      allowed.add(id);
    }
  }
  return allowed;
}

/** Whether a `SET` gives the variable a value; `RESET` and `SET ... TO DEFAULT` take it away. */
export function setsValue(node: Record<string, unknown>): boolean {
  return node.kind === 'VAR_SET_VALUE';
}

export async function runRules(
  sql: string,
  rules: LintRule[],
): Promise<RawViolation[]> {
  const violations: RawViolation[] = [];

  const allowed = parseAllowDirectives(sql);
  const activeRules = rules.filter((r) => !allowed.has(r.id));
  if (activeRules.length === 0) return violations;

  const stmts = await parseStatements(sql);
  if (!stmts) throw new Error('the SQL does not parse');

  const visitors: Array<{ ruleId: string; handlers: NodeVisitors }> = [];
  for (const rule of activeRules) {
    visitors.push({ ruleId: rule.id, handlers: rule.create() });
  }

  const createdTables = new Set<string>();
  let lockTimeoutSet = false;
  let inTransaction = false;

  const all: { stmt: RawStatement; inDoBlock: boolean }[] = [];
  for (const entry of stmts) {
    all.push({ stmt: entry.stmt, inDoBlock: false }, ...await nestedStatements(sql, entry));
  }

  for (const { stmt: s, inDoBlock } of all) {
    if ('VariableSetStmt' in s && s.VariableSetStmt.name === 'lock_timeout') {
      lockTimeoutSet = setsValue(s.VariableSetStmt);
    }

    if ('TransactionStmt' in s) {
      const { kind, chain } = s.TransactionStmt;
      if (kind === 'TRANS_STMT_BEGIN' || kind === 'TRANS_STMT_START') inTransaction = true;
      else if (kind === 'TRANS_STMT_COMMIT' || kind === 'TRANS_STMT_ROLLBACK') inTransaction = chain === true;
      else if (kind === 'TRANS_STMT_PREPARE') inTransaction = false;
    }

    if ('CreateStmt' in s) {
      const name = relationName(s.CreateStmt.relation as { relname?: string; schemaname?: string } | undefined);
      if (name) createdTables.add(name);
    }

    const ctx: RuleContext = {
      report: null as unknown as RuleContext['report'],
      createdTables,
      lockTimeoutSet,
      inTransaction,
      inDoBlock,
      allowed,
    };

    for (const key of Object.keys(s)) {
      const node = s[key];
      for (const { ruleId, handlers } of visitors) {
        const handler = handlers[key];
        if (!handler) continue;
        ctx.report = (v) => violations.push({ rule: ruleId, ...v });
        handler(node, ctx);
      }
    }
  }

  const endCtx: RuleContext = {
    report: null as unknown as RuleContext['report'],
    createdTables,
    lockTimeoutSet,
    inTransaction,
    inDoBlock: false,
    allowed,
  };
  for (const { ruleId, handlers } of visitors) {
    const endHandler = handlers['_End'];
    if (!endHandler) continue;
    endCtx.report = (v) => violations.push({ rule: ruleId, ...v });
    endHandler({}, endCtx);
  }

  return violations;
}
