import { missingBusinessCategories } from '../business';
import { summarizeBusiness } from '../business-summary';
import { defaultCategories } from '../defaults';
import { hstRows } from '../hst';
import { expandSplits } from '../splits';
import { DEFAULT_TAX_SET_ASIDE_PERCENT, hstPeriodDue, setAsidePercent, taxReserve } from '../tax-reserve';
import type { Business, HstRegistration, Transaction } from '../types';

const personal = defaultCategories();
const categories = [...personal, ...missingBusinessCategories(personal)];
const accountsById = new Map<string, { businessId: string | null; currency: 'CAD' | 'USD' }>([
  ['acme-chq', { businessId: 'acme', currency: 'CAD' }],
  ['side-chq', { businessId: 'side', currency: 'CAD' }],
]);
const businesses: Business[] = [
  { id: 'acme', name: 'Acme' },
  { id: 'side', name: 'Side' },
];

const tx = (id: string, accountId: string, date: string, amountCents: number, categoryId: string | null): Transaction => ({
  id,
  accountId,
  date,
  amountCents,
  description: id,
  categoryId,
  notes: '',
  source: 'csv',
  createdAt: 0,
});

function reserve(txs: Transaction[], registration: HstRegistration | undefined, today: string, extra: { percent?: number | null; savingsCents?: number | null } = {}) {
  const parts = expandSplits(txs);
  const hst = registration?.registered ? hstRows(parts, categories, accountsById, businesses, registration, '2026') : null;
  const netIncomeCents = businesses.map((b) => summarizeBusiness(parts, categories, accountsById, businesses, b.id, '2026', { hst: hst ?? undefined }).netIncomeCents);
  return taxReserve({ netIncomeCents, hst, registration, businesses, year: '2026', today, percent: extra.percent, savingsCents: extra.savingsCents ?? null });
}

describe('setAsidePercent', () => {
  it('takes the stored rate from 0 to 100, else the default', () => {
    expect([setAsidePercent(30), setAsidePercent(0), setAsidePercent(27.5), setAsidePercent(100)]).toEqual([30, 0, 27.5, 100]);
    expect([setAsidePercent(undefined), setAsidePercent(null), setAsidePercent(-1), setAsidePercent(101), setAsidePercent(NaN)]).toEqual(
      Array(5).fill(DEFAULT_TAX_SET_ASIDE_PERCENT)
    );
  });
});

describe('hstPeriodDue', () => {
  it('is a yearly filer’s year so far, or the whole year once it’s over', () => {
    expect(hstPeriodDue(undefined, '2026', '2026-10-25')).toEqual({ from: '2026-01-01', to: '2026-10-25', label: '2026' });
    expect(hstPeriodDue({ period: 'annual' }, '2025', '2026-10-25')).toEqual({ from: '2025-01-01', to: '2025-12-31', label: '2025' });
    expect(hstPeriodDue(undefined, '2027', '2026-10-25')).toBeNull();
  });

  it('is a quarterly filer’s quarter under way, or the year’s last once it’s over', () => {
    expect(hstPeriodDue({ period: 'quarterly' }, '2026', '2026-10-25')).toEqual({ from: '2026-10-01', to: '2026-10-25', label: 'Q4 2026' });
    expect(hstPeriodDue({ period: 'quarterly' }, '2026', '2026-04-01')).toEqual({ from: '2026-04-01', to: '2026-04-01', label: 'Q2 2026' });
    expect(hstPeriodDue({ period: 'quarterly' }, '2025', '2026-10-25')).toEqual({ from: '2025-10-01', to: '2025-12-31', label: 'Q4 2025' });
  });
});

describe('taxReserve', () => {
  const year = [
    tx('acme-inv', 'acme-chq', '2026-02-01', 1130000, 'biz-sales'),
    tx('acme-office', 'acme-chq', '2026-03-01', -113000, 'biz-office'),
    tx('side-inv', 'side-chq', '2026-08-01', 565000, 'biz-sales'),
    tx('side-loss', 'side-chq', '2026-10-02', -226000, 'biz-supplies'),
  ];

  it('sets aside the rate on all the businesses’ net income, with no HST while not registered', () => {
    const r = reserve(year, undefined, '2026-10-25');
    // 11,300 − 1,130 + 5,650 − 2,260 = 13,560: the HST stays in the amounts while not registered.
    expect([r.hst, r.netIncomeCents, r.percent, r.incomeTaxCents, r.totalCents, r.savings]).toEqual([null, 1356000, 25, 339000, 339000, null]);
  });

  it('adds a yearly filer’s net tax so far, and works the income out without the HST', () => {
    const r = reserve(year, { registered: true }, '2026-10-25', { percent: 30 });
    // HST: 1,300 + 650 collected, less 130 + 260 ITCs = 1,560. Income: 10,000 − 1,000 + 5,000 − 2,000 = 12,000.
    expect(r.hst).toEqual({ period: { from: '2026-01-01', to: '2026-10-25', label: '2026' }, netTaxCents: 156000, owingCents: 156000 });
    expect([r.netIncomeCents, r.incomeTaxCents, r.totalCents]).toEqual([1200000, 360000, 516000]);
  });

  it('counts only a quarterly filer’s quarter under way, and sets nothing aside for a refund', () => {
    const r = reserve(year, { registered: true, period: 'quarterly' }, '2026-10-25');
    // Q4 so far has only the $2,260 purchase: a $260 refund, not owing.
    expect(r.hst).toEqual({ period: { from: '2026-10-01', to: '2026-10-25', label: 'Q4 2026' }, netTaxCents: -26000, owingCents: 0 });
    expect(r.totalCents).toBe(300000);
  });

  it('lets one business’s loss offset the other’s income, and sets nothing aside on a loss overall', () => {
    const loss = reserve([tx('inv', 'acme-chq', '2026-02-01', 100000, 'biz-sales'), tx('rent', 'side-chq', '2026-02-01', -300000, 'biz-rent')], undefined, '2026-10-25');
    expect([loss.netIncomeCents, loss.incomeTaxCents, loss.totalCents]).toEqual([-200000, 0, 0]);
  });

  it('rounds the reserve to the cent', () => {
    expect(reserve([tx('inv', 'acme-chq', '2026-02-01', 333, 'biz-sales')], undefined, '2026-10-25', { percent: 27.5 }).incomeTaxCents).toBe(92);
  });

  it('compares the tax savings account with the total: a surplus positive, a shortfall negative', () => {
    expect(reserve(year, undefined, '2026-10-25', { savingsCents: 400000 }).savings).toEqual({ balanceCents: 400000, differenceCents: 61000 });
    expect(reserve(year, undefined, '2026-10-25', { savingsCents: 100000 }).savings).toEqual({ balanceCents: 100000, differenceCents: -239000 });
  });
});
