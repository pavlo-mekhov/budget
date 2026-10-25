import { summarizeMonth } from '../budget';
import { businessOf, missingBusinessCategories, toBusinessCategories } from '../business';
import { isOwnName } from '../categorize';
import { BUSINESS_CATEGORIES, DEFAULT_TARGETS, defaultCategories } from '../defaults';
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
    expect(added).toHaveLength(BUSINESS_CATEGORIES.length);
    expect(added[0].order).toBe(personal.length);
    expect(added.every((c) => c.group === 'business' && c.t2125?.line)).toBe(true);
    expect(missingBusinessCategories(withBusiness)).toEqual([]);
    expect(added.find((c) => c.id === 'biz-meals')?.t2125).toEqual({ line: '8523', kind: 'expense', deductiblePercent: 50 });
  });

  it('moves a business account’s rows onto business categories', () => {
    const rows = [{ categoryId: 'dining' }, { categoryId: 'phone-internet' }, { categoryId: 'groceries' }, { categoryId: 'cc-payment' }, { categoryId: 'biz-rent' }, { categoryId: null }];
    expect(toBusinessCategories(rows, withBusiness).map((r) => r.categoryId)).toEqual(['biz-meals', 'biz-phone', null, 'cc-payment', 'biz-rent', null]);
    // Before any business category exists there's nothing to map to.
    expect(toBusinessCategories([{ categoryId: 'dining' }], personal)[0].categoryId).toBeNull();
  });

  it('keeps business categories out of the household budget', () => {
    const tx = (id: string, amountCents: number, categoryId: string): Transaction => ({ id, accountId: 'chq', date: '2026-10-05', amountCents, description: id, categoryId, notes: '', source: 'manual', createdAt: 0 });
    const profile = { displayName: 'T', monthlyIncomeCents: null, targets: DEFAULT_TARGETS, createdAt: 0 };
    const s = summarizeMonth([tx('pay', 300000, 'salary'), tx('food', -10000, 'groceries'), tx('client', 500000, 'biz-sales'), tx('ads', -20000, 'biz-advertising')], withBusiness, profile, '2026-10', null);
    expect(s.incomeCents).toBe(300000);
    expect(s.groups.needs.spentCents).toBe(10000);
    expect(s.uncategorizedCount).toBe(0);
  });
});

describe('own name with a middle initial', () => {
  it('matches "PAVLO A MEKHOV" to a name typed without the initial', () => {
    expect(isOwnName(['PAVLO', 'A', 'MEKHOV'], ['Pavlo Mekhov'])).toBe(true);
    expect(isOwnName(['PAVLO', 'M'], ['Pavlo Mekhov'])).toBe(true);
    expect(isOwnName(['PAVLO', 'A', 'SMITH'], ['Pavlo Mekhov'])).toBe(false);
  });
});
