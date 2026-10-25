import { BUSINESS_CATEGORIES, PERSONAL_TO_BUSINESS } from './defaults';
import type { Account, Business, Category, NewTransaction, Transaction } from './types';

/**
 * Personal money and a sole proprietor's businesses kept apart. A transaction belongs to its account's
 * business (or is personal), unless the user set it otherwise: a business expense paid with a personal
 * card belongs to the business.
 */

/**
 * The business a transaction belongs to; null for personal. A business no longer in `businesses` (deleted)
 * counts as personal, so its rows don't drop out of both the budget and the Business tab.
 */
export function businessOf(
  t: Pick<Transaction, 'accountId' | 'businessId'>,
  accountsById: Map<string, Pick<Account, 'businessId'>>,
  businesses: Pick<Business, 'id'>[]
): string | null {
  const id = t.businessId !== undefined ? t.businessId : (accountsById.get(t.accountId)?.businessId ?? null);
  return id && businesses.some((b) => b.id === id) ? id : null;
}

/**
 * Imported rows for a business account, on business categories: a personal category the categorizer
 * picked maps to its business one (dining → meals), and one with no business meaning (groceries) is
 * cleared for the user to decide. Business and transfer categories stay.
 */
export function toBusinessCategories<T extends Pick<NewTransaction, 'categoryId'>>(rows: T[], categories: Category[]): T[] {
  const byId = new Map(categories.map((c) => [c.id, c]));
  return rows.map((t) => {
    const current = t.categoryId ? byId.get(t.categoryId) : undefined;
    if (!current || current.group === 'business' || current.group === 'transfer') return t;
    const mapped = PERSONAL_TO_BUSINESS[current.id];
    return { ...t, categoryId: mapped && byId.get(mapped)?.group === 'business' ? mapped : null };
  });
}

/** The business categories the user doesn't have yet, numbered after their own. */
export function missingBusinessCategories(categories: Category[]): Category[] {
  const have = new Set(categories.map((c) => c.id));
  const next = categories.reduce((max, c) => Math.max(max, c.order), -1) + 1;
  return BUSINESS_CATEGORIES.filter((c) => !have.has(c.id)).map((c, i) => ({ ...c, monthlyLimitCents: null, order: next + i }));
}
