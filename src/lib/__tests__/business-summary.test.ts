import { missingBusinessCategories } from '../business';
import { summarizeBusiness } from '../business-summary';
import { defaultCategories } from '../defaults';
import type { Transaction } from '../types';

const personal = defaultCategories();
const categories = [...personal, ...missingBusinessCategories(personal)];
const accountsById = new Map([
  ['biz-chq', { businessId: 'acme' }],
  ['biz-visa', { businessId: 'acme' }],
  ['chq', { businessId: null }],
]);
const businesses = [{ id: 'acme' }];

const tx = (id: string, accountId: string, date: string, amountCents: number, categoryId: string | null, patch: Partial<Transaction> = {}): Transaction => ({
  id,
  accountId,
  date,
  amountCents,
  description: id,
  categoryId,
  notes: '',
  source: 'csv',
  createdAt: 0,
  ...patch,
});

const year = (txs: Transaction[]) => summarizeBusiness(txs, categories, accountsById, businesses, 'acme', '2026');

describe('summarizeBusiness', () => {
  it('sums revenue and expenses on their T2125 lines, with meals at 50%', () => {
    const s = year([
      tx('inv1', 'biz-chq', '2026-01-15', 500000, 'biz-sales'),
      tx('inv2', 'biz-chq', '2026-02-15', 250000, 'biz-sales'),
      tx('adobe', 'biz-visa', '2026-01-20', -6000, 'biz-licences'),
      tx('lunch', 'biz-visa', '2026-02-03', -8000, 'biz-meals'),
      tx('refund', 'biz-visa', '2026-02-10', 2000, 'biz-licences'),
      tx('laptop', 'biz-visa', '2026-03-01', -200000, 'biz-equipment'),
    ]);
    expect([s.revenueCents, s.expensesCents, s.deductibleCents, s.netIncomeCents, s.capitalCents]).toEqual([750000, 12000, 8000, 742000, 200000]);
    expect(s.lines.map((l) => [l.line, l.amountCents, l.deductibleCents])).toEqual([
      ['8000', 750000, 750000],
      ['8523', 8000, 4000],
      ['8760', 4000, 4000],
      ['9936', 200000, 200000],
    ]);
    expect(s.months).toEqual([
      { month: '2026-01', revenueCents: 500000, deductibleCents: 6000 },
      { month: '2026-02', revenueCents: 250000, deductibleCents: 2000 },
      { month: '2026-03', revenueCents: 0, deductibleCents: 0 },
    ]);
  });

  it('counts only this business’s money in this year, including its expenses paid with the personal card', () => {
    const s = year([
      tx('old', 'biz-chq', '2025-12-31', 100000, 'biz-sales'),
      tx('mine', 'chq', '2026-01-02', -5000, 'dining'),
      tx('paidPersonally', 'chq', '2026-01-05', -3000, 'biz-supplies', { businessId: 'acme' }),
      tx('personalOnBizCard', 'biz-visa', '2026-01-06', -4000, 'groceries', { businessId: null }),
    ]);
    expect(s.expensesCents).toBe(3000);
    expect(s.revenueCents).toBe(0);
    expect(s.onPersonalCategories).toEqual([]);
  });

  it('tells the owner’s money from transfers inside the business', () => {
    const s = year([
      // Pay: business chequing → personal chequing, linked.
      tx('draw', 'biz-chq', '2026-01-31', -400000, 'transfer', { transferId: 'drawIn' }),
      tx('drawIn', 'chq', '2026-01-31', 400000, 'owner-draw', { transferId: 'draw' }),
      // Lending: personal → business, not linked.
      tx('lend', 'biz-chq', '2026-02-01', 100000, 'transfer'),
      // The business paying its own card, linked and unlinked.
      tx('pay', 'biz-chq', '2026-02-05', -50000, 'cc-payment', { transferId: 'payIn' }),
      tx('payIn', 'biz-visa', '2026-02-06', 50000, 'cc-payment', { transferId: 'pay' }),
      tx('pay2', 'biz-chq', '2026-03-05', -30000, 'cc-payment'),
    ]);
    expect([s.drawsCents, s.contributionsCents, s.revenueCents, s.expensesCents]).toEqual([400000, 100000, 0, 0]);
  });

  it('lists what isn’t counted: no category, or still on a personal one', () => {
    const s = year([tx('mystery', 'biz-chq', '2026-04-01', 12000, null), tx('cost', 'biz-visa', '2026-04-02', -3000, null), tx('old', 'biz-visa', '2026-04-03', -2500, 'dining')]);
    expect(s.uncategorized).toEqual({ count: 2, inCents: 12000, outCents: 3000 });
    expect(s.onPersonalCategories.map((t) => t.id)).toEqual(['old']);
    expect(s.expensesCents).toBe(0);
  });
});
