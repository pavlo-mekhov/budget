import { missingBusinessCategories } from '../business';
import { summarizeBusiness } from '../business-summary';
import { defaultCategories } from '../defaults';
import { hstRows } from '../hst';
import { expandSplits } from '../splits';
import { DEFAULT_TAX_SET_ASIDE_PERCENT, setAsidePercent, taxReserve, taxReserveYears, taxYears, type TaxReserve } from '../tax-reserve';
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

/** As the Business tab works it out: each of taxYears(today) with its net income and hstRows. */
function reserve(txs: Transaction[], registration: HstRegistration | undefined, today: string, extra: { percent?: number | null; savingsCents?: number | null } = {}) {
  const parts = expandSplits(txs);
  const years = taxYears(today).map((year) => {
    const hst = registration?.registered ? hstRows(parts, categories, accountsById, businesses, registration, year) : null;
    const netIncomeCents = businesses.map((b) => summarizeBusiness(parts, categories, accountsById, businesses, b.id, year, { hst: hst ?? undefined }).netIncomeCents);
    return { year, netIncomeCents, hst };
  });
  return taxReserve({ years, registration, businesses, today, percent: extra.percent, savingsCents: extra.savingsCents ?? null });
}

/** Each item as [label and kind, still under way, due date, amount kept aside]. */
const items = (r: TaxReserve) => r.items.map((i) => [`${i.period.label} ${i.kind}`, i.open, i.dueDate, i.cents]);

describe('setAsidePercent', () => {
  it('takes the stored rate from 0 to 100, else the default', () => {
    expect([setAsidePercent(30), setAsidePercent(0), setAsidePercent(27.5), setAsidePercent(100)]).toEqual([30, 0, 27.5, 100]);
    expect([setAsidePercent(undefined), setAsidePercent(null), setAsidePercent(-1), setAsidePercent(101), setAsidePercent(NaN)]).toEqual(
      Array(5).fill(DEFAULT_TAX_SET_ASIDE_PERCENT)
    );
  });
});

describe('taxYears', () => {
  it('keeps last year until April 30, when its tax is due', () => {
    expect(['2027-01-01', '2027-01-10', '2027-04-30', '2027-05-01', '2026-10-25'].map(taxYears)).toEqual([
      ['2026', '2027'],
      ['2026', '2027'],
      ['2026', '2027'],
      ['2027'],
      ['2026'],
    ]);
  });
});

