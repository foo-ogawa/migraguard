import type { LintRule, RuleContext } from './engine.js';

export const banDropCascade: LintRule = {
  id: 'ban-drop-cascade',
  description: 'DROP ... CASCADE is dangerous — dependencies are silently dropped',
  create() {
    const check = (node: Record<string, unknown> | undefined, ctx: RuleContext): void => {
      if (node?.behavior !== 'DROP_CASCADE') return;
      ctx.report({
        message: 'DROP with CASCADE',
        hint: 'Avoid CASCADE — drop dependent objects explicitly to maintain traceability',
      });
    };
    return {
      DropStmt: check,
      AlterTableStmt(node, ctx) {
        for (const cmd of (node.cmds as Array<Record<string, Record<string, unknown>>> | undefined) ?? []) {
          check(cmd.AlterTableCmd, ctx);
        }
      },
    };
  },
};
