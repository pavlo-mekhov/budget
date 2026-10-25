import { businessOf, needsCategory } from './business';
import type { Account, Business, Category, Split, Transaction } from './types';

/**
 * One bank row in several parts: a Costco run that's groceries and household, or a receipt that's half
 * supplies for the business. The parts' amounts add up to the row's, and each part can have its own
 * category and owner.
 */

/** firestore.rules rejects more. */
export const MAX_SPLITS = 20;

/**
 * Each split row as its parts, ready for the budget and the Business tab: the part's amount, category and
 * owner (unset: the row's) on a copy of the row with an ID of its own. Rows without splits pass through.
 */
export function expandSplits<T extends Transaction>(transactions: T[]): T[] {
  return transactions.flatMap((t) =>
    t.splits?.length
      ? t.splits.map((s, i) => ({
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