describe('taxReserve', () => {
  // Quarterly net tax: Q1 1,300 − 130 = 1,170; Q2 none; Q3 650; Q4 a 260 refund. Yearly: 1,560.
  const year = [
    tx('acme-inv', 'acme-chq', '2026-02-01', 1130000, 'biz-sales'),
    tx('acme-office', 'acme-chq', '2026-03-01', -113000, 'biz-office'),
    tx('side-inv', 'side-chq', '2026-08-01', 565000, 'biz-sales'),
    tx('side-loss', 'side-chq', '2026-10-02', -226000, 'biz-supplies'),
  ];

  it('sets aside the rate on all the businesses’ net income, with no HST while not registered', () => {
    const r = reserve(year, undefined, '2026-10-25');
    // 11,300 − 1,130 + 5,650 − 2,260 = 13,560: the HST stays in the amounts while not registered.
    expect(r.items).toEqual([
      { kind: 'income', period: { from: '2026-01-01', to: '2026-10-25', label: '2026' }, open: true, dueDate: '2027-04-30', netIncomeCents: 1356000, cents: 339000 },
    ]);
    expect([r.percent, r.totalCents, r.savings]).toEqual([25, 339000, null]);
  });

  it('adds a yearly filer’s net tax so far, and works the income out without the HST', () => {
    const r = reserve(year, { registered: true }, '2026-10-25', { percent: 30 });
    // HST: 1,300 + 650 collected, less 130 + 260 ITCs = 1,560. Income: 10,000 − 1,000 + 5,000 − 2,000 = 12,000.
    expect(r.items[0]).toEqual({ kind: 'hst', period: { from: '2026-01-01', to: '2026-10-25', label: '2026' }, open: true, dueDate: '2027-04-30', netTaxCents: 156000, cents: 156000 });
    expect([r.items[1].netIncomeCents, r.items[1].cents, r.totalCents]).toEqual([1200000, 360000, 516000]);
  });

  it('keeps a yearly filer’s last year, income tax and GST/HST both, until April 30', () => {
    // The year just over still counts on Jan 10, so a savings balance isn't shown as a surplus.
    const jan10 = reserve(year, { registered: true }, '2027-01-10', { percent: 30, savingsCents: 400000 });
    expect(items(jan10)).toEqual([
      ['2026 hst', false, '2027-04-30', 156000],
      ['2026 income', false, '2027-04-30', 360000],
      ['2027 hst', true, '2028-04-30', 0],
      ['2027 income', true, '2028-04-30', 0],
    ]);
    expect(jan10.savings).toEqual({ balanceCents: 400000, differenceCents: -116000 });
    expect(reserve(year, { registered: true }, '2027-04-30').totalCents).toBe(456000);
    expect(items(reserve(year, { registered: true }, '2027-05-01'))).toEqual([
      ['2027 hst', true, '2028-04-30', 0],
      ['2027 income', true, '2028-04-30', 0],
    ]);
  });

  it('keeps a quarterly filer’s quarter until a month after it ends, and sets nothing aside for a refund', () => {
    // Oct 25: Q3 is over but not due till Oct 31; Q4 so far has only the $2,260 purchase, a refund.
    const oct25 = reserve(year, { registered: true, period: 'quarterly' }, '2026-10-25');
    expect(items(oct25)).toEqual([
      ['Q3 2026 hst', false, '2026-10-31', 65000],
      ['Q4 2026 hst', true, '2027-01-31', 0],
      ['2026 income', true, '2027-04-30', 300000],
    ]);
    expect([oct25.items[1].netTaxCents, oct25.items[1].period.to, oct25.totalCents]).toEqual([-26000, '2026-10-25', 365000]);
    expect(reserve(year, { registered: true, period: 'quarterly' }, '2026-10-31').totalCents).toBe(365000);
    expect(items(reserve(year, { registered: true, period: 'quarterly' }, '2026-11-01'))).toEqual([
      ['Q4 2026 hst', true, '2027-01-31', 0],
      ['2026 income', true, '2027-04-30', 300000],
    ]);
  });

  it('keeps a quarterly filer’s Q4 until Jan 31 and Q1 until Apr 30, and last year’s income tax until Apr 30', () => {
    const q = { registered: true, period: 'quarterly' } as const;
    // December's sale: Q4 2026 is 650 − 260 = 390 owing, and 2026's income 12,000 + 5,000 = 17,000, at 25% 4,250.
    const toDec = [...year, tx('dec-inv', 'acme-chq', '2026-12-01', 565000, 'biz-sales')];
    expect(items(reserve(toDec, q, '2027-01-10'))).toEqual([
      ['Q4 2026 hst', false, '2027-01-31', 39000],
      ['2026 income', false, '2027-04-30', 425000],
      ['Q1 2027 hst', true, '2027-04-30', 0],
      ['2027 income', true, '2028-04-30', 0],
    ]);
    expect(reserve(toDec, q, '2027-01-31').totalCents).toBe(464000);
    expect(reserve(toDec, q, '2027-02-01').totalCents).toBe(425000);
    // March's sale: Q1 2027 is 260 owing, over and due Apr 30, and 2027's income 2,000, at 25% 500. Q4 was due Jan 31.
    const toMar = [...toDec, tx('mar-inv', 'acme-chq', '2027-03-01', 226000, 'biz-sales')];
    expect(items(reserve(toMar, q, '2027-04-30'))).toEqual([
      ['2026 income', false, '2027-04-30', 425000],
      ['Q1 2027 hst', false, '2027-04-30', 26000],
      ['Q2 2027 hst', true, '2027-07-31', 0],
      ['2027 income', true, '2028-04-30', 50000],
    ]);
    expect(items(reserve(toMar, q, '2027-05-01'))).toEqual([
      ['Q2 2027 hst', true, '2027-07-31', 0],
      ['2027 income', true, '2028-04-30', 50000],
    ]);
  });

  it('leaves out a period wholly before registration took effect', () => {
    const r = reserve(year, { registered: true, period: 'quarterly', registeredFrom: '2026-10-01' }, '2026-10-25');
    // Income keeps its HST before October: 11,300 − 1,130 + 5,650 − 2,000 = 13,820.
    expect(items(r)).toEqual([
      ['Q4 2026 hst', true, '2027-01-31', 0],
      ['2026 income', true, '2027-04-30', 345500],
    ]);
  });

  it('lets one business’s loss offset the other’s income, and sets nothing aside on a loss overall', () => {
    const loss = reserve([tx('inv', 'acme-chq', '2026-02-01', 100000, 'biz-sales'), tx('rent', 'side-chq', '2026-02-01', -300000, 'biz-rent')], undefined, '2026-10-25');
    expect([loss.items[0].netIncomeCents, loss.items[0].cents, loss.totalCents]).toEqual([-200000, 0, 0]);
  });

  it('rounds the reserve to the cent', () => {
    expect(reserve([tx('inv', 'acme-chq', '2026-02-01', 333, 'biz-sales')], undefined, '2026-10-25', { percent: 27.5 }).items[0].cents).toBe(92);
  });

  it('compares the tax savings account with the total: a surplus positive, a shortfall negative', () => {
    expect(reserve(year, undefined, '2026-10-25', { savingsCents: 400000 }).savings).toEqual({ balanceCents: 400000, differenceCents: 61000 });
    expect(reserve(year, undefined, '2026-10-25', { savingsCents: 100000 }).savings).toEqual({ balanceCents: 100000, differenceCents: -239000 });
  });
});

