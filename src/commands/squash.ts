import { readFile, writeFile, unlink } from 'node:fs/promises';
import { style } from '../output.js';
import type { MigraguardConfig, NamingConfig } from '../config.js';
import { resolveFromConfig } from '../config.js';
import { scanMigrations } from '../scanner.js';
import {
  addEntry, classifyEditability, findInsertedFiles, isDagMode, loadMetadata, saveMetadata, settleFiles, updateEntry,
} from '../metadata.js';
import { checksumString, checksumFile } from '../checksum.js';
import { compareSortKeys, formatFileName } from '../naming.js';
import type { MigrationFile } from '../scanner.js';
import type { MetadataJson } from '../metadata.js';
import { buildDependencyGraphFromFiles } from '../deps.js';
import type { DependencyGraph } from '../deps.js';

function buildSquashedFileName(group: MigrationFile[], naming: NamingConfig): string {
  const latestTimestamp = group[group.length - 1].parsed.timestamp;
  return formatFileName(latestTimestamp, group.map((f) => f.parsed.description).join('_and_'), naming);
}

async function squashGroup(
  config: MigraguardConfig,
  group: MigrationFile[],
  metadata: MetadataJson,
): Promise<MetadataJson> {
  const sorted = [...group].sort((a, b) => compareSortKeys(a.parsed.sortKey, b.parsed.sortKey));

  const contents: string[] = [];
  for (const f of sorted) {
    const content = await readFile(f.filePath, 'utf-8');
    contents.push(`-- Source: ${f.fileName}\n${content}`);
  }
  const merged = contents.join('\n\n');

  const squashedName = buildSquashedFileName(sorted, config.naming);
  const primaryDir = config.migrationsDirs[0];
  const migrationsDir = resolveFromConfig(config, primaryDir);
  const squashedPath = `${migrationsDir}/${squashedName}`;

  await writeFile(squashedPath, merged, 'utf-8');

  for (const f of sorted) {
    await unlink(f.filePath);
  }

  const checksum = checksumString(merged, config.dialect);
  const updated = addEntry(metadata, { file: squashedName, checksum });

  console.log(style.green(`Squashed ${sorted.length} files into: ${primaryDir}/${squashedName}`));
  for (const f of sorted) {
    console.log(style.gray(`  removed: ${f.fileName}`));
  }

  return updated;
}

export interface SquashOptions {
  dryRun?: boolean;
  /**
   * Record every new file in metadata.json as-is, without merging any of them,
   * as released: `modelSince` moves past them so none stays editable.
   */
  recordOnly?: boolean;
}

/**
 * Records new migration files in metadata.json. Files that belong to one
 * release are merged into a single file first: all new files in the linear
 * model, each dependency-connected set of new files in the DAG model. A file
 * with nothing to merge with — and every expand/contract phase file, whose
 * phases must stay separate — is recorded as-is.
 *
 * A recorded file that may still change (the last one, or a leaf in the DAG model) and
 * was fixed after it was recorded gets its current checksum.
 */
export async function commandSquash(config: MigraguardConfig, options?: SquashOptions): Promise<void> {
  const metadata = await loadMetadata(config);
  const files = await scanMigrations(config);
  const metadataFileSet = new Set(metadata.migrations.map((m) => m.file));

  const newFiles = files.filter((f) => !metadataFileSet.has(f.fileName));

  const graph = isDagMode(metadata, config) ? await buildDependencyGraphFromFiles(files, config) : null;
  const recorded = files.filter((f) => metadataFileSet.has(f.fileName));
  const changed = await findChangedEditableFiles(config, metadata, recorded, graph);

  if (newFiles.length === 0 && changed.length === 0) {
    console.log(style.yellow('No new migration files to squash.'));
    return;
  }

  const groups = options?.recordOnly
    ? newFiles.map((f) => [f])
    : releaseGroups(newFiles, graph);

  // Files recorded by --record-only have been released already, whatever their dates.
  if (!graph && !options?.recordOnly) {
    const inserted = findInsertedFiles(groups.map((group) => group[group.length - 1]), recorded);
    if (inserted.length > 0) {
      throw new Error(
        `Cannot record files with a timestamp before the last recorded file: ${inserted.map((f) => f.fileName).join(', ')}. ` +
        'Mid-sequence insertion is not allowed; rename them with a later timestamp.',
      );
    }
  }

  const settled = options?.recordOnly
    ? settleFiles(metadata, newFiles.map((f) => f.fileName))
    : metadata;

  if (options?.dryRun) {
    for (const group of groups) {
      if (group.length >= 2) {
        console.log(style.cyan(`[dry-run] Would squash ${group.length} file(s) into: ${buildSquashedFileName(group, config.naming)}`));
        for (const f of group) console.log(style.cyan(`  ${f.fileName}`));
      } else {
        console.log(style.cyan(`[dry-run] Would record: ${group[0].fileName}`));
      }
    }
    for (const { file } of changed) console.log(style.cyan(`[dry-run] Would update the checksum of: ${file}`));
    if (settled.modelSince !== metadata.modelSince) {
      console.log(style.cyan(`[dry-run] Would set modelSince: ${settled.modelSince}`));
    }
    return;
  }

  let currentMeta = settled;
  for (const { file, checksum } of changed) {
    currentMeta = updateEntry(currentMeta, file, checksum);
    console.log(style.green(`Updated the checksum of: ${file}`));
  }
  for (const group of groups) {
    currentMeta = group.length >= 2
      ? await squashGroup(config, group, currentMeta)
      : await recordFile(config, group[0], currentMeta);
  }
  if (settled.modelSince !== metadata.modelSince) {
    console.log(style.green(`Set modelSince: ${settled.modelSince}`));
  }
  await saveMetadata(config, currentMeta);
}

