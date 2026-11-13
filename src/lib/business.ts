import { matchesPattern } from './categorize';
import { BUSINESS_CATEGORIES, GROUP_ORDER, OWNER_CATEGORIES, PERSONAL_TO_BUSINESS } from './defaults';
import type { Account, Business, BusinessAccess, BusinessDoc, Category, CategoryGroup, MoneyBeforeApp, NewTransaction, Profile, Rule, RuleSide, Transaction } from './types';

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
 * cleared for the user to decide. Business and transfer categories stay, and so does a linked transfer's
 * (linkCategory filed it: a side outside a savings account keeps its savings one).
 */
export function toBusinessCategories<T extends Pick<NewTransaction, 'categoryId'> & Partial<Pick<NewTransaction, 'transferId'>>>(rows: T[], categories: Category[]): T[] {
  const byId = new Map(categories.map((c) => [c.id, c]));
  return rows.map((t) => {
    const current = t.categoryId ? byId.get(t.categoryId) : undefined;
    if (t.transferId || !current || current.group === 'business' || current.group === 'transfer') return t;
    const mapped = PERSONAL_TO_BUSINESS[current.id];
    return { ...t, categoryId: mapped && byId.get(mapped)?.group === 'business' ? mapped : null };
  });
}

/**
 * The side a rule to this category files: a business category's is for a business's money, any other's
 * for personal money. Transfer categories mean the same on both sides, so their rules are shared: they
 * are saved as personal ones (one per pattern, as rules always were) and apply to both (see rulesFor).
 */
export function ruleSide(categoryId: string, categoriesById: Map<string, Pick<Category, 'group'>>): RuleSide {
  return categoriesById.get(categoryId)?.group === 'business' ? 'business' : 'personal';
}

/**
 * A rule's stored ID: its pattern's slug, so re-saving a pattern overwrites. A business's rule gets its
 * own (a slug never has "--"), so filing one Tim Hortons for the business doesn't replace the personal
 * rule. Rules saved before keep their IDs.
 */
export function ruleId(pattern: string, side: RuleSide): string {
  const slug = pattern.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 120);
  return side === 'business' ? `business--${slug}` : slug;
}

/**
 * The rules for a side's money: a business's (business and transfer categories) or personal (all
 * others). The other side's rule for a merchant is left out, so a personal import falls back to the
 * built-in keywords instead of a business category it would have to clear. Where a side has two rules
 * for one pattern (a business's and a shared transfer one), the one saved last is the user's latest word.
 */
export function rulesFor(side: RuleSide, rules: Rule[], categoriesById: Map<string, Pick<Category, 'group'>>): Rule[] {
  const latest = new Map<string, Rule>();
  for (const rule of rules) {
    const group = categoriesById.get(rule.categoryId)?.group;
    if (group !== 'transfer' && ruleSide(rule.categoryId, categoriesById) !== side) continue;
    const kept = latest.get(rule.pattern);
    if (!kept || rule.createdAt > kept.createdAt) latest.set(rule.pattern, rule);
  }
  return [...latest.values()];
}

/**
 * The rows the transaction editor re-files with a rule just learned from `edited`: ones matching the
 * pattern that were uncategorized or filed the way the edited row was, with the same owner (a business's
 * category on personal money would count nowhere). A linked transfer's side keeps its category: re-filing
 * one own-name e-Transfer as pay from the business mustn't turn linked transfers into income.
 */
export function rowsToRefile<T extends Pick<Transaction, 'id' | 'accountId' | 'businessId' | 'categoryId' | 'description' | 'transferId'>>(
  siblings: T[],
  edited: Pick<Transaction, 'id' | 'categoryId'>,
  pattern: string,
  owner: string | null,
  accountsById: Map<string, Pick<Account, 'businessId'>>,
  businesses: Pick<Business, 'id'>[]
): T[] {
  return siblings.filter(
    (t) =>
      t.id !== edited.id &&
      !t.transferId &&
      (t.categoryId === null || t.categoryId === edited.categoryId) &&
      businessOf(t, accountsById, businesses) === owner &&
      matchesPattern(t.description, pattern)
  );
}

/** The business categories, and the personal ones for pay from and money into a business, the user doesn't have yet, numbered after their own. */
export function missingBusinessCategories(categories: Category[]): Category[] {
  const have = new Set(categories.map((c) => c.id));
  const next = categories.reduce((max, c) => Math.max(max, c.order), -1) + 1;
  return [...OWNER_CATEGORIES, ...BUSINESS_CATEGORIES]
    .filter((c) => !have.has(c.id)).map((c, i) => ({ ...c, monthlyLimitCents: null, order: next + i }));
}

/**
 * A new business's own categories, for its space (shared businesses): the user's business and transfer ones as they
 * are now (`categories`, the same IDs, so a transfer's two sides agree and money filed to a business category the
 * user made, or changed, counts in the new business as in the others), then the T2125 ones they don't have. The
 * personal ones for pay from and money into a business stay in the user's own space (missingBusinessCategories).
 */