describe('taxReserveYears', () => {
  const txs = [tx('inv', 'acme-chq', '2026-02-01', 1130000, 'biz-sales'), tx('side', 'side-chq', '2025-11-01', 565000, 'biz-sales')];
  const parts = expandSplits(txs);
  const input = { years: ['2025', '2026'], parts, categories, accountsById, businesses, receipts: new Map() };

  it('is each year’s net income for every business, and its GST/HST rows while registered', () => {
    const registration: HstRegistration = { registered: true, period: 'quarterly' };
    const years = taxReserveYears({ ...input, registration });
    expect(years.map((y) => [y.year, y.netIncomeCents])).toEqual([
      ['2025', [0, 500000]],
      ['2026', [1000000, 0]],
    ]);
    expect(years.map((y) => y.hst?.rows.length)).toEqual([1, 1]);
    // The same as working it out by hand, as the Business tab did.
    const by = (y: string) => hstRows(parts, categories, accountsById, businesses, registration, y);
    expect(years.map((y) => y.hst)).toEqual([by('2025'), by('2026')]);
  });

  it('reuses the rows given for a year, and has none while not registered', () => {
    const registration: HstRegistration = { registered: true };
    const known = { year: '2026', hst: hstRows(parts, categories, accountsById, businesses, registration, '2026') };
    expect(taxReserveYears({ ...input, registration, known })[1].hst).toBe(known.hst);
    const unregistered = taxReserveYears({ ...input, registration: undefined });
    expect(unregistered.map((y) => [y.hst, y.netIncomeCents])).toEqual([
      [null, [0, 565000]],
      [null, [1130000, 0]],
    ]);
  });
});
