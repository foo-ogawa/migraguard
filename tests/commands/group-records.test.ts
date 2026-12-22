import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteProject } from '../helpers/sqlite-project.js';
import type { nodeSqliteDb } from '../helpers/sqlite-project.js';
import { commandAdvance } from '../../src/commands/advance.js';
import { commandApply } from '../../src/commands/apply.js';
import { commandGate } from '../../src/commands/gate.js';
import { commandGroupStatus } from '../../src/commands/group-status.js';
import { commandResolve } from '../../src/commands/resolve.js';
import { commandStatus } from '../../src/commands/status.js';
import type { Phase } from '../../src/naming.js';

vi.mock('../../src/db.js', async (original) =>
  (await import('../helpers/sqlite-project.js')).nodeSqliteDb(original as Parameters<typeof nodeSqliteDb>[0]));

const GROUP = '20260315_100000__rename';
const EXPAND = `${GROUP}/1_expand.sql`;
const SWITCH = `${GROUP}/3_switch.sql`;

let project: SqliteProject;
beforeEach(async () => {
  project = await SqliteProject.create();
  await project.write(EXPAND, 'CREATE TABLE a (id INTEGER);');
  await project.write(SWITCH, 'CREATE VIEW v AS SELECT id FROM a;');
});
afterEach(() => project.dispose());

const complete = (phase: Phase, group = GROUP) => commandAdvance(project.config, { group, phase, status: 'completed' });
const phases = async () => (await commandGroupStatus(project.config, GROUP)).groups[0]?.phases;

describe('resolve of a phase', () => {
  it('shows in the group state, holds the next phase and names the way on', async () => {
    await project.write(EXPAND, 'BROKEN;');
    expect((await commandApply(project.config)).failed).toBe(EXPAND);
    await commandResolve(project.config, EXPAND);
    expect((await phases())?.expand?.status).toBe('skipped');

    project.logged.length = 0;
    expect(await commandApply(project.config)).toMatchObject({ applied: [], errors: [] });
    expect(project.output).toContain('expand is not completed');
    expect(project.output).toContain(`migraguard advance ${GROUP} expand completed`);

    project.query('CREATE TABLE a (id INTEGER)');
    await complete('expand');
    expect((await commandApply(project.config)).applied).toEqual([SWITCH]);
  });
});

describe('advance', () => {
  it('records the file, so that apply accepts it and detects a later change', async () => {
    await project.write('20260401_120000__later.sql', 'CREATE TABLE later (id INTEGER);');
    await commandApply(project.config);
    project.query('DELETE FROM schema_migrations WHERE phase = \'switch\' RETURNING id');
    await complete('switch');
    expect(await commandApply(project.config)).toMatchObject({ applied: [], errors: [] });

    await project.write(SWITCH, 'CREATE VIEW v AS SELECT id AS changed FROM a;');
    expect((await commandApply(project.config)).errors[0]).toContain('Tampering detected');
  });

  it('repairs a record that an earlier version wrote without a checksum', async () => {
    await project.write('20260401_120000__later.sql', 'CREATE TABLE later (id INTEGER);');
    await commandApply(project.config);
    project.query("UPDATE schema_migrations SET checksum = '' WHERE phase = 'switch' RETURNING id");
    expect((await commandApply(project.config)).errors).toHaveLength(1);
    await complete('switch');
    expect((await commandApply(project.config)).errors).toEqual([]);
  });

  it('rejects a group that does not exist', async () => {
    const result = await complete('expand', 'rename');
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('Migration group not found: "rename"') });
    expect(project.records()).toEqual([]);
    expect((await commandGate(project.config, { required: ['group:rename.expand_applied'] })).pass).toBe(false);
  });
});

describe('times read from SQLite', () => {
  it('are the times of the run in any time zone', async () => {
    vi.stubEnv('TZ', 'Asia/Tokyo');
    await commandApply(project.config);
    const applied = (await phases())?.expand?.appliedAt.getTime() ?? 0;
    vi.unstubAllEnvs();
    expect(Math.abs(Date.now() - applied)).toBeLessThan(60_000);
    expect(await commandStatus(project.config)).toBeDefined();
  });
});
