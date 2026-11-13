import { missingBusinessCategories } from '../business';
import { summarizeBusiness } from '../business-summary';
import { defaultCategories } from '../defaults';
import { expandSplits } from '../splits';
import type { Transaction } from '../types';

const personal = defaultCategories();
const categories = [...personal, ...missingBusinessCategories(personal)];
const accountsById = new Map<string, { businessId: string | null; currency: 'CAD' | 'USD' }>([
  ['biz-chq', { businessId: 'acme', currency: 'CAD' }],
  ['biz-sav', { businessId: 'acme', currency: 'CAD' }],
  ['biz-visa', { businessId: 'acme', currency: 'CAD' }],
  ['biz-usd', { businessId: 'acme', currency: 'USD' }],
  ['chq', { businessId: null, currency: 'CAD' }],
  ['tfsa', { businessId: null, currency: 'CAD' }],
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

const year = (txs: Transaction[], y = '2026') => summarizeBusiness(txs, categories, accountsById, businesses, 'acme', y);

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
    expect(s.uncategorized).toEqual({ count: 2, inCents: 12000, outCents: 3000, months: ['2026-04'] });
    expect(s.onPersonalCategories.map((t) => t.id)).toEqual(['old']);
    expect(s.expensesCents).toBe(0);
  });

  it('lists the months with uncategorized rows, earliest first, so Categorize can open on one that has them', () => {
    const s = year([
      tx('jun', 'biz-chq', '2026-06-10', -1000, null),
      tx('mar', 'biz-chq', '2026-03-02', -1000, null),
      tx('mar2', 'biz-visa', '2026-03-20', 5000, null),
      tx('filed', 'biz-chq', '2026-01-05', 5000, 'biz-sales'),
    ]);
    expect(s.uncategorized.months).toEqual(['2026-03', '2026-06']);
  });

  it('doesn’t guess a line for a business category without one: its money is listed, not counted', () => {
    const consulting = { id: 'my-consulting', name: 'Consulting', group: 'business' as const, monthlyLimitCents: null, order: 99 };
    const s = summarizeBusiness(
      [tx('fee', 'biz-chq', '2026-07-01', 300000, 'my-consulting'), tx('refund', 'biz-chq', '2026-07-02', -5000, 'my-consulting')],
      [...categories, consulting],
      accountsById,
      businesses,
      'acme',
      '2026'
    );
    expect([s.revenueCents, s.expensesCents, s.deductibleCents, s.netIncomeCents]).toEqual([0, 0, 0, 0]);
    expect(s.lines).toEqual([]);
    expect(s.months).toEqual([]);
    expect(s.noLine).toEqual({ names: ['Consulting'], count: 2, inCents: 300000, outCents: 5000 });
  });

  it('keeps a USD account’s money out of the CAD totals, and lists it', () => {
    const s = year([
      tx('cad', 'biz-chq', '2026-05-01', 2000000, 'biz-sales'),
      tx('usd', 'biz-usd', '2026-05-02', 1000000, 'biz-sales'),
      tx('usdFee', 'biz-usd', '2026-05-03', -2500, 'biz-licences'),
      tx('paidPersonally', 'chq', '2026-05-04', -1000, 'biz-supplies', { businessId: 'acme' }),
    ]);
    expect([s.revenueCents, s.expensesCents]).toEqual([2000000, 1000]);
    expect(s.otherCurrencies).toEqual([{ currency: 'USD', count: 2, inCents: 1000000, outCents: 2500 }]);
    expect(s.onPersonalCategories).toEqual([]);
  });

  it('finds a linked transfer’s other side across Jan 1, and doesn’t guess when it’s missing', () => {
    // Business chequing → business savings, posted Dec 30 and Jan 2, linked.
    const rows = [
      tx('out', 'biz-chq', '2026-12-30', -500000, 'transfer', { transferId: 'in' }),
      tx('in', 'biz-sav', '2027-01-02', 500000, 'transfer', { transferId: 'out' }),
    ];
    for (const y of ['2026', '2027']) {
      const s = year(rows, y);
      expect([s.drawsCents, s.contributionsCents]).toEqual([0, 0]);
    }
    // Its other side's date was moved out of reach: not counted as the owner's money.
    expect(year([rows[0]]).drawsCents).toBe(0);
    // Not linked: still the owner's.
    expect(year([{ ...rows[0], transferId: undefined }]).drawsCents).toBe(500000);
  });

  it('counts a linked side as a transfer whatever its category, and leaves it off the list to re-file', () => {
    // From when chequing was personal: chequing → TFSA kept its savings category, and pay from the
    // business kept its income one. Chequing is now the business's.
    const s = year([
      tx('save', 'biz-chq', '2026-06-01', -100000, 'tfsa', { transferId: 'saveIn' }),
      tx('saveIn', 'tfsa', '2026-06-01', 100000, 'transfer', { transferId: 'save' }),
      tx('pay', 'biz-chq', '2026-06-02', 300000, 'owner-draw', { transferId: 'payOut' }),
      tx('payOut', 'chq', '2026-06-02', -300000, 'transfer', { transferId: 'pay' }),
      tx('own', 'biz-chq', '2026-06-03', -20000, 'tfsa', { transferId: 'ownIn' }),
      tx('ownIn', 'biz-sav', '2026-06-03', 20000, 'transfer', { transferId: 'own' }),
    ]);
    expect(s.onPersonalCategories).toEqual([]);
    expect([s.drawsCents, s.contributionsCents, s.revenueCents]).toEqual([100000, 300000, 0]);
  });

  it('takes a side at its word on whose the other is, without the other side (a member of a shared business)', () => {
    // The owner's personal sides aren't loaded: only the business's rows, each saying whose its other side is.
    const s = year([
      tx('draw', 'biz-chq', '2026-05-01', -400000, 'transfer', { transferId: 'personal-side', transferOwner: null }),
      tx('put-in', 'biz-chq', '2026-05-02', 50000, 'transfer', { transferId: 'personal-in', transferOwner: null }),
      tx('to-sav', 'biz-chq', '2026-05-03', -70000, 'transfer', { transferId: 'sav-side', transferOwner: 'acme' }),
    ]);
    expect([s.drawsCents, s.contributionsCents]).toEqual([400000, 50000]);
    // Unset, the other side is looked up as before: missing, it's counted as inside the business.
    expect(year([tx('draw', 'biz-chq', '2026-05-01', -400000, 'transfer', { transferId: 'personal-side' })]).drawsCents).toBe(0);
    // The other side, when here, beats its word: it may be stale.
    expect(
      year([
        tx('draw', 'biz-chq', '2026-05-01', -400000, 'transfer', { transferId: 'other', transferOwner: null }),
        tx('other', 'biz-sav', '2026-05-01', 400000, 'transfer', { transferId: 'draw' }),
      ]).drawsCents
    ).toBe(0);
  });

  it('follows the other side when its "Belongs to" changes after linking, not the stale word on this side', () => {
    // A personal row linked to a deposit in the business (so it says its other side is personal), then filed to the business.
    const s = year([
      tx('deposit', 'biz-chq', '2026-05-01', 50000, 'transfer', { transferId: 'personal', transferOwner: null }),
      tx('personal', 'chq', '2026-05-01', -50000, 'transfer', { transferId: 'deposit', businessId: 'acme' }),
    ]);
    expect([s.contributionsCents, s.drawsCents]).toEqual([0, 0]);
  });
});

