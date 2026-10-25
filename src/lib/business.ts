import { BUSINESS_CATEGORIES, GROUP_ORDER, OWNER_CATEGORIES, PERSONAL_TO_BUSINESS } from './defaults';
import type { Account, Business, Category, CategoryGroup, NewTransaction, Transaction } from './types';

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
 * The businessId the transaction editor saves, for the owner it shows (null: personal), or nothing to keep
 * what's stored. A row moved to another account gets the shown owner written explicitly, so an override
 * made for the old account doesn't outlive it unseen.
 */
export function ownerPatch(
  stored: Pick<Transaction, 'accountId' | 'businessId'> | null,
  accountId: string,
  owner: string | null,
  accountsById: Map<string, Pick<Account, 'businessId'>>,
  businesses: Pick<Business, 'id'>[]
): Pick<Transaction, 'businessId'> {
  if (stored && stored.businessId !== undefined) {
    return stored.accountId === accountId && owner === businessOf(stored, accountsById, businesses) ? {} : { businessId: owner };
  }
  return owner !== businessOf({ accountId }, accountsById, businesses) ? { businessId: owner } : {};
}

/** The category groups offered for a business's money (owner: its ID), and for personal money (null). */
export function categoryGroupsFor(owner: string | null): CategoryGroup[] {
  return owner ? ['business', 'transfer'] : GROUP_ORDER.filter((g) => g !== 'business');
}

/** Can money with this owner be on this category? No category, or one since deleted, always can. */
export function categoryFitsOwner(categoryId: string | null, owner: string | null, categoriesById: Map<string, Pick<Category, 'group'>>): boolean {
  const group = categoryId ? categoriesById.get(categoryId)?.group : undefined;
  return !group || categoryGroupsFor(owner).includes(group);
}

/**
 * Does personal money still need a category? It has none, one since deleted, or a business's, which the
 * household budget can't count (left by a business deleted, an account made personal, or a rule).
 */
export function needsCategory(t: Pick<Transaction, 'categoryId'>, categoriesById: Map<string, Pick<Category, 'group'>>, personal = true): boolean {
  const category = t.categoryId ? categoriesById.get(t.categoryId) : undefined;
  return !category || (personal && category.group === 'business');
}

/**
 * Imported rows for a personal account keep off business categories: a rule learned from a business's
 * row (a client lunch filed as meals) would otherwise put personal money where the budget can't see it.
 */
export function toPersonalCategories<T extends Pick<NewTransaction, 'categoryId'>>(rows: T[], categories: Category[]): T[] {
  const businessIds = new Set(categories.filter((c) => c.group === 'business').map((c) => c.id));
  return rows.map((t) => (t.categoryId && businessIds.has(t.categoryId) ? { ...t, categoryId: null } : t));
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

/** The business categories, and the personal ones for pay from and money into a business, the user doesn't have yet, numbered after their own. */
export function missingBusinessCategories(categories: Category[]): Category[] {
  const have = new Set(categories.map((c) => c.id));
  const next = categories.reduce((max, c) => Math.max(max, c.order), -1) + 1;
  return [...OWNER_CATEGORIES, ...BUSINESS_CATEGORIES]
    .filter((c) => !have.has(c.id)).map((c, i) => ({ ...c, monthlyLimitCents: null, order: next + i }));
}
