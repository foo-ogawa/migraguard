import { latestRecordOf } from './db.js';
import type { MigrationRecord } from './db.js';

/**
 * What the records of one migration file call for:
 *  - `apply` / `retry` / `reapply`: run it — it has no record, failed, or changed while editable
 *  - `up-to-date` / `resolved`: nothing to do
 *  - `unresolved` / `reverted` / `tampered`: stop — it failed and may no longer change, went
 *    back to a past version, or changed although it may not
 */
export type FileAction =
  | 'apply'
  | 'retry'
  | 'reapply'
  | 'up-to-date'
  | 'resolved'
  | 'unresolved'
  | 'reverted'
  | 'tampered';

export function decideFileAction(
  fileRecords: MigrationRecord[],
  currentChecksum: string,
  isEditable: boolean,
): FileAction {
  const latest = latestRecordOf(fileRecords);
  if (!latest) return 'apply';
  if (latest.status === 'skipped') return 'resolved';
  if (latest.status === 'failed') return isEditable ? 'retry' : 'unresolved';
  if (latest.checksum === currentChecksum) return 'up-to-date';
  if (fileRecords.some((r) => r !== latest && r.checksum === currentChecksum)) return 'reverted';
  return isEditable ? 'reapply' : 'tampered';
}
