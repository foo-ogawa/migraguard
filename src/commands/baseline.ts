import { readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { style } from '../output.js';
import type { MigraguardConfig } from '../config.js';
import { resolveFromConfig } from '../config.js';
import { scanMigrations } from '../scanner.js';
import type { MigrationFile } from '../scanner.js';
import { compareSortKeys } from '../naming.js';
import { checksumFile } from '../checksum.js';
import { createDb, latestRecordOf } from '../db.js';
import type { MigrationRecord } from '../db.js';
import { dumpSchema } from '../dumper.js';
import { loadMetadata, saveMetadata } from '../metadata.js';
import type { MetadataJson, BaselineEntry } from '../metadata.js';
import {
  buildDependencyGraphFromFiles,
  findLeafNodes,
  findTransitiveDependents,
  parseSquashedSources,
} from '../deps.js';
import type { DependencyGraph } from '../deps.js';
import { deriveAllGroupStates, isGroupOpen } from '../group-state.js';

export interface BaselineOptions {
  keepSince?: string[];
  dryRun?: boolean;
}

export interface BaselineResult {
  success: boolean;
  squashedFiles: string[];
  remainingLeaves: string[];
  schemaFile: string;
  error?: string;
}

export async function commandBaseline(
  config: MigraguardConfig,
  options?: BaselineOptions,
): Promise<BaselineResult> {
  const db = createDb(config);

  try {
    await db.connect();
    await db.ensureTable();
    await db.acquireAdvisoryLock();

    const allRecords = await db.getAllRecords();
    const groupStates = deriveAllGroupStates(allRecords);

    const failedGroups = groupStates.filter((gs) => gs.state === 'backfill_failed');
    if (failedGroups.length > 0) {
      const msg = `Cannot baseline: ${failedGroups.length} group(s) in backfill_failed state`;
      console.error(style.red(msg));
      return { success: false, squashedFiles: [], remainingLeaves: [], schemaFile: '', error: msg };
    }

    const openGroups = new Set(
      groupStates.filter(isGroupOpen).map((gs) => gs.groupName),
    );

    const files = await scanMigrations(config);
    const graph = await buildDependencyGraphFromFiles(files, config);
    const keepSince = options?.keepSince ?? [];

    const unknown = keepSince.filter((name) => !files.some((f) => matchesName(f, name)));
    if (unknown.length > 0) {
      const msg = `Cannot baseline: --keep-since names no migration file or group: ${unknown.join(', ')}`;
      console.error(style.red(msg));
      return { success: false, squashedFiles: [], remainingLeaves: [], schemaFile: '', error: msg };
    }

    const keepSet = keepSince.length === 0
      ? new Set(findLeafNodes(graph))
      : computeKeepSet(graph, keepSince, files);

    // A group is kept or squashed as a whole: its phases are the history of one change.
    const keptGroups = new Set([
      ...openGroups,
      ...files.flatMap((f) => (f.groupName && keepSet.has(f.fileName) ? [f.groupName] : [])),
    ]);
    for (const file of files) {
      if (file.groupName && keptGroups.has(file.groupName)) keepSet.add(file.fileName);
    }

    const squashTargets: string[] = [];
    const recordsByFile = new Map<string, MigrationRecord[]>();
    for (const r of allRecords) {
      const list = recordsByFile.get(r.fileName) ?? [];
      list.push(r);
      recordsByFile.set(r.fileName, list);
    }

    for (const file of files) {
      if (keepSet.has(file.fileName)) continue;

      const fileRecords = recordsByFile.get(file.fileName) ?? [];
      const latestRecord = latestRecordOf(fileRecords);
      if (!latestRecord || latestRecord.status !== 'applied') {
        const msg = `Cannot baseline: "${file.fileName}" is not in applied state`;
        console.error(style.red(msg));
        return { success: false, squashedFiles: [], remainingLeaves: [], schemaFile: '', error: msg };
      }

      squashTargets.push(file.fileName);
    }

    if (squashTargets.length === 0) {
      console.log(style.yellow('No files to baseline.'));
      return { success: true, squashedFiles: [], remainingLeaves: [...keepSet], schemaFile: '' };
    }

    if (options?.dryRun) {
      console.log(style.cyan(`[dry-run] Would baseline ${squashTargets.length} file(s) into ${config.schemaFile}:`));
      for (const f of squashTargets) {
        console.log(style.cyan(`  squash: ${f}`));
      }
      console.log(style.cyan(`  Remaining: ${[...keepSet].join(', ') || '(none)'}`));
      return { success: true, squashedFiles: squashTargets, remainingLeaves: [...keepSet], schemaFile: config.schemaFile };
    }

    const schemaContent = await dumpSchema(config);
    const schemaPath = resolveFromConfig(config, config.schemaFile);

    const squashedFiles = files.filter((f) => squashTargets.includes(f.fileName));
    const baselineIncludes: { file: string; checksum: string }[] = [];
    const squashedNames: string[] = [];
    for (const file of squashedFiles) {
      baselineIncludes.push({ file: file.fileName, checksum: await checksumFile(file.filePath, config.dialect) });
      squashedNames.push(file.fileName, ...parseSquashedSources(await readFile(file.filePath, 'utf-8')));
    }

    const now = new Date().toISOString();
    await writeFile(schemaPath, schemaContent, 'utf-8');

    const metadata = await loadMetadata(config);
    const baselineEntry: BaselineEntry = {
      date: now,
      includes: baselineIncludes,
    };
    const updatedMetadata: MetadataJson = {
      ...metadata,
      baselines: [...(metadata.baselines ?? []), baselineEntry],
      migrations: metadata.migrations.filter((m) => !squashTargets.includes(m.file)),
    };
    await saveMetadata(config, updatedMetadata);

    for (const file of squashedFiles) {
      await rm(file.filePath);
      const dir = dirname(file.filePath);
      if (file.groupName && (await readdir(dir)).length === 0) await rmdir(dir);
    }

    await rewriteDependsOnReferences(files.filter((f) => keepSet.has(f.fileName)), squashedNames);

    console.log(style.green(`Baseline completed: ${squashTargets.length} file(s) squashed into ${config.schemaFile}`));
    for (const f of squashTargets) {
      console.log(style.gray(`  squashed: ${f}`));
    }

    return {
      success: true,
      squashedFiles: squashTargets,
      remainingLeaves: [...keepSet],
      schemaFile: config.schemaFile,
    };
  } finally {
    await db.releaseAdvisoryLock().catch(() => {});
    await db.close();
  }
}

function matchesName(file: MigrationFile, name: string): boolean {
  return file.fileName === name || file.groupName === name;
}

/** The named files and groups, everything dated from them on, and what depends on them. */
function computeKeepSet(graph: DependencyGraph, keepSince: string[], files: MigrationFile[]): Set<string> {
  const keepSet = new Set<string>();
  for (const name of keepSince) {
    for (const cutpoint of files.filter((f) => matchesName(f, name))) {
      for (const f of files) {
        if (compareSortKeys(f.parsed.sortKey, cutpoint.parsed.sortKey) >= 0) keepSet.add(f.fileName);
      }
      for (const dependent of findTransitiveDependents(graph, cutpoint.fileName)) keepSet.add(dependent);
    }
  }
  return keepSet;
}

/** Points the references of the kept files to files that are now part of the baseline. */
async function rewriteDependsOnReferences(keptFiles: MigrationFile[], squashedNames: string[]): Promise<void> {
  for (const file of keptFiles) {
    const content = await readFile(file.filePath, 'utf-8');
    let updated = content;
    let changed = false;

    for (const squashed of squashedNames) {
      const pattern = new RegExp(
        `(--\\s*migraguard:depends-on\\s+)${escapeRegExp(squashed)}(\\s|$)`,
        'g',
      );
      if (pattern.test(updated)) {
        updated = updated.replace(pattern, '$1baseline$2');
        changed = true;
      }
    }

    if (changed) {
      await writeFile(file.filePath, updated, 'utf-8');
    }
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
