import { summarizeMonth } from '../budget';
import { businessOf, categoryFitsOwner, missingBusinessCategories, needsCategory, ownerPatch, toBusinessCategories, toPersonalCategories } from '../business';
import { isOwnName } from '../categorize';
import { BUSINESS_CATEGORIES, DEFAULT_TARGETS, defaultCategories, OWNER_CATEGORIES } from '../defaults';
import type { Category, Transaction } from '../types';

const personal = defaultCategories();
const withBusiness: Category[] = [...personal, ...missingBusinessCategories(personal)];
const accountsById = new Map([
  ['chq', { businessId: null }],
  ['biz', { businessId: 'acme' }],
  ['gone', { businessId: 'closed' }],
]);
const businesses = [{ id: 'acme' }];

describe('businessOf', () => {
  it('takes the account’s business, unless the transaction says otherwise', () => {
    expect(businessOf({ accountId: 'chq' }, accountsById, businesses)).toBeNull();
    expect(businessOf({ accountId: 'biz' }, accountsById, businesses)).toBe('acme');
    // A business expense paid with the personal card belongs to the business; a personal one on the business card doesn't.
    expect(businessOf({ accountId: 'chq', businessId: 'acme' }, accountsById, businesses)).toBe('acme');
    expect(businessOf({ accountId: 'biz', businessId: null }, accountsById, businesses)).toBeNull();
  });

  it('counts a deleted business’s money as personal, so it doesn’t vanish from both views', () => {
    expect(businessOf({ accountId: 'gone' }, accountsById, businesses)).toBeNull();
    expect(businessOf({ accountId: 'chq', businessId: 'closed' }, accountsById, businesses)).toBeNull();
  });
});

describe('business categories', () => {
  it('adds the T2125 categories once, numbered after the user’s own', () => {
    const added = missingBusinessCategories(personal);
    expect(added).toHaveLength(OWNER_CATEGORIES.length + BUSINESS_CATEGORIES.length);
    expect(added[0].order).toBe(personal.length);
    expect(added.filter((c) => c.group === 'business').every((c) => c.t2125?.line)).toBe(true);
    // Pay from the business is the household's income; money put into it is still the user's, lent.
    expect(added.filter((c) => c.group !== 'business').map((c) => [c.id, c.group])).toEqual([
      ['owner-draw', 'income'],
      ['owner-contribution', 'transfer'],
    ]);
    expect(missingBusinessCategories(withBusiness)).toEqual([]);
    expect(added.find((c) => c.id === 'biz-meals')?.t2125).toEqual({ line: '8523', kind: 'expense', deductiblePercent: 50 });
  });

  it('moves a business account’s rows onto business categories', () => {
    const rows = [{ categoryId: 'dining' }, { categoryId: 'phone-internet' }, { categoryId: 'groceries' }, { categoryId: 'cc-payment' }, { categoryId: 'biz-rent' }, { categoryId: null }];
    expect(toBusinessCategories(rows, withBusiness).map((r) => r.categoryId)).toEqual(['biz-meals', 'biz-phone', null, 'cc-payment', 'biz-rent', null]);
    // Before any business category exists there's nothing to map to.
    expect(toBusinessCategories([{ categoryId: 'dining' }], personal)[0].categoryId).toBeNull();
  });

  it('keeps a personal account’s imports off business categories', () => {
    // A rule learned from a business's row (a client lunch as meals) matches personal coffee too.
    const rows = [{ categoryId: 'biz-meals' }, { categoryId: 'dining' }, { categoryId: 'transfer' }, { categoryId: null }];
    expect(toPersonalCategories(rows, withBusiness).map((r) => r.categoryId)).toEqual([null, 'dining', 'transfer', null]);
  });

  it('counts personal money on a business category as needing a category, not as nothing', () => {
    // Left there by a deleted business, an account made personal, or "Belongs to: Personal".
    const tx = (id: string, amountCents: number, categoryId: string): Transaction => ({ id, accountId: 'chq', date: '2026-10-05', amountCents, description: id, categoryId, notes: '', source: 'manual', createdAt: 0 });
    const profile = { displayName: 'T', monthlyIncomeCents: null, targets: DEFAULT_TARGETS, createdAt: 0 };
    const s = summarizeMonth([tx('pay', 300000, 'salary'), tx('food', -10000, 'groceries'), tx('client', 500000, 'biz-sales'), tx('ads', -20000, 'biz-advertising')], withBusiness, profile, '2026-10', null);
    expect(s.incomeCents).toBe(300000);
    expect(s.groups.needs.spentCents).toBe(10000);
    expect([s.uncategorizedCount, s.uncategorizedInCents, s.uncategorizedOutCents]).toEqual([2, 500000, 20000]);
    expect(s.netCents).toBe(300000 + 500000 - 10000 - 20000);
  });

  it('agrees on what needs a category, by whose money it is', () => {
    const byId = new Map(withBusiness.map((c) => [c.id, c]));
    expect(needsCategory({ categoryId: 'biz-meals' }, byId, true)).toBe(true);
    expect(needsCategory({ categoryId: 'biz-meals' }, byId, false)).toBe(false);
    expect(needsCategory({ categoryId: 'dining' }, byId, true)).toBe(false);
    expect(needsCategory({ categoryId: 'deleted' }, byId, false)).toBe(true);
    expect(needsCategory({ categoryId: null }, byId, false)).toBe(true);
  });

  it('says which categories the editor keeps when whose money it is changes', () => {
    const byId = new Map(withBusiness.map((c) => [c.id, c]));
    expect(categoryFitsOwner('biz-meals', null, byId)).toBe(false);
    expect(categoryFitsOwner('dining', 'acme', byId)).toBe(false);
    expect(categoryFitsOwner('transfer', null, byId)).toBe(true);
    expect(categoryFitsOwner('transfer', 'acme', byId)).toBe(true);
    expect(categoryFitsOwner('biz-meals', 'acme', byId)).toBe(true);
    expect(categoryFitsOwner(null, null, byId)).toBe(true);
  });
});

