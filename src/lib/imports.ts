import { MAX_FILE_NAME_LENGTH, type ImportBatch, type NewImportBatch, type NewTransaction, type Transaction } from './types';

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

const IMPORTED: ReadonlySet<Transaction['source']> = new Set(['csv', 'ofx', 'pdf']);

/**
 * IDs of incoming rows already imported into the account from another kind of file. Each format hashes
 * different things into its IDs (CSV the row, OFX the bank's FITID), so moving an account from CSV to
 * OFX, or back, would add the days the files share a second time.
 *
 * A twin is a stored row of another format in the same account, on the same date with the same amount;
 * descriptions differ between formats, so they aren't compared. Each stored row pairs once, so two
 * equal coffees in the file skip only as many as were imported before. Rows whose own ID is already
 * stored are left to the ID check.
 */
export function findCrossFormatRows(incoming: NewTransaction[], stored: Transaction[]): Set<string> {
  const key = (t: Pick<NewTransaction, 'accountId' | 'date' | 'amountCents'>) => `${t.accountId}|${t.date}|${t.amountCents}`;
  const storedIds = new Set(stored.map((s) => s.id));
  const pool = new Map<string, number>();
  const format = incoming[0]?.source;
  for (const s of stored) if (IMPORTED.has(s.source) && s.source !== format) pool.set(key(s), (pool.get(key(s)) ?? 0) + 1);
  const twins = new Set<string>();
  for (const t of incoming) {
    const left = pool.get(key(t)) ?? 0;
    if (storedIds.has(t.id) || !left) continue;
    pool.set(key(t), left - 1);
    twins.add(t.id);
  }
  return twins;
}
