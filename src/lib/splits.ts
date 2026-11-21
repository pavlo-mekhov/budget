import { businessOf, needsCategory } from './business';
import { isSharePartId } from './group-money';
import { rowCurrency } from './mirrors';
import type { Account, Business, Category, Split, Transaction } from './types';

/**
 * One bank row in several parts: a Costco run that's groceries and household, or a receipt that's half
 * supplies for the business. The parts' amounts add up to the row's, and each part can have its own
 * category and owner.
 */

/** firestore.rules rejects more. */
export const MAX_SPLITS = 20;

/** Whether the row counts as its parts. A linked transfer is one movement of money, so any parts it has are ignored. */
export const isSplit = (t: Pick<Transaction, 'splits' | 'transferId'>) => !!t.splits?.length && !t.transferId;

/**
 * Each split row as its parts, ready for the budget and the Business tab: the part's amount, category and
 * owner (unset: the row's) on a copy of the row with an ID of its own (`row#index`, which no stored row
 * has: see partOf). Rows without splits pass through.
 */
export function expandSplits<T extends Transaction>(transactions: T[]): T[] {
  return transactions.flatMap((t) =>
    isSplit(t)
      ? t.splits!.map((s, i) => ({
          ...t,
          id: `${t.id}#${i}`,
          amountCents: s.amountCents,
          categoryId: s.categoryId,
          ...(s.businessId !== undefined && { businessId: s.businessId }),
          splits: undefined,
        }))
      : [t]
  );
}

/** The stored row a part's ID (from expandSplits) belongs to, and which part it is; null for a row's own ID. */
export function partOf(id: string): { rowId: string; index: number } | null {
  const match = /^(.+)#(\d+)$/.exec(id);
  return match ? { rowId: match[1], index: Number(match[2]) } : null;
}

/** The stored row's ID, for a row's or a part's. */
export const rowIdOf = (id: string) => partOf(id)?.rowId ?? id;

/** Stores call this before writing a transaction: a part's ID names no stored row, so a write to it would be lost. */
export function assertRowId(id: string) {
  if (partOf(id)) throw new Error(`“${id}” is a part of a split transaction, not a transaction: change the part in its row’s splits.`);
  // A shared group's share part (group-money.ts myShareParts): the group's cost, not a row of the user's.
  if (isSharePartId(id)) throw new Error(`“${id}” is your share of a shared group’s cost, not a transaction: change the cost on the Shared screen.`);
}

/**
 * The household budget's money in these rows: personal, in CAD accounts (a business's money is on the
 * Business tab, and there's no FX conversion yet). `parts` has split rows as their parts, for what adds
 * up by category. `rows` has each row whole, as the bank charged it, for what looks at charges (double
 * charges, monthly bills): a split row is in it when any of its parts is the household's, so a bill split
 * with the business is still one bill, and dismissing a double charge writes to a row that exists.
 */
export function householdTransactions<T extends Transaction>(
  transactions: T[],
  accountsById: Map<string, Pick<Account, 'businessId' | 'currency'>>,
  businesses: Pick<Business, 'id'>[]
): { parts: T[]; rows: T[] } {
  const parts = expandSplits(transactions).filter(
    (t) => rowCurrency(t, accountsById) === 'CAD' && businessOf(t, accountsById, businesses) === null
  );
  const ids = new Set(parts.map((p) => rowIdOf(p.id)));
  return { parts, rows: transactions.filter((t) => ids.has(t.id)) };
}

/**
 * Each row once, as the household spends it, for finding monthly bills: its `parts` (from
 * householdTransactions) on categories `spending` accepts, added up, with the category of the largest. A
 * bill in parts is still one charge a month, and only the household's share of it comes out of the budget.
 * Rows with no such part are left out.
 */
export function rowsAsSpent<T extends Transaction>(parts: T[], rows: T[], spending: (categoryId: string) => boolean): T[] {
  const byRow = new Map<string, T[]>();
  for (const p of parts) {
    if (!p.categoryId || !spending(p.categoryId)) continue;
    const id = rowIdOf(p.id);
    const list = byRow.get(id);
    if (list) list.push(p);
    else byRow.set(id, [p]);
  }
  return rows.flatMap((t) => {
    const spent = byRow.get(t.id);
    if (!spent) return [];
    if (!isSplit(t)) return [t];
    const largest = spent.reduce((a, b) => (Math.abs(b.amountCents) > Math.abs(a.amountCents) ? b : a));
    return [{ ...t, amountCents: spent.reduce((s, p) => s + p.amountCents, 0), categoryId: largest.categoryId, splits: undefined }];
  });
}

/**
 * The writes that file rows and parts on new categories: a row's own ID sets its category, a part's sets
 * that part's inside its row's splits (one write per row, for all of its parts). `rows` are the stored
 * rows; a part whose row or part is no longer there is left out.
 */
export function categoryWrites(
  changes: Pick<Transaction, 'id' | 'categoryId'>[],
  rows: Pick<Transaction, 'id' | 'splits'>[]
): { id: string; patch: Pick<Transaction, 'categoryId'> | Required<Pick<Transaction, 'splits'>> }[] {
  const byId = new Map(rows.map((t) => [t.id, t]));
  const writes: ReturnType<typeof categoryWrites> = [];
  const splitsByRow = new Map<string, Split[]>();
  for (const { id, categoryId } of changes) {
    const part = partOf(id);
    if (!part) {
      writes.push({ id, patch: { categoryId } });
      continue;
    }
    const splits = splitsByRow.get(part.rowId) ?? byId.get(part.rowId)?.splits;
    if (!splits?.[part.index]) continue;
    splitsByRow.set(part.rowId, splits.map((s, i) => (i === part.index ? { ...s, categoryId } : s)));
  }
  for (const [id, splits] of splitsByRow) writes.push({ id, patch: { splits } });
  return writes;
}

/** What's wrong with these parts for a row of `totalCents`, or null when they're fine. */
export function splitProblem(parts: Pick<Split, 'amountCents'>[], totalCents: number): string | null {
  if (parts.length < 2) return 'A split needs at least two parts.';
  if (parts.length > MAX_SPLITS) return `A split can have at most ${MAX_SPLITS} parts.`;
  if (parts.some((p) => p.amountCents === 0)) return 'Every part needs an amount.';
  if (parts.some((p) => Math.sign(p.amountCents) !== Math.sign(totalCents))) return totalCents < 0 ? 'Parts of money out are all money out.' : 'Parts of money in are all money in.';
  const sum = parts.reduce((s, p) => s + p.amountCents, 0);
  if (sum !== totalCents) return `The parts add up to ${format(sum)}, not ${format(totalCents)}.`;
  return null;
}

const format = (cents: number) => `${cents < 0 ? '-' : ''}$${(Math.abs(cents) / 100).toFixed(2)}`;

/** The rest of the row's amount after the other parts: what a new part starts with. */
export function remainder(parts: Pick<Split, 'amountCents'>[], totalCents: number): number {
  return totalCents - parts.reduce((s, p) => s + p.amountCents, 0);
}

/** Whether a row needs a category: any of its parts does, by that part's owner (see needsCategory). */
export function rowNeedsCategory(
  t: Transaction,
  categoriesById: Map<string, Pick<Category, 'group'>>,
  accountsById: Map<string, Pick<Account, 'businessId'>>,
  businesses: Pick<Business, 'id'>[]
): boolean {
  return expandSplits([t]).some((p) => needsCategory(p, categoriesById, businessOf(p, accountsById, businesses) === null));
}
