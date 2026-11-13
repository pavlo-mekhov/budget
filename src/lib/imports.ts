import { addDays, daysBetween } from './dates';
import { MAX_TRANSFER_DAYS, sideIdFor } from './transfers';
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
    ...(batch.statementRows && Object.keys(batch.statementRows).length > 0 && { statementRows: batch.statementRows }),
  };
}

/**
 * The transfer sides whose statementRowId undoing this import clears: those it marked that still hold its
 * mark. An import that added no rows has no record, so its marks stay, as nothing of it can be undone.
 */
export function statementRowsToClear(record: Pick<ImportBatch, 'statementRows'>, sides: Pick<Transaction, 'id' | 'statementRowId'>[]): string[] {
  const marks = record.statementRows ?? {};
  return sides.filter((t) => t.statementRowId != null && marks[t.id] === t.statementRowId).map((t) => t.id);
}

/**
 * Whether undoing an import deletes this row of it (importId). Every row the file added goes, and so does each other
 * side its account's auto-transfers added to another account (autoTransfersAfterImport): the import put that money
 * there, and nothing would list it once its row is gone. Not a side that has since become more than that: one a
 * statement of its account was found to have (statementRowId, so that import skipped the row), or one linked to
 * another row than the one it was added for. Those stay, and are freed as any other side of a deleted row.
 *
 * `record`: the import being undone. A mark it made itself doesn't keep a side: the side is its row (sidesTakenOver),
 * and the undo clears the mark anyway.
 */
export function goesWithImport(
  t: Pick<Transaction, 'id' | 'accountId' | 'source' | 'transferId' | 'statementRowId'>,
  record?: Pick<ImportBatch, 'statementRows'> | null
): boolean {
  const marked = !!t.statementRowId && record?.statementRows?.[t.id] !== t.statementRowId;
  return t.source !== 'transfer' || (!marked && (!t.transferId || t.id === sideIdFor(t.transferId, t.accountId)));
}

/**
 * The sides undoing an import keeps because a statement of their account was found to have them (goesWithImport),
 * each with the import of that statement, to save as its importId. The side is that import's row from then on: the
 * row it skipped for it. So undoing that import too deletes it, once nothing else holds it, whichever is undone
 * first; else undoing the side's own import first would leave it behind, with neither import there. `records`: the
 * imports of their accounts, not the one being undone. A side marked by an import without a record (it added no
 * rows, so it can't be undone) keeps its importId: nothing takes that statement back.
 */
export function sidesTakenOver(
  kept: Pick<Transaction, 'id' | 'statementRowId'>[],
  records: Pick<ImportBatch, 'id' | 'statementRows'>[]
): { id: string; importId: string }[] {
  return kept.flatMap((t) => {
    const by = t.statementRowId ? records.find((r) => r.statementRows?.[t.id] === t.statementRowId) : undefined;
    return by ? [{ id: t.id, importId: by.id }] : [];
  });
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
 * `twins`: IDs of incoming rows already imported into the account from another kind of file. Each format hashes
 * different things into its IDs (CSV the row, OFX the bank's FITID), so moving an account from CSV to
 * OFX, or back, would add the days the files share a second time.
 *
 * A twin is a stored row of another format in the same account, on the same date with the same amount;
 * descriptions differ between formats, so they aren't compared. Each stored row pairs once, so two
 * equal coffees in the file skip only as many as were imported before. Rows whose own ID is already
 * stored are left to the ID check.
 *
 * The other side of a transfer added here (source 'transfer') has the date of the side it was added
 * from, and the statement can show the money arriving a day or few later, as findTransferPairs allows.
 * So once same-day twins are paired, it also pairs with a row up to MAX_TRANSFER_DAYS away, the closest
 * dates first. `stored` must then hold those days too (crossFormatLookupDates).
 *
 * `statementRows` maps each added side paired here to the incoming row it was found to be, for the import
 * to save on it as statementRowId. A side with one is that statement row and pairs with no other: the next
 * statement's rows are within reach of it too, and one of them can be a real transfer for the same amount.
 * An incoming row with its ID (the same statement imported again) is a twin. Undoing the import that saved
 * the mark clears it (ImportBatch.statementRows), so the side pairs afresh with the next file.
 */
export function findCrossFormatRows(incoming: NewTransaction[], stored: Transaction[]): { twins: Set<string>; statementRows: Map<string, string> } {
  const key = (t: Pick<NewTransaction, 'accountId' | 'date' | 'amountCents'>) => `${t.accountId}|${t.date}|${t.amountCents}`;
  const storedIds = new Set(stored.map((s) => s.id));
  const found = new Set(stored.flatMap((s) => (s.statementRowId ? [s.statementRowId] : [])));
  const pool = new Map<string, Transaction[]>();
  const format = incoming[0]?.source;
  // Added sides last, so a same-day twin uses up a file's row before one that could pair days away.
  const candidates = stored
    .filter((s) => IMPORTED.has(s.source) && s.source !== format && !s.statementRowId)
    .sort((a, b) => Number(a.source === 'transfer') - Number(b.source === 'transfer'));
  for (const s of candidates) pool.set(key(s), [...(pool.get(key(s)) ?? []), s]);
  const twins = new Set<string>();
  const used = new Set<string>();
  const statementRows = new Map<string, string>();
  for (const t of incoming) {
    if (storedIds.has(t.id)) continue;
    if (found.has(t.id)) {
      twins.add(t.id);
      continue;
    }
    const left = pool.get(key(t));
    if (!left?.length) continue;
    const s = left.shift()!;
    used.add(s.id);
    if (s.source === 'transfer') statementRows.set(s.id, t.id);
    twins.add(t.id);
  }

  const near: { t: NewTransaction; s: Transaction; days: number }[] = [];
  for (const s of candidates) {
    if (s.source !== 'transfer' || used.has(s.id)) continue;
    for (const t of incoming) {
      if (twins.has(t.id) || storedIds.has(t.id) || t.accountId !== s.accountId || t.amountCents !== s.amountCents) continue;
      const days = Math.abs(daysBetween(s.date, t.date));
      if (days <= MAX_TRANSFER_DAYS) near.push({ t, s, days });
    }
  }
  near.sort((a, b) => a.days - b.days || a.t.date.localeCompare(b.t.date) || a.t.id.localeCompare(b.t.id) || a.s.id.localeCompare(b.s.id));
  for (const { t, s } of near) {
    if (twins.has(t.id) || used.has(s.id)) continue;
    used.add(s.id);
    statementRows.set(s.id, t.id);
    twins.add(t.id);
  }
  return { twins, statementRows };
}

/**
 * The days to load stored transactions for before findCrossFormatRows (and findRemappedRows, whose days
 * these include): every day in the file and MAX_TRANSFER_DAYS either side, where the other side of a
 * transfer added here can be.
 */
export function crossFormatLookupDates(incoming: Pick<NewTransaction, 'date'>[]): string[] {
  const days = new Set<string>();
  for (const date of new Set(incoming.map((t) => t.date))) {
    for (let d = -MAX_TRANSFER_DAYS; d <= MAX_TRANSFER_DAYS; d++) days.add(addDays(date, d));
  }
  return [...days];
}
