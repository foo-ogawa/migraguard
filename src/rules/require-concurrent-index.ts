import { relationName } from '../sql-ast.js';
import type { LintRule } from './engine.js';

export const requireConcurrentIndex: LintRule = {
  id: 'require-concurrent-index',
  description: 'CREATE INDEX must use CONCURRENTLY on existing tables',
  create() {
    return {
      IndexStmt(node, ctx) {
        const tableName = relationName(node.relation as { relname?: string; schemaname?: string } | undefined) || '(unknown)';
        const isNewTable = ctx.createdTables.has(tableName);
        if (!node.concurrent && !isNewTable) {
          ctx.report({
            message: `CREATE INDEX on "${tableName}" without CONCURRENTLY`,
            hint: 'Use CREATE INDEX CONCURRENTLY to avoid blocking writes',
          });
        }
      },
    };
  },
};
