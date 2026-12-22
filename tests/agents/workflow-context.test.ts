import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAuditContext, buildAuditWorkflowContext, buildImplementContext } from '../../src/agents/context-builder.js';
import { buildConfig } from '../../src/config.js';
import type { MigraguardConfig } from '../../src/config.js';
import { commandSquash } from '../../src/commands/squash.js';
import { parseFileName } from '../../src/naming.js';

const A = '20260301_120000__a.sql';
let dir: string;
let config: MigraguardConfig;
let warnings: string[];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'migraguard-context-'));
  config = buildConfig({ migrationsDirs: ['m'], schemaFile: 'schema.sql', metadataFile: 'metadata.json' }, dir);
  await mkdir(join(dir, 'm'));
  await writeFile(join(dir, 'm', A), 'CREATE TABLE IF NOT EXISTS a (id INT);');
  await writeFile(join(dir, 'schema.sql'), 'CREATE TABLE public.a (\n    id integer\n);\n');
  warnings = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation((line: string) => { warnings.push(line); });
  await commandSquash(config);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('the context of audit-workflow', () => {
  it('reports consistent metadata, with a new file, as intact', async () => {
    await writeFile(join(dir, 'm', '20260302_120000__b.sql'), 'SELECT 1;');
    const context = await buildAuditWorkflowContext(config);
    expect(context).toContain('- Entries in metadata: 1\n- Files on disk: 2\n- New files not yet recorded by squash: 20260302_120000__b.sql\n- Integrity: OK');
    expect(context).not.toContain('manual edit');
  });

  it('reports a recorded file that is gone', async () => {
    await rm(join(dir, 'm', A));
    expect(await buildAuditWorkflowContext(config)).toContain(`- Missing from disk: ${A}\n- Integrity: MISMATCH`);
  });
});

describe('a context over 16KB', () => {
  it('is cut, and the user is told', async () => {
    await buildAuditContext(join(dir, 'm', A), config);
    expect(warnings).toEqual([]);
    await writeFile(join(dir, 'm', A), `-- ${'x'.repeat(20_000)}\nDROP TABLE a;`);
    expect(await buildAuditContext(join(dir, 'm', A), config)).toContain('context truncated');
    expect(warnings.join()).toContain('only the first 16KB of 21KB');
  });
});

describe('the context of implement', () => {
  it('suggests a file name that naming.pattern accepts', async () => {
    const naming = { pattern: 'V{timestamp}__{description}.sql', timestamp: 'NNNN' };
    const custom = buildConfig({ migrationsDirs: ['none'], naming }, dir);
    const name = /Suggested file name: (\S+)/.exec(await buildImplementContext('Add user e-mail', custom))?.[1] ?? '';
    expect(name).toBe('V0001__add_user_email.sql');
    expect(parseFileName(name, custom.naming)).toBeDefined();
  });
});
