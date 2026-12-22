import { readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { MigraguardConfig } from './config.js';
import { resolveFromConfig } from './config.js';
import { style } from './output.js';
import {
  parseFileName,
  parseGroupDirName,
  parsePhaseFileName,
  compareSortKeys,
} from './naming.js';
import type { ParsedFileName, Phase, ParsedPhaseFile } from './naming.js';

export type MigrationClass = 'safe' | 'expand_contract';

export interface MigrationFile {
  fileName: string;
  filePath: string;
  sourceDir: string;
  parsed: ParsedFileName;
  migrationClass: MigrationClass;
  phase?: Phase;
  groupName?: string;
  phaseFiles?: ParsedPhaseFile[];
}

interface DirScan {
  files: MigrationFile[];
  /** Entries that look like migrations but would never be applied, with the reason. */
  invalid: string[];
}

function scanGroupDir(entries: string[]): { phases: ParsedPhaseFile[]; others: string[] } {
  const phases: ParsedPhaseFile[] = [];
  const others: string[] = [];
  for (const entry of entries) {
    if (entry.startsWith('.')) continue;
    const parsed = parsePhaseFileName(entry);
    if (parsed) phases.push(parsed);
    else if (entry.endsWith('.sql')) others.push(entry);
  }
  phases.sort((a, b) => a.order - b.order);
  return { phases, others };
}

/** Returns undefined when the directory does not exist. */
async function scanOneDir(
  dirPath: string,
  sourceDir: string,
  naming: MigraguardConfig['naming'],
): Promise<DirScan | undefined> {
  let entries: string[];
  try {
    entries = await readdir(dirPath);
  } catch (err: unknown) {
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw err;
  }

  const files: MigrationFile[] = [];
  const invalid: string[] = [];
  for (const entry of entries) {
    if (entry.startsWith('.')) continue; // written by the system, like the ._ files of macOS
    const entryPath = resolve(dirPath, entry);

    if (entry.endsWith('.sql')) {
      const parsed = parseFileName(entry, naming);
      if (!parsed) {
        invalid.push(`${sourceDir}/${entry}: the name does not match naming.pattern "${naming.pattern}"`);
        continue;
      }
      files.push({
        fileName: entry,
        filePath: entryPath,
        sourceDir,
        parsed,
        migrationClass: 'safe',
      });
      continue;
    }

    const entryStat = await stat(entryPath).catch(() => null);
    if (!entryStat?.isDirectory()) continue;

    const { phases, others } = scanGroupDir(await readdir(entryPath));
    const groupParsed = parseGroupDirName(entry, naming);
    if (!groupParsed) {
      if (phases.length > 0) {
        invalid.push(`${sourceDir}/${entry}/: the name does not match naming.pattern "${naming.pattern}"`);
      }
      continue;
    }
    for (const other of others) {
      invalid.push(`${sourceDir}/${entry}/${other}: not a phase file (1_expand.sql, 2_backfill.sql, 3_switch.sql, 4_contract.sql)`);
    }

    for (const pf of phases) {
      const phaseFileName = `${entry}/${pf.fileName}`;
      files.push({
        fileName: phaseFileName,
        filePath: resolve(entryPath, pf.fileName),
        sourceDir,
        parsed: { ...groupParsed, fullName: phaseFileName },
        migrationClass: 'expand_contract',
        phase: pf.phase,
        groupName: entry,
        phaseFiles: phases,
      });
    }
  }
  return { files, invalid };
}

export interface ScanOptions {
  /** For the commands that create the first migration: the directory may not exist yet. */
  allowNoDirectory?: boolean;
}

/**
 * Finds the migration files, in the order of their names. A file that would silently be
 * left out — by its name, or because another directory has a file of the same name — is
 * an error, since no command would check or apply it.
 */
export async function scanMigrations(config: MigraguardConfig, options?: ScanOptions): Promise<MigrationFile[]> {
  const allFiles: MigrationFile[] = [];
  const invalid: string[] = [];
  const missingDirs: string[] = [];

  for (const dir of config.migrationsDirs) {
    const scan = await scanOneDir(resolveFromConfig(config, dir), dir, config.naming);
    if (!scan) {
      missingDirs.push(dir);
      continue;
    }
    allFiles.push(...scan.files);
    invalid.push(...scan.invalid);
  }

  if (missingDirs.length === config.migrationsDirs.length) {
    if (options?.allowNoDirectory) return [];
    throw new Error(
      `No migrations directory found: ${missingDirs.join(', ')} (relative to ${config.configDir}). ` +
      'Create it, or correct migrationsDirs.',
    );
  }
  // Git does not keep a directory that squash has emptied, so one missing among others is normal.
  if (missingDirs.length > 0) {
    console.error(style.yellow(`Warning: migrations directory not found: ${missingDirs.join(', ')}`));
  }

  const byName = new Map<string, MigrationFile>();
  for (const file of allFiles) {
    const other = byName.get(file.fileName);
    if (other) {
      invalid.push(`${file.sourceDir}/${file.fileName}: ${other.sourceDir} has a file of the same name; rename one`);
    }
    byName.set(file.fileName, file);
  }

  if (invalid.length > 0) {
    throw new Error(
      `Migration files that would not be applied:\n${invalid.map((line) => `  ${line}`).join('\n')}\n` +
      'Rename them, or move files that are not migrations out of migrationsDirs.',
    );
  }

  allFiles.sort((a, b) => compareSortKeys(a.parsed.sortKey, b.parsed.sortKey));
  return allFiles;
}

/** The phases a migration group has files for. */
export function definedPhasesOf(files: MigrationFile[], groupName: string): Set<Phase> {
  return new Set(files.flatMap((f) => (f.groupName === groupName && f.phase ? [f.phase] : [])));
}

/**
 * The group columns a record of this file carries. They follow from the name alone, so
 * they are also known for files that a baseline has removed.
 */
export function groupRecordOptions(
  fileName: string,
): { migrationClass?: MigrationClass; phase?: Phase; groupName?: string } {
  const slash = fileName.lastIndexOf('/');
  const phase = slash > 0 ? parsePhaseFileName(fileName.slice(slash + 1))?.phase : undefined;
  return phase ? { migrationClass: 'expand_contract', phase, groupName: fileName.slice(0, slash) } : {};
}