describe('ownerPatch', () => {
  it('writes the owner the editor shows when the row doesn’t say it already', () => {
    // Following the account: nothing to write unless picked otherwise.
    expect(ownerPatch({ accountId: 'chq' }, 'chq', null, accountsById, businesses)).toEqual({});
    expect(ownerPatch({ accountId: 'chq' }, 'chq', 'acme', accountsById, businesses)).toEqual({ businessId: 'acme' });
    // Moved to the business account, following it.
    expect(ownerPatch({ accountId: 'chq' }, 'biz', 'acme', accountsById, businesses)).toEqual({});
    // An override, on the same account.
    expect(ownerPatch({ accountId: 'chq', businessId: 'acme' }, 'chq', 'acme', accountsById, businesses)).toEqual({});
    expect(ownerPatch({ accountId: 'chq', businessId: 'acme' }, 'chq', null, accountsById, businesses)).toEqual({ businessId: null });
    // New transactions.
    expect(ownerPatch(null, 'biz', 'acme', accountsById, businesses)).toEqual({});
    expect(ownerPatch(null, 'biz', null, accountsById, businesses)).toEqual({ businessId: null });
  });

  it('doesn’t keep an override made for the old account when the row moves', () => {
    const more = new Map([...accountsById, ['chq2', { businessId: null }]]);
    // A business expense on the personal card, moved to another personal card: the editor shows personal.
    const moved = { accountId: 'chq2', ...ownerPatch({ accountId: 'chq', businessId: 'acme' }, 'chq2', null, more, businesses) };
    expect(businessOf(moved, more, businesses)).toBeNull();
    // Moved to the business account: the business, written explicitly, which is harmless.
    expect(ownerPatch({ accountId: 'chq', businessId: 'acme' }, 'biz', 'acme', more, businesses)).toEqual({ businessId: 'acme' });
    // A personal purchase on the business card, moved to the personal card.
    expect(ownerPatch({ accountId: 'biz', businessId: null }, 'chq', null, more, businesses)).toEqual({ businessId: null });
  });
});

describe('own name with a middle initial', () => {
  it('matches "PAVLO A MEKHOV" to a name typed without the initial', () => {
    expect(isOwnName(['PAVLO', 'A', 'MEKHOV'], ['Pavlo Mekhov'])).toBe(true);
    expect(isOwnName(['PAVLO', 'M'], ['Pavlo Mekhov'])).toBe(true);
    expect(isOwnName(['PAVLO', 'A', 'SMITH'], ['Pavlo Mekhov'])).toBe(false);
  });
});
