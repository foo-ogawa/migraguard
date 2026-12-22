import type { GenericLintRule } from '../engine.js';

export const banUnterminatedTransaction: GenericLintRule = {
  id: 'ban-unterminated-transaction',
  description: 'A transaction opened in the file must be closed in it',
  create() {
    return {
      _End(_node, ctx) {
        if (!ctx.inTransaction) return;
        ctx.report({
          message: 'The file ends inside a transaction, so its changes are rolled back',
          hint: 'Add COMMIT; at the end of the file',
        });
      },
    };
  },
};
