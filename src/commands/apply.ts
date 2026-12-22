import { writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { style } from '../output.js';
import type { MigraguardConfig } from '../config.js';
import { resolveFromConfig } from '../config.js';
import { definedPhasesOf, scanMigrations } from '../scanner.js';
import { checksumFile } from '../checksum.js';
import { createDb, latestRecordOf } from '../db.js';
import type { MigraguardDbAdapter, MigrationRecord, InsertRecordOptions } from '../db.js';
import { executeSqlFile } from '../executor.js';
import { dumpSchema } from '../dumper.js';
import { loadMetadata, isDagMode, classifyEditability } from '../metadata.js';
import type { MetadataJson } from '../metadata.js';
import {
  buildDependencyGraph,
  topologicalSort,
  findTransitiveDependents,
} from '../deps.js';
import type { DependencyGraph } from '../deps.js';
import {
  deriveGroupState,
  findIncompletePrerequisite,
  isPhaseComplete,
} from '../group-state.js';

export interface ApplyResult {
  applied: string[];
  skipped: string[];
  failed: string | null;
  blocked: string[];
  errors: string[];
}

function getPastChecksums(records: MigrationRecord[], latestRecord: MigrationRecord): Set<string> {
  const past = new Set<string>();
  for (const r of records) {
    if (r !== latestRecord) {
      past.add(r.checksum);
    }
  }
  return past;
}

export interface ApplyOptions {
  withDriftCheck?: boolean;
  fromBaseline?: boolean;
  tag?: string;
  dryRun?: boolean;
}

export async function commandApply(config: MigraguardConfig, options?: ApplyOptions): Promise<ApplyResult> {
  const result: ApplyResult = { applied: [], skipped: [], failed: null, blocked: [], errors: [] };
  const driftCheck = options?.withDriftCheck ?? false;
  let held = false;

  if (driftCheck) {
    const schemaPath = resolveFromConfig(config, config.schemaFile);
    if (existsSync(schemaPath)) {
      console.log(style.blue('Drift check: comparing DB schema with saved schema...'));
      const savedSchema = await readFile(schemaPath, 'utf-8');
      const currentSchema = await dumpSchema(config);
      if (savedSchema !== currentSchema) {
        result.errors.push('Schema drift detected: current DB schema does not match saved schema.sql. Aborting apply.');
        console.error(style.red('✗ Schema drift detected. Aborting apply.'));
        return result;
      }
      console.log(style.green('  ✓ Schema in sync.'));
    }
  }

  const metadata = await loadMetadata(config);
  const dag = isDagMode(metadata, config);

  let graph: DependencyGraph | null = null;

  if (dag) {
    graph = await buildDependencyGraph(config);
  }

  const db = createDb(config);

  try {
    await db.connect();
    await db.ensureTable();
    await db.acquireAdvisoryLock();

    if (options?.fromBaseline) {
      await applyFromBaseline(config, db, metadata, result, options?.tag);
    }

    const files = await scanMigrations(config);
    if (files.length === 0 && !options?.fromBaseline) {
      console.log(style.yellow('No migration files found.'));
      return result;
    }
    if (files.length === 0) return result;

    const allRecords = await db.getAllRecords();
    const recordsByFile = new Map<string, MigrationRecord[]>();
    for (const r of allRecords) {
      const list = recordsByFile.get(r.fileName) ?? [];
      list.push(r);
      recordsByFile.set(r.fileName, list);
    }

    let orderedFileNames: string[];
    if (dag && graph) {
      const sorted = topologicalSort(graph);
      orderedFileNames = sorted ?? files.map((f) => f.fileName);
    } else {
      orderedFileNames = files.map((f) => f.fileName);
    }

    const fileMap = new Map(files.map((f) => [f.fileName, f]));

    if (options?.dryRun) {
      const pending: string[] = [];
      for (const fileName of orderedFileNames) {
        const fileRecords = recordsByFile.get(fileName) ?? [];
        const latestRecord = latestRecordOf(fileRecords);
        if (!latestRecord || latestRecord.status === 'failed') {
          pending.push(fileName);
        }
      }
      if (pending.length === 0) {
        console.log(style.green('All migrations are up to date.'));
      } else {
        console.log(style.cyan(`[dry-run] ${pending.length} migration(s) would be applied:`));
        for (const f of pending) {
          console.log(style.cyan(`  ${f}`));
        }
      }
      return result;
    }

    const { editable } = classifyEditability(files, metadata, graph);
    const blockedSet = new Set<string>();

    for (const fileName of orderedFileNames) {
      const file = fileMap.get(fileName);
      if (!file) continue;

      if (blockedSet.has(fileName)) {
        result.blocked.push(fileName);
        console.log(style.gray(`  ⊘ blocked: ${fileName}`));
        continue;
      }

      if (file.migrationClass === 'expand_contract' && file.phase === 'backfill') {
        result.skipped.push(fileName);
        continue;
      }

      if (file.migrationClass === 'expand_contract' && file.groupName && file.phase) {
        if (file.phase !== 'expand') {
          const state = deriveGroupState(await db.getAllRecords(), file.groupName);
          if (!isPhaseComplete(state, file.phase)) {
            const incomplete = findIncompletePrerequisite(
              state, file.phase, definedPhasesOf(files, file.groupName),
            );
            // The contract removes what the running application may still read, so it waits
            // for a later run than the phases before it.
            const advancedInThisRun = file.phase === 'contract' &&
              result.applied.some((f) => fileMap.get(f)?.groupName === file.groupName);
            if (incomplete || advancedInThisRun) {
              result.skipped.push(fileName);
              held = true;
              console.log(style.yellow(`  − skipped: ${fileName} — ${
                incomplete ? `${incomplete} is not completed` : 'an earlier phase was applied in this run'
              }`));
              if (incomplete === 'backfill') {
                console.log(style.yellow(
                  `    Run the backfill, then record it: migraguard advance ${file.groupName} backfill completed`,
                ));
              }
              continue;
            }
          }
        }
      }

      const fileRecords = recordsByFile.get(file.fileName) ?? [];
      const latestRecord = latestRecordOf(fileRecords);
      const unapplied = latestRecord?.status !== 'applied';

      if (graph && (file.migrationClass === 'safe' || unapplied)) {
        const groups = new Set(
          graph.edges
            .filter((e) => e.from === fileName)
            .flatMap((e) => fileMap.get(e.to)?.groupName ?? [])
            .filter((name) => name !== file.groupName),
        );
        if (groups.size > 0) {
          const records = await db.getAllRecords();
          if ([...groups].some((name) => deriveGroupState(records, name).state !== 'contract_completed')) {
            result.blocked.push(fileName);
            console.log(style.yellow(`  ⊘ blocked (group not completed): ${fileName}`));
            if (unapplied) {
              for (const dep of findTransitiveDependents(graph, fileName)) blockedSet.add(dep);
            }
            continue;
          }
        }
      }

      const currentChecksum = await checksumFile(file.filePath, config.dialect);
      const isEditable = editable.has(file.fileName);

      const insertOpts: InsertRecordOptions | undefined =
        file.migrationClass === 'expand_contract'
          ? { migrationClass: 'expand_contract', phase: file.phase, groupName: file.groupName, tag: options?.tag }
          : options?.tag ? { tag: options.tag } : undefined;

      const applyResult = await processFile(
        config, db, file.filePath, file.fileName,
        fileRecords, latestRecord, currentChecksum, isEditable,
        result, insertOpts,
      );

      if (applyResult === 'error') {
        if (dag && graph) {
          const dependents = findTransitiveDependents(graph, file.fileName);
          for (const dep of dependents) blockedSet.add(dep);
        } else {
          break;
        }
      }
    }
  } finally {
    await db.close();
  }

  if (result.errors.length === 0) {
    if (result.applied.length > 0) {
      console.log(style.green(`\n✓ Applied ${result.applied.length} migration(s).`));
    } else if (held) {
      console.log(style.green('\n✓ No migrations to apply until the phases above can proceed.'));
    } else {
      console.log(style.green('\n✓ All migrations are up to date.'));
    }

    if (driftCheck && result.applied.length > 0) {
      console.log(style.blue('Updating schema dump after apply...'));
      const newSchema = await dumpSchema(config);
      const schemaPath = resolveFromConfig(config, config.schemaFile);
      await writeFile(schemaPath, newSchema, 'utf-8');
      console.log(style.green(`  ✓ Updated: ${config.schemaFile}`));
    }
  } else {
    console.error(style.red(`\n✗ Apply stopped due to errors.`));
  }

  return result;
}

type FileAction = 'ok' | 'error';

async function processFile(
  config: MigraguardConfig,
  db: MigraguardDbAdapter,
  filePath: string,
  fileName: string,
  fileRecords: MigrationRecord[],
  latestRecord: MigrationRecord | undefined,
  currentChecksum: string,
  isEditable: boolean,
  result: ApplyResult,
  insertOpts?: InsertRecordOptions,
): Promise<FileAction> {
  if (!latestRecord) {
    const psqlResult = await executeSqlFile(config, filePath);
    if (psqlResult.success) {
      await db.insertRecord(fileName, currentChecksum, 'applied', insertOpts);
      result.applied.push(fileName);
      console.log(style.green(`  ✓ applied: ${fileName}`));
      return 'ok';
    } else {
      await db.insertRecord(fileName, currentChecksum, 'failed', insertOpts);
      result.failed = result.failed ?? fileName;
      result.errors.push(`Failed to apply ${fileName}: ${psqlResult.stderr}`);
      console.error(style.red(`  ✗ failed: ${fileName}`));
      if (psqlResult.stderr) console.error(style.red(`    ${psqlResult.stderr.trim()}`));
      return 'error';
    }
  }

  if (latestRecord.status === 'skipped') {
    result.skipped.push(fileName);
    console.log(style.gray(`  − skipped (resolved): ${fileName}`));
    return 'ok';
  }

  if (latestRecord.status === 'failed') {
    if (isEditable) {
      console.log(style.yellow(`  ↻ retrying failed: ${fileName}`));
      const psqlResult = await executeSqlFile(config, filePath);
      if (psqlResult.success) {
        await db.insertRecord(fileName, currentChecksum, 'applied', insertOpts);
        result.applied.push(fileName);
        console.log(style.green(`  ✓ applied (retry): ${fileName}`));
        return 'ok';
      } else {
        await db.insertRecord(fileName, currentChecksum, 'failed', insertOpts);
        result.failed = result.failed ?? fileName;
        result.errors.push(`Retry failed for ${fileName}: ${psqlResult.stderr}`);
        console.error(style.red(`  ✗ retry failed: ${fileName}`));
        return 'error';
      }
    } else {
      result.failed = result.failed ?? fileName;
      result.errors.push(
        `Unresolved failed migration: "${fileName}". ` +
        `Use "migraguard resolve ${fileName}" or squash to fix.`,
      );
      console.error(style.red(`  ✗ unresolved: ${fileName}`));
      return 'error';
    }
  }

  if (latestRecord.checksum === currentChecksum) {
    result.skipped.push(fileName);
    return 'ok';
  }

  const pastChecksums = getPastChecksums(fileRecords, latestRecord);
  if (pastChecksums.has(currentChecksum)) {
    result.failed = result.failed ?? fileName;
    result.errors.push(
      `Ancestor revert detected for "${fileName}": ` +
      `current checksum matches a past version, not the latest.`,
    );
    console.error(style.red(`  ✗ ancestor revert: ${fileName}`));
    return 'error';
  }

  if (isEditable) {
    console.log(style.yellow(`  ↻ re-applying (changed): ${fileName}`));
    const psqlResult = await executeSqlFile(config, filePath);
    if (psqlResult.success) {
      await db.insertRecord(fileName, currentChecksum, 'applied', insertOpts);
      result.applied.push(fileName);
      console.log(style.green(`  ✓ applied (re-apply): ${fileName}`));
      return 'ok';
    } else {
      await db.insertRecord(fileName, currentChecksum, 'failed', insertOpts);
      result.failed = result.failed ?? fileName;
      result.errors.push(`Re-apply failed for ${fileName}: ${psqlResult.stderr}`);
      console.error(style.red(`  ✗ re-apply failed: ${fileName}`));
      return 'error';
    }
  } else {
    result.failed = result.failed ?? fileName;
    result.errors.push(
      `Tampering detected: "${fileName}" has been modified ` +
      `but is not an editable migration file.`,
    );
    console.error(style.red(`  ✗ tampered: ${fileName}`));
    return 'error';
  }
}

async function applyFromBaseline(
  config: MigraguardConfig,
  db: MigraguardDbAdapter,
  metadata: MetadataJson,
  result: ApplyResult,
  tag?: string,
): Promise<void> {
  const schemaPath = resolveFromConfig(config, config.schemaFile);
  if (!existsSync(schemaPath)) {
    result.errors.push('No schema.sql found. Cannot apply from baseline.');
    return;
  }

  console.log(style.blue('Applying baseline schema...'));
  const { executeSqlFile: execSql } = await import('../executor.js');
  const psqlResult = await execSql(config, schemaPath);
  if (!psqlResult.success) {
    result.errors.push(`Failed to apply baseline schema: ${psqlResult.stderr}`);
    console.error(style.red(`  ✗ baseline schema apply failed`));
    return;
  }
  console.log(style.green('  ✓ baseline schema applied'));

  if (metadata.baselines) {
    const insertOpts = tag ? { tag } : undefined;
    for (const baseline of metadata.baselines) {
      for (const inc of baseline.includes) {
        await db.insertRecord(inc.file, inc.checksum, 'applied', insertOpts);
        result.applied.push(inc.file);
      }
    }
    console.log(style.green(`  ✓ Recorded ${metadata.baselines.reduce((n, b) => n + b.includes.length, 0)} baselined file(s)`));
  }
}
