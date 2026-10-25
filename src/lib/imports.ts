import { MAX_FILE_NAME_LENGTH, type ImportBatch, type NewImportBatch, type NewTransaction } from './types';

/** Cut to what the rules allow, not inside an emoji. */
function capFileName(s: string): string {
  return s.length <= MAX_FILE_NAME_LENGTH ? s : s.slice(0, MAX_FILE_NAME_LENGTH).replace(/[\uD800-\uDBFF]$/, '');
}

/**
 * The record of an import, from the transactions it added, which the stores stamp with its ID.
 * Null when it added none, as there's nothing to undo.
 */
export function importRecord(batch: NewImportBatch, added: Pick<NewTransaction, 'date'>[], id: string, createdAt: number): ImportBatch | null {
  if (added.length === 0) return null;
  const dates = added.map((t) => t.date).sort();
  return {
    id,
    accountId: batch.accountId,
    format: batch.format,
    fileName: capFileName(batch.fileName.trim()) || 'Untitled file',
    count: added.length,
    from: dates[0],
    to: dates[dates.length - 1],
    createdAt,
  };
}
