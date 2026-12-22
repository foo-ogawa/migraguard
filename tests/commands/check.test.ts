import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildConfig } from '../../src/config.js';
import { saveMetadata } from '../../src/metadata.js';
import { checksumString } from '../../src/checksum.js';
import { commandCheck } from '../../src/commands/check.js';
import { commandSquash } from '../../src/commands/squash.js';
import type { MetadataJson } from '../../src/metadata.js';

describe('commands/check', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'migraguard-test-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  function makeConfig() {
    return buildConfig({
      migrationsDir: 'db/migrations',
      metadataFile: 'db/.migraguard/metadata.json',
    }, tempDir);
  }

  async function setupMigration(fileName: string, content: string) {
    const migDir = join(tempDir, 'db', 'migrations');
    await mkdir(migDir, { recursive: true });
    await writeFile(join(migDir, fileName), content);
    return checksumString(content, 'postgresql');
  }

  async function setupMetadata(metadata: MetadataJson) {
    const config = makeConfig();
    await saveMetadata(config, metadata);
  }

  it('passes when no files and no metadata', async () => {
    const config = makeConfig();
    await mkdir(join(tempDir, 'db', 'migrations'), { recursive: true });
    const result = await commandCheck(config);
    expect(result.ok).toBe(true);
  });

  it('passes with one new file (no metadata entries)', async () => {
    await setupMigration('20260301_120000__create_users.sql', 'CREATE TABLE users;');
    await setupMetadata({ migrations: [] });

    const config = makeConfig();
    const result = await commandCheck(config);
    expect(result.ok).toBe(true);
  });

  it('passes with matching checksums', async () => {
    const content = 'CREATE TABLE users (id SERIAL);';
    const checksum = await setupMigration('20260301_120000__create_users.sql', content);
    await setupMetadata({
      migrations: [{ file: '20260301_120000__create_users.sql', checksum }],
    });

    const config = makeConfig();
    const result = await commandCheck(config);
    expect(result.ok).toBe(true);
  });

  it('fails when multiple new files exist', async () => {
    await setupMigration('20260301_120000__file_a.sql', 'A');
    await setupMigration('20260302_120000__file_b.sql', 'B');
    await setupMetadata({ migrations: [] });

    const config = makeConfig();
    const result = await commandCheck(config);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('2 new files'))).toBe(true);
  });

  it('fails when a non-latest recorded file has checksum mismatch', async () => {
    const contentA = 'CREATE TABLE users;';
    const checksumA = checksumString(contentA, 'postgresql');
    const contentB = 'CREATE TABLE orders;';
    const checksumB = await setupMigration('20260302_120000__create_orders.sql', contentB);

    // Write file A with different content than metadata records
    await setupMigration('20260301_120000__create_users.sql', 'MODIFIED CONTENT');

    await setupMetadata({
      migrations: [
        { file: '20260301_120000__create_users.sql', checksum: checksumA },
        { file: '20260302_120000__create_orders.sql', checksum: checksumB },
      ],
    });

    const config = makeConfig();
    const result = await commandCheck(config);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('Checksum mismatch'))).toBe(true);
  });

  it('detects a MySQL executable comment added to a recorded file', async () => {
    const config = buildConfig({
      dialect: 'mysql',
      migrationsDir: 'db/migrations',
      metadataFile: 'db/.migraguard/metadata.json',
    }, tempDir);
    const original = 'ALTER TABLE orders ADD COLUMN note TEXT;';
    await setupMigration('20260301_120000__alter_orders.sql', 'ALTER TABLE orders /*!DROP COLUMN amount,*/ ADD COLUMN note TEXT;');
    const latest = 'CREATE TABLE items (id INT);';
    await setupMigration('20260302_120000__create_items.sql', latest);
    await saveMetadata(config, {
      migrations: [
        { file: '20260301_120000__alter_orders.sql', checksum: checksumString(original, 'mysql') },
        { file: '20260302_120000__create_items.sql', checksum: checksumString(latest, 'mysql') },
      ],
    });
    const result = await commandCheck(config);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('Checksum mismatch'))).toBe(true);
  });

  it('allows latest recorded file to have checksum change', async () => {
    const contentA = 'CREATE TABLE users;';
    const checksumA = await setupMigration('20260301_120000__create_users.sql', contentA);

    // Latest file has different content
    await setupMigration('20260302_120000__create_orders.sql', 'MODIFIED CONTENT');

    await setupMetadata({
      migrations: [
        { file: '20260301_120000__create_users.sql', checksum: checksumA },
        { file: '20260302_120000__create_orders.sql', checksum: 'old_checksum' },
      ],
    });

    const config = makeConfig();
    const result = await commandCheck(config);
    expect(result.ok).toBe(true);
  });

  it('fails when a new file is inserted mid-sequence', async () => {
    const contentA = 'CREATE TABLE users;';
    const checksumA = await setupMigration('20260301_120000__create_users.sql', contentA);
    const contentB = 'CREATE TABLE orders;';
    const checksumB = await setupMigration('20260303_120000__create_orders.sql', contentB);

    // Insert a new file between the two recorded files
    await setupMigration('20260302_120000__mid_insert.sql', 'INSERT');

    await setupMetadata({
      migrations: [
        { file: '20260301_120000__create_users.sql', checksum: checksumA },
        { file: '20260303_120000__create_orders.sql', checksum: checksumB },
      ],
    });

    const config = makeConfig();
    const result = await commandCheck(config);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('Mid-sequence insertion'))).toBe(true);
  });

  it('fails when a metadata-recorded file is missing from disk', async () => {
    await setupMetadata({
      migrations: [
        { file: '20260301_120000__missing_file.sql', checksum: 'abc' },
      ],
    });

    // migrations dir exists but the file does not
    const migDir = join(tempDir, 'db', 'migrations');
    await mkdir(migDir, { recursive: true });

    const config = makeConfig();
    const result = await commandCheck(config);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('missing from disk'))).toBe(true);
  });

  // --- DAG mode via config (metadata has no model field) ---

  it('config model=dag: allows mid-sequence insertion when metadata has no model', async () => {
    const contentA = 'CREATE TABLE IF NOT EXISTS users (id INT PRIMARY KEY);';
    const checksumA = await setupMigration('20260311_000001__create_users.sql', contentA);

    const contentB = 'CREATE TABLE IF NOT EXISTS health_records (id INT, user_id INT REFERENCES users(id));';
    const checksumB = await setupMigration('20260313_000003__create_health_records.sql', contentB);

    await setupMigration(
      '20260313_000004__add_health_records_unique.sql',
      'ALTER TABLE health_records ADD CONSTRAINT uq_hr UNIQUE (user_id);',
    );

    await setupMetadata({
      migrations: [
        { file: '20260311_000001__create_users.sql', checksum: checksumA },
        { file: '20260313_000003__create_health_records.sql', checksum: checksumB },
      ],
    });

    const configWithDag = buildConfig({
      model: 'dag',
      migrationsDir: 'db/migrations',
      metadataFile: 'db/.migraguard/metadata.json',
    }, tempDir);
    const result = await commandCheck(configWithDag);
    expect(result.ok).toBe(true);
  });

  it('config model=dag: allows multiple new files', async () => {
    await setupMigration('20260301_120000__file_a.sql', 'CREATE TABLE a (id INT);');
    await setupMigration('20260302_120000__file_b.sql', 'CREATE TABLE b (id INT);');
    await setupMetadata({ migrations: [] });

    const configWithDag = buildConfig({
      model: 'dag',
      migrationsDir: 'db/migrations',
      metadataFile: 'db/.migraguard/metadata.json',
    }, tempDir);
    const result = await commandCheck(configWithDag);
    expect(result.ok).toBe(true);
  });

  // --- DAG mode via metadata ---

  it('DAG: allows multiple new files (no squash enforcement)', async () => {
    await setupMigration('20260301_120000__file_a.sql', 'CREATE TABLE a (id INT);');
    await setupMigration('20260302_120000__file_b.sql', 'CREATE TABLE b (id INT);');
    await setupMetadata({ model: 'dag', modelSince: '20260301_120000__file_a.sql', migrations: [] });

    const config = makeConfig();
    const result = await commandCheck(config);
    expect(result.ok).toBe(true);
  });

  it('DAG: allows leaf node to have checksum change', async () => {
    const usersContent = 'CREATE TABLE IF NOT EXISTS users (id INT PRIMARY KEY);';
    const usersChecksum = checksumString(usersContent, 'postgresql');
    await setupMigration('20260301_100000__create_users.sql', usersContent);

    // posts is a leaf (depends on users) — change its checksum
    await setupMigration(
      '20260302_100000__create_posts.sql',
      'CREATE TABLE IF NOT EXISTS posts (id INT, user_id INT REFERENCES users(id)); -- modified',
    );

    await setupMetadata({
      model: 'dag',
      modelSince: '20260301_100000__create_users.sql',
      migrations: [
        { file: '20260301_100000__create_users.sql', checksum: usersChecksum },
        { file: '20260302_100000__create_posts.sql', checksum: 'old_checksum' },
      ],
    });

    const config = makeConfig();
    const result = await commandCheck(config);
    expect(result.ok).toBe(true);
  });

  it('DAG: fails when non-leaf node has checksum change', async () => {
    // users is non-leaf (posts depends on it) — modify content but keep valid SQL
    await setupMigration(
      '20260301_100000__create_users.sql',
      'CREATE TABLE IF NOT EXISTS users (id INT PRIMARY KEY, extra INT);',
    );

    const postsContent = 'CREATE TABLE IF NOT EXISTS posts (id INT, user_id INT REFERENCES users(id));';
    const postsChecksum = checksumString(postsContent, 'postgresql');
    await setupMigration('20260302_100000__create_posts.sql', postsContent);

    await setupMetadata({
      model: 'dag',
      modelSince: '20260301_100000__create_users.sql',
      migrations: [
        { file: '20260301_100000__create_users.sql', checksum: 'original_checksum' },
        { file: '20260302_100000__create_posts.sql', checksum: postsChecksum },
      ],
    });

    const config = makeConfig();
    const result = await commandCheck(config);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('Checksum mismatch'))).toBe(true);
  });

  // --- State built through the release flow (squash), not written by hand ---

  describe('after each release is recorded by squash', () => {
    async function release(config: ReturnType<typeof makeConfig>, fileName: string, content: string) {
      await setupMigration(fileName, content);
      await commandSquash(config);
    }

    async function edit(fileName: string, content: string) {
      await writeFile(join(tempDir, 'db', 'migrations', fileName), content);
    }

    it('linear: rejects a change to a released file once a newer file exists', async () => {
      const config = makeConfig();
      await release(config, '20260301_120000__a.sql', 'CREATE TABLE IF NOT EXISTS a (id INT);');
      await release(config, '20260302_120000__b.sql', 'CREATE TABLE IF NOT EXISTS b (id INT);');

      await edit('20260302_120000__b.sql', 'CREATE TABLE IF NOT EXISTS b (id INT, x INT);');
      expect((await commandCheck(config)).ok).toBe(true);

      await edit('20260301_120000__a.sql', 'CREATE TABLE IF NOT EXISTS a (id INT, x INT);');
      const result = await commandCheck(config);
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => e.includes('Checksum mismatch for "20260301_120000__a.sql"'))).toBe(true);
    });

    it('DAG via config: a leaf recorded by --record-only may not change; a later leaf may', async () => {
      const config = buildConfig({
        model: 'dag',
        migrationsDir: 'db/migrations',
        metadataFile: 'db/.migraguard/metadata.json',
      }, tempDir);
      await setupMigration('20260301_120000__a.sql', 'CREATE TABLE IF NOT EXISTS a (id INT);');
      await commandSquash(config, { recordOnly: true });
      await release(config, '20260401_120000__b.sql', 'CREATE TABLE IF NOT EXISTS b (id INT);');

      await edit('20260401_120000__b.sql', 'CREATE TABLE IF NOT EXISTS b (id INT, x INT);');
      expect((await commandCheck(config)).ok).toBe(true);

      await edit('20260301_120000__a.sql', 'CREATE TABLE IF NOT EXISTS a (id INT, x INT);');
      const result = await commandCheck(config);
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => e.includes('Checksum mismatch for "20260301_120000__a.sql"'))).toBe(true);
    });

    it('DAG via config: a leaf may change, a file another file depends on may not', async () => {
      const config = buildConfig({
        model: 'dag',
        migrationsDir: 'db/migrations',
        metadataFile: 'db/.migraguard/metadata.json',
      }, tempDir);
      await release(config, '20260301_120000__users.sql', 'CREATE TABLE IF NOT EXISTS users (id INT PRIMARY KEY);');
      await release(config, '20260302_120000__posts.sql', 'CREATE TABLE IF NOT EXISTS posts (id INT, user_id INT REFERENCES users(id));');

      await edit('20260302_120000__posts.sql', 'CREATE TABLE IF NOT EXISTS posts (id INT, user_id INT REFERENCES users(id), x INT);');
      expect((await commandCheck(config)).ok).toBe(true);

      await edit('20260301_120000__users.sql', 'CREATE TABLE IF NOT EXISTS users (id INT PRIMARY KEY, x INT);');
      const result = await commandCheck(config);
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => e.includes('Checksum mismatch for "20260301_120000__users.sql"'))).toBe(true);
    });
  });
});
