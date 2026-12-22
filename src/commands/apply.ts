import { writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { style } from '../output.js';
import type { MigraguardConfig } from '../config.js';
import { resolveFromConfig } from '../config.js';
import { definedPhasesOf, groupRecordOptions, scanMigrations } from '../scanner.js';
import { checksumFile } from '../checksum.js';
import { createDb, latestRecordOf, safeGetAllRecords } from '../db.js';
import type { InsertRecordOptions, MigrationStatus } from '../db.js';
import { executeSqlFile, restoreSchemaFile } from '../executor.js';
import type { SqlExecResult } from '../executor.js';
import { decideFileAction } from '../file-action.js';
import type { FileAction } from '../file-action.js';
import { comparableSchema, dumpSchema } from '../dumper.js';
import { loadMetadata, isDagMode, classifyEditability } from '../metadata.js';
import {
  buildDependencyGraphFromFiles,
  describeCycles,
  topologicalSort,
  findTransitiveDependents,
} from '../deps.js';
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

export interface ApplyOptions {
  withDriftCheck?: boolean;
  fromBaseline?: boolean;
  tag?: string;
  dryRun?: boolean;
}

export async function commandApply(config: MigraguardConfig, options?: ApplyOptions): Promise<ApplyResult> {
  const result: ApplyResult = { applied: [], skipped: [], failed: null, blocked: [], errors: [] };
  const driftCheck = options?.withDriftCheck ?? false;
  const dryRun = options?.dryRun ?? false;
  const tag = options?.tag;
  let held = false;

  if (driftCheck) {
    const schemaPath = resolveFromConfig(config, config.schemaFile);
    if (existsSync(schemaPath)) {
      console.log(style.blue('Drift check: comparing DB schema with saved schema...'));
      const savedSchema = comparableSchema(await readFile(schemaPath, 'utf-8'), config.dialect);
      const currentSchema = comparableSchema(await dumpSchema(config), config.dialect);
      if (savedSchema !== currentSchema) {
        result.errors.push('Schema drift detected: current DB schema does not match saved schema.sql. Aborting apply.');
        console.error(style.red('✗ Schema drift detected. Aborting apply.'));
        return result;
      }
      console.log(style.green('  ✓ Schema in sync.'));
    }
  }

  const metadata = await loadMetadata(config);
  const files = await scanMigrations(config);
  const graph = isDagMode(metadata, config) ? await buildDependencyGraphFromFiles(files, config) : null;
  const cycles = graph ? describeCycles(graph) : [];
  if (cycles.length > 0) throw new Error(cycles.join('\n'));
  const orderedFileNames = (graph && topologicalSort(graph)) ?? files.map((f) => f.fileName);

  const db = createDb(config);

  try {
    await db.connect();
    await db.acquireAdvisoryLock();

    // The schema dump holds schema_migrations as well, so it goes first.
    if (options?.fromBaseline && !await restoreBaselineSchema(config, db.connectionLost, dryRun, result)) {
      return result;
    }
    if (!dryRun) await db.ensureTable();

    const records = await safeGetAllRecords(db);

    // Records are kept here as they are written: the lock keeps other runs out, and a dry run
    // sees the records a real run would have written.
    const record = async (
      fileName: string, checksum: string, status: MigrationStatus, opts: InsertRecordOptions,
    ): Promise<void> => {
      if (!dryRun) await db.insertRecord(fileName, checksum, status, opts);
      const appliedAt = records.reduce((t, r) => (r.appliedAt > t ? r.appliedAt : t), new Date());
      records.push({
        fileName, checksum, status, appliedAt,
        resolvedAt: null,
        migrationClass: opts.migrationClass ?? 'safe',
        phase: opts.phase ?? null,
        groupName: opts.groupName ?? null,
        tag: opts.tag ?? null,
      });
    };

    if (options?.fromBaseline && metadata.baselines) {
      const included = metadata.baselines.flatMap((b) => b.includes);
      for (const inc of included) {
        await record(inc.file, inc.checksum, 'applied', { ...groupRecordOptions(inc.file), tag });
        if (!dryRun) result.applied.push(inc.file);
      }
      console.log(dryRun
        ? style.cyan(`[dry-run] ${included.length} baselined file(s) would be recorded as applied`)
        : style.green(`  ✓ Recorded ${included.length} baselined file(s)`));
    }

    if (files.length === 0) {
      if (!options?.fromBaseline) console.log(style.yellow('No migration files found.'));
      return result;
    }

    const fileMap = new Map(files.map((f) => [f.fileName, f]));
    const { editable } = classifyEditability(files, metadata, graph);
    const blockedSet = new Set<string>();
    const executed: string[] = [];
    const stopped: string[] = [];

    for (const fileName of orderedFileNames) {
      const file = fileMap.get(fileName);
      if (!file) continue;

      if (blockedSet.has(fileName)) {
        result.blocked.push(fileName);
        console.log(style.gray(`  ⊘ blocked: ${fileName}`));
        continue;
      }

      if (file.phase === 'backfill') {
        result.skipped.push(fileName);
        continue;
      }

      if (file.groupName && file.phase && file.phase !== 'expand') {
        const state = deriveGroupState(records, file.groupName);
        if (!isPhaseComplete(state, file.phase)) {
          const incomplete = findIncompletePrerequisite(
            state, file.phase, definedPhasesOf(files, file.groupName),
          );
          // The contract removes what the running application may still read, so it waits
          // for a later run than the phases before it.
          const advancedInThisRun = file.phase === 'contract' &&
            executed.some((f) => fileMap.get(f)?.groupName === file.groupName);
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
            } else if (incomplete && state.phases[incomplete]?.status === 'skipped') {
              console.log(style.yellow(
                `    ${incomplete} was resolved without being applied. Once its changes are in the database, ` +
                `record it: migraguard advance ${file.groupName} ${incomplete} completed`,
              ));
            }
            continue;
          }
        }
      }

      const fileRecords = records.filter((r) => r.fileName === fileName);
      const unapplied = latestRecordOf(fileRecords)?.status !== 'applied';

      if (graph && (file.migrationClass === 'safe' || unapplied)) {
        const groups = new Set(
          graph.edges
            .filter((e) => e.from === fileName)
            .flatMap((e) => fileMap.get(e.to)?.groupName ?? [])
            .filter((name) => name !== file.groupName),
        );
        if ([...groups].some((name) => deriveGroupState(records, name).state !== 'contract_completed')) {
          result.blocked.push(fileName);
          console.log(style.yellow(`  ⊘ blocked (group not completed): ${fileName}`));
          if (unapplied) {
            for (const dep of findTransitiveDependents(graph, fileName)) blockedSet.add(dep);
          }
          continue;
        }
      }

      const checksum = await checksumFile(file.filePath, config.dialect);
      const action = decideFileAction(fileRecords, checksum, editable.has(fileName));
      const error = await runFileAction(action, fileName, result, async () => {
        const execution: SqlExecResult = dryRun
          ? { success: true, stdout: '', stderr: '' }
          : await executeSqlFile(config, file.filePath, { connectionLost: db.connectionLost });
        await record(fileName, checksum, execution.success ? 'applied' : 'failed', {
          ...groupRecordOptions(fileName), tag,
        });
        if (execution.success) executed.push(fileName);
        return execution;
      }, dryRun);

      if (error) {
        stopped.push(error);
        if (!graph) break;
        for (const dep of findTransitiveDependents(graph, fileName)) blockedSet.add(dep);
      }
    }

    if (dryRun) {
      printDryRun(executed, stopped, held);
      return { ...result, skipped: [], blocked: [], failed: null };
    }
    result.applied.push(...executed);
    result.errors.push(...stopped);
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

const RUN_LABELS = {
  apply: { note: '', done: 'applied', failed: 'failed', error: 'Failed to apply' },
  retry: { note: 'retrying failed', done: 'applied (retry)', failed: 'retry failed', error: 'Retry failed for' },
  reapply: { note: 're-applying (changed)', done: 'applied (re-apply)', failed: 're-apply failed', error: 'Re-apply failed for' },
} as const;

/** Carries out the action for one file. Returns the error that stops the run at it, if any. */
async function runFileAction(
  action: FileAction,
  fileName: string,
  result: ApplyResult,
  execute: () => Promise<SqlExecResult>,
  dryRun: boolean,
): Promise<string | undefined> {
  switch (action) {
    case 'up-to-date':
      result.skipped.push(fileName);
      return undefined;
    case 'resolved':
      result.skipped.push(fileName);
      console.log(style.gray(`  − skipped (resolved): ${fileName}`));
      return undefined;
    case 'apply':
    case 'retry':
    case 'reapply': {
      const label = RUN_LABELS[action];
      if (label.note) console.log(style.yellow(`  ↻ ${label.note}: ${fileName}`));
      const { success, stderr } = await execute();
      if (success) {
        if (!dryRun) console.log(style.green(`  ✓ ${label.done}: ${fileName}`));
        return undefined;
      }
      result.failed ??= fileName;
      console.error(style.red(`  ✗ ${label.failed}: ${fileName}`));
      if (stderr) console.error(style.red(`    ${stderr.trim()}`));
      return `${label.error} ${fileName}: ${stderr}`;
    }
    case 'unresolved':
      result.failed ??= fileName;
      console.error(style.red(`  ✗ unresolved: ${fileName}`));
      return `Unresolved failed migration: "${fileName}". ` +
        `Use "migraguard resolve ${fileName}" or squash to fix.`;
    case 'reverted':
      result.failed ??= fileName;
      console.error(style.red(`  ✗ ancestor revert: ${fileName}`));
      return `Ancestor revert detected for "${fileName}": ` +
        `current checksum matches a past version, not the latest.`;
    case 'tampered':
      result.failed ??= fileName;
      console.error(style.red(`  ✗ tampered: ${fileName}`));
      return `Tampering detected: "${fileName}" has been modified ` +
        `but is not an editable migration file.`;
  }
}

function printDryRun(executed: string[], stopped: string[], held: boolean): void {
  if (executed.length > 0) {
    console.log(style.cyan(`[dry-run] ${executed.length} migration(s) would be applied:`));
    for (const f of executed) console.log(style.cyan(`  ${f}`));
  } else if (stopped.length === 0) {
    console.log(style.green(held
      ? 'No migrations to apply until the phases above can proceed.'
      : 'All migrations are up to date.'));
  }
  for (const error of stopped) console.log(style.yellow(`[dry-run] apply would stop: ${error}`));
}

/** Restores schema.sql for `--from-baseline`. Returns whether the run may continue. */
async function restoreBaselineSchema(
  config: MigraguardConfig,
  connectionLost: AbortSignal,
  dryRun: boolean,
  result: ApplyResult,
): Promise<boolean> {
  const schemaPath = resolveFromConfig(config, config.schemaFile);
  const fail = (message: string): boolean => {
    result.errors.push(message);
    console.error(style.red(`  ✗ ${message}`));
    return false;
  };

  if (!existsSync(schemaPath)) return fail('No schema.sql found. Cannot apply from baseline.');
  if (dryRun) {
    console.log(style.cyan(`[dry-run] ${config.schemaFile} would be applied to the database`));
    return true;
  }

  console.log(style.blue('Applying baseline schema...'));
  const restored = await restoreSchemaFile(config, schemaPath, { connectionLost });
  if (!restored.success) {
    return fail(
      `Failed to apply baseline schema: ${restored.stderr.trim()}\n` +
      '    --from-baseline needs an empty database. Nothing was recorded and no migration was applied.',
    );
  }
  console.log(style.green('  ✓ baseline schema applied'));
  return true;
}
