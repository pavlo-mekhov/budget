import { summarizeMonth } from '../budget';
import { missingBusinessCategories } from '../business';
import { summarizeBusiness } from '../business-summary';
import { DEFAULT_TARGETS, defaultCategories } from '../defaults';
import { expandSplits, remainder, rowNeedsCategory, splitProblem } from '../splits';
import type { Transaction } from '../types';

const personal = defaultCategories();
const categories = [...personal, ...missingBusinessCategories(personal)];
const categoriesById = new Map(categories.map((c) => [c.id, c]));
const accountsById = new Map([
  ['visa', { businessId: null, currency: 'CAD' as const }],
  ['biz', { businessId: 'acme', currency: 'CAD' as const }],
]);
const businesses = [{ id: 'acme' }];

// A $150 Costco run on the personal card: $90 groceries, $40 household, $20 supplies for the business.
const costco: Transaction = {
  id: 'costco',
  accountId: 'visa',
  date: '2026-10-05',
  amountCents: -15000,
  description: 'COSTCO WHOLESALE',
  categoryId: null,
  notes: '',
  source: 'csv',
  createdAt: 0,
  splits: [
    { amountCents: -9000, categoryId: 'groceries' },
    { amountCents: -4000, categoryId: 'shopping' },
    { amountCents: -2000, categoryId: 'biz-supplies', businessId: 'acme' },
  ],
};

describe('expandSplits', () => {
  it('turns a split row into its parts, each with its own category and owner', () => {
    expect(expandSplits([costco]).map((t) => [t.id, t.amountCents, t.categoryId, t.businessId])).toEqual([
      ['costco#0', -9000, 'groceries', undefined],
      ['costco#1', -4000, 'shopping', undefined],
      ['costco#2', -2000, 'biz-supplies', 'acme'],
    ]);
    const plain = { ...costco, splits: undefined };
    expect(expandSplits([plain])).toEqual([plain]);
    // An emptied split (as saving "Don't split" writes it) is a plain row.
    expect(expandSplits([{ ...costco, splits: [] }])).toHaveLength(1);
  });

  it('counts the parts in the household budget and on the Business tab', () => {
    const profile = { monthlyIncomeCents: null, targets: DEFAULT_TARGETS };
    // The household budget gets the personal parts only (as useBudgetTransactions filters by owner).
    const household = expandSplits([costco]).filter((t) => t.businessId !== 'acme');
    const s = summarizeMonth(household, categories, profile, '2026-10', null);
    expect([s.groups.needs.spentCents, s.groups.wants.spentCents, s.uncategorizedCount]).toEqual([9000, 4000, 0]);
    const b = summarizeBusiness(expandSplits([costco]), categories, accountsById, businesses, 'acme', '2026');
    expect(b.lines.map((l) => [l.line, l.amountCents])).toEqual([['8811', 2000]]);
  });
});

describe('splitProblem', () => {
  it('accepts parts that add up, all the same way as the row', () => {
    expect(splitProblem(costco.splits!, -15000)).toBeNull();
    expect(splitProblem(costco.splits!, -14000)).toBe('The parts add up to -$150.00, not -$140.00.');
    expect(splitProblem([{ amountCents: -15000 }], -15000)).toBe('A split needs at least two parts.');
    expect(splitProblem([{ amountCents: -16000 }, { amountCents: 1000 }], -15000)).toBe('Parts of money out are all money out.');
    expect(splitProblem([{ amountCents: -15000 }, { amountCents: 0 }], -15000)).toBe('Every part needs an amount.');
    expect(remainder([{ amountCents: 9000 }], 15000)).toBe(6000);
  });
});

describe('rowNeedsCategory', () => {
  it('asks for a category while any part lacks one, by that part’s owner', () => {
    expect(rowNeedsCategory(costco, categoriesById, accountsById, businesses)).toBe(false);
    const missing = { ...costco, splits: [...costco.splits!.slice(0, 2), { amountCents: -2000, categoryId: null }] };
    expect(rowNeedsCategory(missing, categoriesById, accountsById, businesses)).toBe(true);
    // A business category on a part that's personal money needs one.
    const personalBiz = { ...costco, splits: [...costco.splits!.slice(0, 2), { amountCents: -2000, categoryId: 'biz-supplies' }] };
    expect(rowNeedsCategory(personalBiz, categoriesById, accountsById, businesses)).toBe(true);
  });
});
