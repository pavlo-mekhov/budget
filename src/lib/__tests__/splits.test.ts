import { summarizeMonth } from '../budget';
import { missingBusinessCategories } from '../business';
import { summarizeBusiness } from '../business-summary';
import { DEFAULT_TARGETS, defaultCategories } from '../defaults';
import { generateInsights } from '../insights';
import { detectRecurring } from '../recurring';
import { assertRowId, categoryWrites, expandSplits, householdTransactions, partOf, remainder, rowIdOf, rowNeedsCategory, rowsAsSpent, splitProblem } from '../splits';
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
    // A linked transfer is one movement of money: parts it has are ignored.
    expect(expandSplits([{ ...costco, transferId: 'x' }]).map((t) => t.id)).toEqual(['costco']);
  });

  it('names each part by its row, an ID no store write accepts', () => {
    expect(partOf('costco#2')).toEqual({ rowId: 'costco', index: 2 });
    expect(partOf('costco')).toBeNull();
    expect(rowIdOf('costco#0')).toBe('costco');
    expect(rowIdOf('csv-abc')).toBe('csv-abc');
    expect(() => assertRowId('costco#0')).toThrow(/part of a split/);
    expect(() => assertRowId('costco')).not.toThrow();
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

describe('householdTransactions', () => {
  const profile = { displayName: '', monthlyIncomeCents: null, targets: DEFAULT_TARGETS, createdAt: 0 };
  // A $100 phone bill on the 15th, every month: $70 the phone, $20 a streaming add-on, $10 the business's.
  const bill = (month: string): Transaction => ({
    ...costco,
    id: `phone-${month}`,
    date: `${month}-15`,
    amountCents: -10000,
    description: 'ROGERS WIRELESS',
    splits: [
      { amountCents: -7000, categoryId: 'phone-internet' },
      { amountCents: -2000, categoryId: 'subscriptions' },
      { amountCents: -1000, categoryId: 'biz-phone', businessId: 'acme' },
    ],
  });

  it('gives category totals the household parts, and charges the whole rows that have one', () => {
    const allBusiness = { ...costco, id: 'biz-only', splits: [{ amountCents: -15000, categoryId: 'biz-supplies', businessId: 'acme' }] };
    const onBizAccount = { ...costco, id: 'acme-card', accountId: 'biz', splits: undefined };
    const { parts, rows } = householdTransactions([costco, allBusiness, onBizAccount], accountsById, businesses);
    expect(parts.map((t) => t.id)).toEqual(['costco#0', 'costco#1']);
    expect(rows).toEqual([costco]);
  });

  it('doesn’t take two equal parts of one row for a double charge', () => {
    const halves = { ...costco, splits: [{ amountCents: -7500, categoryId: 'groceries' }, { amountCents: -7500, categoryId: 'shopping' }] };
    const { parts, rows } = householdTransactions([halves], accountsById, businesses);
    const insights = generateInsights({ transactions: parts, rows, categories, profile, month: '2026-10', recurring: [] });
    expect(insights.filter((i) => i.kind === 'duplicate')).toEqual([]);
    // As before, on the parts, it would have been one, and its "Not a duplicate" would write to `costco#0`.
    const before = generateInsights({ transactions: parts, categories, profile, month: '2026-10', recurring: [] });
    expect(before.find((i) => i.kind === 'duplicate')?.transactionIds).toEqual(['costco#0', 'costco#1']);
  });

  it('finds a monthly bill in parts as one charge: the household’s share, on its largest part’s category', () => {
    const { parts, rows } = householdTransactions(['2026-08', '2026-09', '2026-10'].map(bill), accountsById, businesses);
    const spending = (id: string) => categoriesById.get(id)?.group === 'needs' || categoriesById.get(id)?.group === 'wants';
    expect(detectRecurring(rowsAsSpent(parts, rows, spending)).map((r) => [r.description, r.amountCents, r.categoryId, r.dayOfMonth])).toEqual([
      ['ROGERS WIRELESS', 9000, 'phone-internet', 15],
    ]);
    // On the parts, $70 and $20 a month look like neither one bill nor two.
    expect(detectRecurring(parts)).toEqual([]);
    // A row not split passes through; one with nothing spent is left out.
    const plain = { ...costco, id: 'plain', splits: undefined, categoryId: 'groceries' };
    const pay = { ...plain, id: 'pay', amountCents: 500000, categoryId: 'salary' };
    expect(rowsAsSpent([plain, pay], [plain, pay], spending)).toEqual([plain]);
  });
});

describe('categoryWrites', () => {
  it('files a row on its category, and a part inside its row’s splits, one write per row', () => {
    const plain = { ...costco, id: 'plain', splits: undefined };
    const writes = categoryWrites(
      [
        { id: 'plain', categoryId: 'biz-supplies' },
        { id: 'costco#0', categoryId: 'biz-supplies' },
        { id: 'costco#1', categoryId: null },
        // Gone since: its row, or the part.
        { id: 'deleted#0', categoryId: 'biz-supplies' },
        { id: 'costco#7', categoryId: 'biz-supplies' },
      ],
      [plain, costco]
    );
    expect(writes).toEqual([
      { id: 'plain', patch: { categoryId: 'biz-supplies' } },
      {
        id: 'costco',
        patch: {
          splits: [
            { amountCents: -9000, categoryId: 'biz-supplies' },
            { amountCents: -4000, categoryId: null },
            { amountCents: -2000, categoryId: 'biz-supplies', businessId: 'acme' },
          ],
        },
      },
    ]);
    expect(costco.splits![0].categoryId).toBe('groceries');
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
