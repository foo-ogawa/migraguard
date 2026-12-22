import { style } from '../output.js';
import type { MigraguardConfig } from '../config.js';
import type { Phase } from '../naming.js';
import type { MigrationStatus } from '../db.js';
import { createDb } from '../db.js';
import { deriveGroupState, findIncompletePrerequisite } from '../group-state.js';
import { definedPhasesOf, scanMigrations } from '../scanner.js';
import { checksumFile } from '../checksum.js';

export interface AdvanceOptions {
  group: string;
  phase: Phase;
  status: 'running' | 'completed' | 'failed';
  tag?: string;
  dryRun?: boolean;
}

export interface AdvanceResult {
  success: boolean;
  previousState: string;
  newState: string;
  error?: string;
}

const STATUS_MAP: Record<AdvanceOptions['status'], MigrationStatus> = {
  running: 'running',
  completed: 'applied',
  failed: 'failed',
};

export async function commandAdvance(
  config: MigraguardConfig,
  options: AdvanceOptions,
): Promise<AdvanceResult> {
  const { group, phase, status } = options;
  const db = createDb(config);

  try {
    await db.connect();
    await db.ensureTable();
    await db.acquireAdvisoryLock();

    const allRecords = await db.getAllRecords();
    const currentState = deriveGroupState(allRecords, group);
    const previousState = currentState.state;

    const files = await scanMigrations(config);
    if (![...files, ...allRecords].some((f) => f.groupName === group)) {
      const msg = `Migration group not found: "${group}". Use the full directory name, as group-status shows it.`;
      console.error(style.red(msg));
      return { success: false, previousState, newState: previousState, error: msg };
    }

    const incomplete = findIncompletePrerequisite(currentState, phase, definedPhasesOf(files, group));

    if (incomplete) {
      const msg = `Cannot advance "${group}" to ${phase}:${status} — ${incomplete} is not completed (current state: ${previousState})`;
      console.error(style.red(msg));
      return { success: false, previousState, newState: previousState, error: msg };
    }

    const dbStatus = STATUS_MAP[status];
    const fileName = findPhaseFileName(group, phase, allRecords);

    if (options.dryRun) {
      console.log(style.cyan(`[dry-run] Would advance "${group}" ${phase} → ${status}`));
      console.log(style.cyan(`  File: ${fileName}, current state: ${previousState}`));
      return { success: true, previousState, newState: `${phase}:${status}` };
    }

    // apply compares this checksum with the file, so a later change to it is detected.
    const file = files.find((f) => f.fileName === fileName);
    const checksum = file ? await checksumFile(file.filePath, config.dialect) : '';

    await db.insertRecord(fileName, checksum, dbStatus, {
      migrationClass: 'expand_contract',
      phase,
      groupName: group,
      tag: options.tag,
    });

    const updatedRecords = await db.getAllRecords();
    const newState = deriveGroupState(updatedRecords, group).state;

    console.log(style.green(`Advanced "${group}" ${phase} → ${status} (state: ${previousState} → ${newState})`));
    return { success: true, previousState, newState };
  } finally {
    await db.releaseAdvisoryLock().catch(() => {});
    await db.close();
  }
}

function findPhaseFileName(group: string, phase: Phase, records: import('../db.js').MigrationRecord[]): string {
  const existing = records.find((r) => r.groupName === group && r.phase === phase);
  if (existing) return existing.fileName;

  const phaseNum = { expand: 1, backfill: 2, switch: 3, contract: 4 }[phase];
  return `${group}/${phaseNum}_${phase}.sql`;
}
