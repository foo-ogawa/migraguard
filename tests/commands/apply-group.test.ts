import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildConfig } from '../../src/config.js';
import type { MigraguardConfig } from '../../src/config.js';
import { saveMetadata } from '../../src/metadata.js';
import type { Phase } from '../../src/naming.js';
import { commandApply } from '../../src/commands/apply.js';
import { commandApplyPhase } from '../../src/commands/apply-phase.js';
import { commandAdvance } from '../../src/commands/advance.js';
import { commandGate } from '../../src/commands/gate.js';
import { commandGroupStatus } from '../../src/commands/group-status.js';
import { commandResolve } from '../../src/commands/resolve.js';

// The commands run against a real SQLite database. Node's own driver stands in for the
// optional better-sqlite3 package and for the sqlite3 CLI.
vi.mock('../../src/db.js', async (importOriginal) => {
  const { MigraguardDbSqlite } = await import('../../src/db-sqlite.js');
  class NodeSqliteDb extends MigraguardDbSqlite {
    constructor(private readonly target: MigraguardConfig) { super(target); }
    override async connect(): Promise<void> {
      Object.assign(this, { database: new DatabaseSync(this.target.connection.database) });
    }
  }
  return {
    ...await importOriginal<typeof import('../../src/db.js')>(),
    createDb: (config: MigraguardConfig) => new NodeSqliteDb(config),
  };
});

vi.mock('../../src/executor.js', () => ({
  executeSqlFile: async (config: MigraguardConfig, filePath: string) => {
    const sql = await readFile(filePath, 'utf-8');
    const db = new DatabaseSync(config.connection.database);
    try {
      db.exec(sql);
      return { success: true, stdout: '', stderr: '' };
    } catch (err: unknown) {
      return { success: false, stdout: '', stderr: String(err) };
    } finally {
      db.close();
    }
  },
}));

const BASE = '20260301_120000__create_users.sql';
const GROUP = '20260315_100000__rename_username_to_handle';
const LATER = '20260320_090000__add_orders.sql';
const EXPAND = `${GROUP}/1_expand.sql`;
const BACKFILL = `${GROUP}/2_backfill.sql`;
const SWITCH = `${GROUP}/3_switch.sql`;
const CONTRACT = `${GROUP}/4_contract.sql`;

const PHASE_SQL: Record<Phase, { file: string; sql: string }> = {
  expand: { file: EXPAND, sql: 'ALTER TABLE users ADD COLUMN handle TEXT;' },
  backfill: { file: BACKFILL, sql: 'UPDATE users SET handle = username WHERE handle IS NULL;' },
  switch: { file: SWITCH, sql: 'CREATE VIEW user_names AS SELECT id, handle AS name FROM users;' },
  contract: { file: CONTRACT, sql: 'ALTER TABLE users DROP COLUMN username;' },
};