describe('summarizeBusiness: capital or expense?', () => {
  const rows = [
    tx('laptop', 'biz-visa', '2026-03-01', -200000, 'biz-office', { description: 'BEST BUY' }),
    tx('desk', 'chq', '2026-03-02', -50000, 'biz-supplies', { businessId: 'acme' }),
    tx('misc', 'biz-chq', '2026-03-03', -80000, 'biz-other'),
    tx('pens', 'biz-chq', '2026-03-04', -49999, 'biz-office'),
    tx('ads', 'biz-chq', '2026-03-05', -90000, 'biz-advertising'),
    tx('return', 'biz-visa', '2026-03-06', 200000, 'biz-office'),
    tx('server', 'biz-chq', '2026-03-07', -300000, 'biz-equipment'),
    tx('costco', 'biz-chq', '2026-03-08', -70000, null, {
      splits: [
        { amountCents: -60000, categoryId: 'biz-supplies' },
        { amountCents: -10000, categoryId: 'biz-office' },
      ],
    }),
  ];
  const checks = (dismissed?: string[]) =>
    summarizeBusiness(expandSplits(rows), categories, accountsById, businesses, 'acme', '2026', { dismissedCapitalChecks: dismissed }).capitalChecks.map((t) => t.id);

  it('asks about office, supplies and other expenses from $500, its own or on the personal card', () => {
    expect(checks()).toEqual(['laptop', 'desk', 'misc', 'costco#0']);
  });

  it('stops asking about a row the user said is an expense, all its parts too, and still counts it', () => {
    expect(checks(['laptop', 'costco'])).toEqual(['desk', 'misc']);
    const s = summarizeBusiness(expandSplits(rows), categories, accountsById, businesses, 'acme', '2026', { dismissedCapitalChecks: ['laptop'] });
    expect(s.lines.find((l) => l.line === '8810')?.amountCents).toBe(200000 + 49999 - 200000 + 10000);
  });
});