export function businessSpaceCategories(categories: Category[]): Category[] {
  const own = categories.filter((c) => (c.group === 'transfer' || c.group === 'business') && !OWNER_CATEGORIES.some((o) => o.id === c.id));
  const have = new Set(own.map((c) => c.id));
  // Numbered as missingBusinessCategories does: the user's keep their place, the rest come after.
  const next = categories.reduce((max, c) => Math.max(max, c.order), -1) + 1;
  return [...own, ...BUSINESS_CATEGORIES.filter((c) => !have.has(c.id)).map((c, i) => ({ ...c, monthlyLimitCents: null, order: next + i }))];
}

/** missingBusinessCategories, for the user's own space when their businesses have spaces of their own: only pay from and money into a business. */
export function missingOwnerCategories(categories: Category[]): Category[] {
  return missingBusinessCategories(categories).filter((c) => OWNER_CATEGORIES.some((o) => o.id === c.id));
}

/**
 * The businesses as the user sees them in legacy mode (Profile.layout unset, businesses in the profile): all their
 * own, with the profile's GST/HST registration and dismissed payment checks, and each one's money from before the
 * app (Profile.moneyBeforeApp).
 */
export function legacyBusinesses(profile: Pick<Profile, 'businesses' | 'displayName' | 'hst' | 'dismissedPaymentChecks' | 'moneyBeforeApp'>, uid: string): BusinessAccess[] {
  return (profile.businesses ?? []).map((b) => {
    const before = profile.moneyBeforeApp?.find((m) => m.id === b.id);
    return {
      ...b,
      ...(before?.putInBeforeCents !== undefined && { putInBeforeCents: before.putInBeforeCents }),
      ...(before?.takenOutBeforeCents !== undefined && { takenOutBeforeCents: before.takenOutBeforeCents }),
      role: 'owner',
      ownerUid: uid,
      ownerName: profile.displayName,
      hst: profile.hst ?? null,
      shared: false,
      dismissedPaymentChecks: profile.dismissedPaymentChecks,
    };
  });
}

/**
 * Profile.moneyBeforeApp with business `id`'s amounts changed (an amount left undefined stays as it was), for a
 * legacy profile. Only the businesses still in the profile keep an entry, so the list never outgrows them (the rules
 * allow MAX_BUSINESSES), and one with nothing in or out has none.
 */
export function moneyBeforeAppWith(
  profile: Pick<Profile, 'businesses' | 'moneyBeforeApp'> | null,
  id: string,
  patch: Pick<Business, 'putInBeforeCents' | 'takenOutBeforeCents'>
): MoneyBeforeApp[] {
  const ids = new Set((profile?.businesses ?? []).map((b) => b.id));
  const kept = (profile?.moneyBeforeApp ?? []).filter((m) => ids.has(m.id) && m.id !== id);
  const was = profile?.moneyBeforeApp?.find((m) => m.id === id);
  const putInBeforeCents = patch.putInBeforeCents ?? was?.putInBeforeCents ?? 0;
  const takenOutBeforeCents = patch.takenOutBeforeCents ?? was?.takenOutBeforeCents ?? 0;
  return ids.has(id) && (putInBeforeCents || takenOutBeforeCents) ? [...kept, { id, putInBeforeCents, takenOutBeforeCents }] : kept;
}

/** The business spaces the user can open (members of, and migrated or made: 'active'), in the order they were made. */
export function accessibleBusinesses(docs: BusinessDoc[], uid: string): BusinessAccess[] {
  return docs
    .filter((d) => d.status === 'active' && d.members?.[uid]?.role)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .map((d) => ({
      id: d.id,
      name: d.name,
      ...(d.webhookSecretAt !== undefined && { webhookSecretAt: d.webhookSecretAt }),
      ...(d.revenueBasis !== undefined && { revenueBasis: d.revenueBasis }),
      ...(d.revenueBasisFrom !== undefined && { revenueBasisFrom: d.revenueBasisFrom }),
      ...(d.putInBeforeCents !== undefined && { putInBeforeCents: d.putInBeforeCents }),
      ...(d.takenOutBeforeCents !== undefined && { takenOutBeforeCents: d.takenOutBeforeCents }),
      role: d.members[uid].role,
      ownerUid: d.ownerUid,
      ownerName: d.ownerName,
      ...(d.ownerNames !== undefined && { ownerNames: d.ownerNames }),
      hst: d.hst ?? null,
      shared: d.ownerUid !== uid,
      dismissedPaymentChecks: d.dismissedPaymentChecks,
      members: d.members,
      ...(d.registrationCovers !== undefined && { registrationCovers: d.registrationCovers }),
      ...(d.mirrorsSyncedAt !== undefined && { mirrorsSyncedAt: d.mirrorsSyncedAt }),
    }));
}
