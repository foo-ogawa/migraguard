import { style } from '../output.js';
import type { MigraguardConfig } from '../config.js';
import { createDb, latestRecordOf } from '../db.js';

export interface ResolveOptions {
  dryRun?: boolean;
}

export async function commandResolve(config: MigraguardConfig, fileName: string, options?: ResolveOptions): Promise<void> {
  const db = createDb(config);

  try {
    await db.connect();
    await db.ensureTable();

    const records = await db.getRecordsForFile(fileName);
    const latestRecord = latestRecordOf(records);
    if (!latestRecord) {
      throw new Error(`No records found for "${fileName}" in schema_migrations.`);
    }

    if (latestRecord.status !== 'failed') {
      throw new Error(
        `Cannot resolve "${fileName}": latest status is "${latestRecord.status}", expected "failed".`,
      );
    }

    if (options?.dryRun) {
      console.log(style.cyan(`[dry-run] Would resolve: "${fileName}" → mark as skipped`));
      console.log(style.cyan(`  Current status: ${latestRecord.status}, checksum: ${latestRecord.checksum}`));
      return;
    }

    await db.insertRecord(fileName, latestRecord.checksum, 'skipped', {
      migrationClass: latestRecord.migrationClass,
      phase: latestRecord.phase ?? undefined,
      groupName: latestRecord.groupName ?? undefined,
    });
    console.log(style.green(`✓ Resolved: "${fileName}" marked as skipped.`));
    console.log(style.gray(`  Ensure a subsequent forward migration covers the intended changes.`));
  } finally {
    await db.close();
  }
}