describe.each(['linear', 'dag'] as const)('apply with a migration group (%s model)', (model) => {
  let dir: string;
  let config: MigraguardConfig;
  let logged: string[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'migraguard-apply-group-'));
    config = buildConfig(
      {
        dialect: 'sqlite',
        migrationsDir: 'migrations',
        connection: { database: join(dir, 'app.sqlite3') },
        ...(model === 'dag' ? { model } : {}),
      },
      dir,
    );
    await mkdir(join(dir, 'migrations', GROUP), { recursive: true });
    await saveMetadata(config, { migrations: [] });
    await write(BASE, `CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT);
      INSERT INTO users (username) VALUES ('alice'), ('bob');`);

    logged = [];
    const capture = (...args: unknown[]) => { logged.push(args.join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  async function write(fileName: string, sql: string): Promise<void> {
    await writeFile(join(dir, 'migrations', fileName), sql);
  }

  async function writePhases(...phases: Phase[]): Promise<void> {
    for (const phase of phases) await write(PHASE_SQL[phase].file, PHASE_SQL[phase].sql);
  }

  function query(sql: string): Array<Record<string, unknown>> {
    const db = new DatabaseSync(config.connection.database);
    try {
      return db.prepare(sql).all().map((row) => ({ ...row }));
    } finally {
      db.close();
    }
  }

  function userColumns(): unknown[] {
    return query('PRAGMA table_info(users)').map((c) => c['name']);
  }

  function runBackfill(): void {
    const db = new DatabaseSync(config.connection.database);
    db.exec(PHASE_SQL.backfill.sql);
    db.close();
  }

  const advance = (phase: Phase, status: 'running' | 'completed' | 'failed') =>
    commandAdvance(config, { group: GROUP, phase, status });

  async function groupState(): Promise<string> {
    return (await commandGroupStatus(config, GROUP)).groups[0].state;
  }

  it('applies one stage per run and keeps the old column until the contract', async () => {
    await writePhases('expand', 'backfill', 'switch', 'contract');

    const first = await commandApply(config);
    expect(first).toMatchObject({ applied: [BASE, EXPAND], skipped: [BACKFILL, SWITCH, CONTRACT], errors: [] });
    expect(query('SELECT username FROM users')).toEqual([{ username: 'alice' }, { username: 'bob' }]);
    expect(await groupState()).toBe('expand_applied');

    const repeated = await commandApply(config);
    expect(repeated).toMatchObject({ applied: [], errors: [] });

    await advance('backfill', 'running');
    runBackfill();
    await advance('backfill', 'completed');
    const second = await commandApply(config);
    expect(second).toMatchObject({ applied: [SWITCH], errors: [] });
    expect(second.skipped).toContain(CONTRACT);
    expect(userColumns()).toEqual(['id', 'username', 'handle']);
    expect(await groupState()).toBe('contract_ready');

    const third = await commandApply(config);
    expect(third).toMatchObject({ applied: [CONTRACT], errors: [] });
    expect(query('SELECT id, handle FROM users')).toEqual([{ id: 1, handle: 'alice' }, { id: 2, handle: 'bob' }]);
    expect(userColumns()).toEqual(['id', 'handle']);
    expect(await groupState()).toBe('contract_completed');
  });

  it('reports why a phase is held back and what completes it', async () => {
    await writePhases('expand', 'backfill', 'switch', 'contract');
    await commandApply(config);
    const output = logged.join('\n');
    expect(output).toContain(`${SWITCH} — backfill is not completed`);
    expect(output).toContain(`${CONTRACT} — backfill is not completed`);
    expect(output).toContain(`migraguard advance ${GROUP} backfill completed`);

    logged = [];
    await commandApply(config);
    expect(logged.join('\n')).not.toContain('up to date');

    await advance('backfill', 'completed');
    logged = [];
    await commandApply(config);
    expect(logged.join('\n')).toContain(`${CONTRACT} — an earlier phase was applied in this run`);
  });

  it.each(['running', 'failed'] as const)('holds switch and contract while the backfill is %s', async (status) => {
    await writePhases('expand', 'backfill', 'switch', 'contract');
    await commandApply(config);
    await advance('backfill', status);
    expect(await commandApply(config)).toMatchObject({ applied: [], errors: [] });
    expect(userColumns()).toEqual(['id', 'username', 'handle']);
  });

  it('applies migrations after an incomplete group', async () => {
    await writePhases('expand', 'backfill', 'switch', 'contract');
    await write(LATER, 'CREATE TABLE orders (id INTEGER PRIMARY KEY);');
    expect(await commandApply(config)).toMatchObject({ applied: [BASE, EXPAND, LATER], errors: [] });
  });

  it('applies expand and switch together when the group has no backfill', async () => {
    await writePhases('expand', 'switch', 'contract');
    expect(await commandApply(config)).toMatchObject({ applied: [BASE, EXPAND, SWITCH], errors: [] });
    expect(userColumns()).toContain('username');
    expect(await commandApply(config)).toMatchObject({ applied: [CONTRACT], errors: [] });
  });

  it('applies the contract after the backfill when the group has no switch', async () => {
    await writePhases('expand', 'backfill', 'contract');
    expect(await commandApply(config)).toMatchObject({ applied: [BASE, EXPAND], errors: [] });
    expect(userColumns()).toContain('username');
    runBackfill();
    await advance('backfill', 'completed');
    expect(await commandApply(config)).toMatchObject({ applied: [CONTRACT], errors: [] });
  });

  it('applies a contract file added after the switch', async () => {
    await writePhases('expand', 'backfill', 'switch');
    await commandApply(config);
    await advance('backfill', 'completed');
    expect(await commandApply(config)).toMatchObject({ applied: [SWITCH] });
    expect(await commandApply(config)).toMatchObject({ applied: [] });
    await writePhases('contract');
    expect(await commandApply(config)).toMatchObject({ applied: [CONTRACT], errors: [] });
  });

  it('apply-phase, advance and gate agree with apply', async () => {
    await writePhases('expand', 'backfill', 'switch', 'contract');
    await commandApply(config);
    const gate = async (state: string) =>
      (await commandGate(config, { required: [`group:rename_username_to_handle.${state}`] })).pass;

    for (const phase of ['switch', 'contract'] as const) {
      expect((await commandApplyPhase(config, { group: GROUP, phase })).success).toBe(false);
      expect((await advance(phase, 'completed')).success).toBe(false);
    }
    expect(await gate('expand_applied')).toBe(true);
    expect(await gate('backfill_completed')).toBe(false);

    await advance('backfill', 'running');
    await advance('backfill', 'completed');
    expect((await commandApplyPhase(config, { group: GROUP, phase: 'contract' })).success).toBe(false);
    expect((await commandApplyPhase(config, { group: GROUP, phase: 'switch' })).success).toBe(true);
    expect(await gate('contract_ready')).toBe(true);
    expect((await commandApplyPhase(config, { group: GROUP, phase: 'contract' })).success).toBe(true);
    expect(await gate('contract_completed')).toBe(true);
  });

  it('leaves the group untouched when expand could not be applied', async () => {
    const broken = '20260310_090000__add_kinds.sql';
    await write(broken, 'CREATE TABLE;');
    await writePhases('expand', 'backfill', 'contract');
    await write(EXPAND, `-- migraguard:depends-on ${broken}\n${PHASE_SQL.expand.sql}`);

    expect(await commandApply(config)).toMatchObject({ applied: [BASE], failed: broken });
    expect(query('SELECT username FROM users')).toEqual([{ username: 'alice' }, { username: 'bob' }]);
  });

  it('builds a new database by completing the group before the files that rely on its contract', async () => {
    const reuse = '20260316_090000__reuse_username.sql';
    await writePhases('expand', 'backfill', 'switch', 'contract');
    await commandApply(config);
    await advance('backfill', 'running');
    await advance('backfill', 'completed');
    expect(await commandApply(config)).toMatchObject({ applied: [SWITCH], errors: [] });
    expect(await commandApply(config)).toMatchObject({ applied: [CONTRACT], errors: [] });

    await write(reuse, 'ALTER TABLE users ADD COLUMN username INTEGER;');
    await write(LATER, 'CREATE TABLE orders (id INTEGER PRIMARY KEY);');
    expect(await commandApply(config)).toMatchObject({ applied: [reuse, LATER], errors: [] });
  });

  it('takes the later record when a failure and its resolution share a timestamp', async () => {
    await write(LATER, 'CREATE TABLE;');
    expect((await commandApply(config)).failed).toBe(LATER);
    await commandResolve(config, LATER);
    expect(await commandApply(config)).toMatchObject({ failed: null, skipped: expect.arrayContaining([LATER]), errors: [] });
  });

  // Databases where an earlier version applied switch and contract without the backfill.
  describe('with switch and contract recorded but no backfill record', () => {
    beforeEach(async () => {
      await writePhases('expand', 'switch', 'contract');
      await commandApply(config);
      await commandApply(config);
      await writePhases('backfill');
      logged = [];
    });

    it('keeps apply and group-status working', async () => {
      expect(await commandApply(config)).toMatchObject({ applied: [], failed: null, errors: [] });
      expect(logged.join('\n')).not.toContain('is not completed');
      expect(await groupState()).toBe('contract_completed');
    });

    it('still detects a modified phase file', async () => {
      await write(SWITCH, 'CREATE VIEW user_names AS SELECT id FROM users;');
      await write(LATER, 'CREATE TABLE orders (id INTEGER PRIMARY KEY, user_name TEXT REFERENCES user_names(name));');
      expect((await commandApply(config)).failed).toBe(SWITCH);
    });
  });

  if (model === 'dag') {
    it('holds back dependents of a group from the run that opens it', async () => {
      const dependent = '20260316_090000__reuse_username.sql';
      await writePhases('expand', 'backfill', 'switch', 'contract');
      await write(dependent, `-- migraguard:depends-on ${GROUP}:contract
        ALTER TABLE users ADD COLUMN username INTEGER; CREATE TABLE teams (id INTEGER PRIMARY KEY);`);
      await write(LATER, 'CREATE TABLE members (team_id INTEGER REFERENCES teams(id));');

      const first = await commandApply(config);
      expect(first).toMatchObject({ applied: [BASE, EXPAND], blocked: [dependent, LATER], errors: [] });

      await advance('backfill', 'completed');
      expect(await commandApply(config)).toMatchObject({ applied: [SWITCH], blocked: [dependent, LATER] });
      expect(await commandApply(config)).toMatchObject({ applied: [CONTRACT, dependent, LATER], blocked: [], errors: [] });
    });

    it('holds back another group that depends on an incomplete group', async () => {
      const second = '20260401_100000__reuse_username';
      await writePhases('expand', 'backfill', 'switch', 'contract');
      await mkdir(join(dir, 'migrations', second));
      await write(`${second}/1_expand.sql`, `-- migraguard:depends-on ${GROUP}:contract
        ALTER TABLE users ADD COLUMN username INTEGER;`);
      await write(`${second}/3_switch.sql`, 'CREATE VIEW user_numbers AS SELECT username FROM users;');

      expect(await commandApply(config)).toMatchObject({
        applied: [BASE, EXPAND], blocked: [`${second}/1_expand.sql`], failed: null, errors: [],
      });
      await advance('backfill', 'completed');
      await commandApply(config);
      expect(await commandApply(config)).toMatchObject({
        applied: [CONTRACT, `${second}/1_expand.sql`, `${second}/3_switch.sql`], blocked: [], errors: [],
      });

      // Once applied, a phase of the second group is checked like any other applied file.
      await write(`${second}/1_expand.sql`, `-- migraguard:depends-on ${GROUP}:contract
        ALTER TABLE users ADD COLUMN username TEXT;`);
      await write(LATER, `-- migraguard:depends-on ${second}\nCREATE TABLE orders (id INTEGER PRIMARY KEY);`);
      expect((await commandApply(config)).failed).toBe(`${second}/1_expand.sql`);
    });

    it.each(['backfill', 'switch', 'contract'] as const)(
      'holds back a file that depends on the %s of a group whose expand failed',
      async (phase) => {
        await writePhases('expand', 'backfill', 'switch', 'contract');
        await write(EXPAND, 'ALTER TABLE users ADD COLUMN;');
        await write(LATER, `-- migraguard:depends-on ${PHASE_SQL[phase].file}\nCREATE TABLE orders (id INTEGER PRIMARY KEY);`);
        expect(await commandApply(config)).toMatchObject({ applied: [BASE], failed: EXPAND, blocked: [LATER] });
      },
    );
  }
});