async function recordFile(config: MigraguardConfig, file: MigrationFile, metadata: MetadataJson): Promise<MetadataJson> {
  const checksum = await checksumFile(file.filePath, config.dialect);
  console.log(style.green(`Recorded: ${file.fileName}`));
  return addEntry(metadata, { file: file.fileName, checksum });
}

/** Recorded files whose content was changed while forward-only still allowed it. */
async function findChangedEditableFiles(
  config: MigraguardConfig,
  metadata: MetadataJson,
  recorded: MigrationFile[],
  graph: DependencyGraph | null,
): Promise<{ file: string; checksum: string }[]> {
  // Seen without the new files: the last recorded file stays open to fixes until they are recorded.
  const names = new Set(recorded.map((f) => f.fileName));
  const recordedGraph = graph && {
    ...graph,
    files: graph.files.filter((f) => names.has(f)),
    edges: graph.edges.filter((e) => names.has(e.from) && names.has(e.to)),
  };
  const { editable } = classifyEditability(recorded, metadata, recordedGraph);

  const changed: { file: string; checksum: string }[] = [];
  for (const f of recorded.filter((r) => editable.has(r.fileName))) {
    const checksum = await checksumFile(f.filePath, config.dialect);
    if (metadata.migrations.some((m) => m.file === f.fileName && m.checksum !== checksum)) {
      changed.push({ file: f.fileName, checksum });
    }
  }
  return changed;
}

function releaseGroups(newFiles: MigrationFile[], graph: DependencyGraph | null): MigrationFile[][] {
  const phaseFiles = newFiles.filter((f) => f.migrationClass === 'expand_contract');
  const safeFiles = newFiles.filter((f) => f.migrationClass === 'safe');

  let safeGroups: MigrationFile[][] = [];
  if (safeFiles.length > 0) {
    safeGroups = graph ? findConnectedComponents(safeFiles, graph) : [safeFiles];
  }
  return [...safeGroups, ...phaseFiles.map((f) => [f])];
}

function findConnectedComponents(
  newFiles: MigrationFile[],
  graph: DependencyGraph,
): MigrationFile[][] {
  const newFileSet = new Set(newFiles.map((f) => f.fileName));

  const neighbors = new Map<string, Set<string>>();
  for (const f of newFiles) {
    neighbors.set(f.fileName, new Set());
  }
  for (const edge of graph.edges) {
    if (newFileSet.has(edge.from) && newFileSet.has(edge.to)) {
      neighbors.get(edge.from)!.add(edge.to);
      neighbors.get(edge.to)!.add(edge.from);
    }
  }

  const visited = new Set<string>();
  const components: MigrationFile[][] = [];
  const fileMap = new Map(newFiles.map((f) => [f.fileName, f]));

  for (const f of newFiles) {
    if (visited.has(f.fileName)) continue;

    const component: MigrationFile[] = [];
    const queue = [f.fileName];
    while (queue.length > 0) {
      const current = queue.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      const mf = fileMap.get(current);
      if (mf) component.push(mf);
      for (const neighbor of neighbors.get(current) ?? []) {
        if (!visited.has(neighbor)) queue.push(neighbor);
      }
    }

    component.sort((a, b) => compareSortKeys(a.parsed.sortKey, b.parsed.sortKey));
    components.push(component);
  }

  return components;
}
