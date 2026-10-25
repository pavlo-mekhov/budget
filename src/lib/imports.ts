import {
  MAX_FILE_NAME_LENGTH,
  type Account,
  type AccountChange,
  type ImportBatch,
  type ImportedAccountField,
  type NewImportBatch,
  type NewTransaction,
  type Transaction,
} from './types';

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
    ...(batch.accountChange && { accountChange: batch.accountChange }),
    ...(batch.statementBalance && { statementBalance: batch.statementBalance }),
  };
}

type AccountFields = Pick<Account, ImportedAccountField>;

/** Field by field for an anchor: one read back from Firestore needn't keep its keys in order. */
function same(a: AccountFields[ImportedAccountField] | null | undefined, b: AccountFields[ImportedAccountField] | null | undefined): boolean {
  if (a && b && typeof a === 'object' && typeof b === 'object') return a.cents === b.cents && a.date === b.date && a.source === b.source;
  return (a ?? null) === (b ?? null);
}

/** What writing this patch would change on the account, for its import record. Null when nothing. */
export function accountChange(account: AccountFields, patch: Partial<AccountFields>): AccountChange | null {
  const keys = (Object.keys(patch) as ImportedAccountField[]).filter((k) => patch[k] !== undefined && !same(account[k], patch[k]));
  if (!keys.length) return null;
  return {
    before: Object.fromEntries(keys.map((k) => [k, account[k] ?? null])),
    after: Object.fromEntries(keys.map((k) => [k, patch[k]])),
  };
}

// The balance and the day it was entered go back together, or not at all.
const RESTORED_TOGETHER: ImportedAccountField[][] = [['balanceCents', 'balanceUpdatedAt'], ['balanceAnchor'], ['accountNumberLast4']];

/**
 * The account fields to put back when undoing an import: those it changed that still hold what it
 * wrote, so a later import or a balance typed since stays. `unset` were absent before it.
 * Null when there's nothing to put back.
 */
export function accountRestore(
  account: AccountFields,
  change: AccountChange | undefined
): { set: Partial<AccountFields>; unset: Exclude<ImportedAccountField, 'balanceCents' | 'balanceUpdatedAt'>[] } | null {
  if (!change) return null;
  const set: Partial<AccountFields> = {};
  const unset: ('balanceAnchor' | 'accountNumberLast4')[] = [];
  for (const group of RESTORED_TOGETHER) {
    const keys = group.filter((k) => k in change.after);
    if (!keys.length || !keys.every((k) => same(account[k], change.after[k]))) continue;
    for (const k of keys) {
      const value = change.before[k] ?? null;
      if (value == null && (k === 'balanceAnchor' || k === 'accountNumberLast4')) unset.push(k);
      else Object.assign(set, { [k]: value });
    }
  }
  return Object.keys(set).length || unset.length ? { set, unset } : null;
}

// 'transfer': the other side of a transfer, added before its account had a statement; that statement's row is the same money.
const IMPORTED: ReadonlySet<Transaction['source']> = new Set(['csv', 'ofx', 'pdf', 'transfer']);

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
