import { missingBusinessCategories } from '../business';
import { summarizeBusiness } from '../business-summary';
import { defaultCategories } from '../defaults';
import { hstIn, hstPeriods, hstReturn, hstRows, hstTreatment, quarterOf, smallSupplier, type HstLines, type ReceiptTaxes } from '../hst';
import { expandSplits } from '../splits';
import type { Business, Category, HstRegistration, Transaction } from '../types';

const personal = defaultCategories();
const exports: Category = { id: 'biz-export', name: 'Exports', group: 'business', monthlyLimitCents: null, order: 98, t2125: { line: '8000', kind: 'income' }, hst: 'zero-rated' };
const categories = [...personal, ...missingBusinessCategories(personal), exports];
const accountsById = new Map<string, { businessId: string | null; currency: 'CAD' | 'USD' }>([
  ['biz-chq', { businessId: 'acme', currency: 'CAD' }],
  ['biz-visa', { businessId: 'acme', currency: 'CAD' }],
  ['biz-usd', { businessId: 'acme', currency: 'USD' }],
  ['side-chq', { businessId: 'side', currency: 'CAD' }],
  ['chq', { businessId: null, currency: 'CAD' }],
]);
const acme: Business = { id: 'acme', name: 'Acme' };
const side: Business = { id: 'side', name: 'Side' };
const businesses = [acme, side];
// Registration is the person's: it covers both businesses.
const regular: HstRegistration = { registered: true };
const quick: HstRegistration = { registered: true, method: 'quick' };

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

const rowsFor = (txs: Transaction[], registration: HstRegistration | undefined = regular, receipts?: ReceiptTaxes, year = '2026') =>
  hstRows(expandSplits(txs), categories, accountsById, businesses, registration, year, receipts);
const annual = (txs: Transaction[], registration = regular, receipts?: ReceiptTaxes) =>
  hstReturn(rowsFor(txs, registration, receipts), registration, hstPeriods(registration, '2026')[0], businesses);
const lines = (r: HstLines) => [r.line101Cents, r.line103Cents, r.line106Cents, r.line109Cents];
const shareOf = (r: ReturnType<typeof hstReturn>, id: string) => r.byBusiness.find((b) => b.businessId === id)!;

describe('hstTreatment', () => {
  const byId = new Map(categories.map((c) => [c.id, c]));
  it('gives the built-in categories their usual treatment', () => {
    expect(['biz-sales', 'biz-meals', 'biz-equipment', 'biz-office', 'biz-professional'].map((id) => hstTreatment(byId.get(id)!))).toEqual(Array(5).fill('taxable'));
    expect(['biz-interest', 'biz-insurance', 'biz-wages', 'biz-property-tax'].map((id) => hstTreatment(byId.get(id)!))).toEqual(Array(4).fill('exempt'));
  });

  it('takes a category’s own treatment, else its line’s, for a category saved before there was one', () => {
    expect(hstTreatment({ t2125: { line: '8710', kind: 'expense' } })).toBe('exempt');
    expect(hstTreatment({ t2125: { line: '8710', kind: 'expense' }, hst: 'taxable' })).toBe('taxable');
    expect(hstTreatment({ t2125: { line: '9999', kind: 'expense' } })).toBe('taxable');
    expect(hstTreatment(exports)).toBe('zero-rated');
  });
});

describe('hstPeriods and quarterOf', () => {
  it('is the year, or its calendar quarters', () => {
    expect(hstPeriods(undefined, '2026')).toEqual([{ from: '2026-01-01', to: '2026-12-31', label: '2026' }]);
    expect(hstPeriods({ period: 'quarterly' }, '2026').map((p) => [p.from, p.to, p.label])).toEqual([
      ['2026-01-01', '2026-03-31', 'Q1 2026'],
      ['2026-04-01', '2026-06-30', 'Q2 2026'],
      ['2026-07-01', '2026-09-30', 'Q3 2026'],
      ['2026-10-01', '2026-12-31', 'Q4 2026'],
    ]);
    expect(['2026-01-01', '2026-03-31', '2026-04-01', '2026-12-31'].map(quarterOf)).toEqual(['2026-Q1', '2026-Q1', '2026-Q2', '2026-Q4']);
  });
});

describe('hstReturn, regular method', () => {
  it('takes 13/113 of taxable deposits and purchases, meals’ ITC at 50%, and none on exempt ones', () => {
    const r = annual([
      tx('inv', 'biz-chq', '2026-02-01', 113000, 'biz-sales'),
      tx('export', 'biz-chq', '2026-02-02', 50000, 'biz-export'),
      tx('interestIn', 'biz-chq', '2026-02-03', 1000, 'biz-other-income'),
      tx('office', 'biz-visa', '2026-02-04', -11300, 'biz-office'),
      tx('lunch', 'biz-visa', '2026-02-05', -11300, 'biz-meals'),
      tx('fee', 'biz-chq', '2026-02-06', -1500, 'biz-interest'),
      tx('insure', 'biz-chq', '2026-02-07', -20000, 'biz-insurance'),
      tx('laptop', 'biz-visa', '2026-02-08', -226000, 'biz-equipment'),
    ]);
    // 101: 100000 + 50000 + 1000; 103: 13000; 106: 1300 + 650 + 26000.
    expect(lines(r)).toEqual([151000, 13000, 27950, -14950]);
    expect([r.fromReceipts, r.estimated]).toEqual([0, 3]);
  });

  it('prefers a read receipt’s tax, but not for a split row, another currency, or more tax than the purchase', () => {
    const receipts: ReceiptTaxes = new Map([
      ['r1', { taxCents: 500, currency: 'CAD' }],
      ['r2', { taxCents: 500, currency: null }],
      ['usd', { taxCents: 500, currency: 'USD' }],
      ['huge', { taxCents: 99999, currency: 'CAD' }],
      ['none', { taxCents: null, currency: 'CAD' }],
      ['split', { taxCents: 400, currency: 'CAD' }],
    ]);
    const hst = rowsFor(
      [
        tx('a', 'biz-visa', '2026-03-01', -10000, 'biz-office', { receiptId: 'r1' }),
        tx('b', 'biz-visa', '2026-03-02', -11300, 'biz-meals', { receiptId: 'r2' }),
        tx('c', 'biz-visa', '2026-03-03', -11300, 'biz-office', { receiptId: 'usd' }),
        tx('d', 'biz-visa', '2026-03-04', -11300, 'biz-office', { receiptId: 'huge' }),
        tx('e', 'biz-visa', '2026-03-05', -11300, 'biz-office', { receiptId: 'none' }),
        tx('f', 'biz-visa', '2026-03-06', -11300, 'biz-office', { receiptId: 'missing' }),
        tx('g', 'biz-visa', '2026-03-07', -22600, null, {
          receiptId: 'split',
          splits: [
            { amountCents: -11300, categoryId: 'biz-supplies' },
            { amountCents: -11300, categoryId: 'groceries', businessId: null },
          ],
        }),
      ],
      regular,
      receipts
    );
    expect(hst.rows.map((r) => [r.id, r.taxCents, r.itcCents, r.taxFrom])).toEqual([
      ['a', 500, 500, 'receipt'],
      ['b', 500, 250, 'receipt'],
      ['c', 1300, 1300, 'estimate'],
      ['d', 1300, 1300, 'estimate'],
      ['e', 1300, 1300, 'estimate'],
      ['f', 1300, 1300, 'estimate'],
      ['g#0', 1300, 1300, 'estimate'],
    ]);
    const r = hstReturn(hst, regular, hstPeriods(regular, '2026')[0], businesses);
    expect([r.fromReceipts, r.estimated, r.line106Cents]).toEqual([2, 5, 7250]);
  });

  it('is one return for all the businesses, without transfers, personal money or rows before registration', () => {
    const registration: HstRegistration = { registered: true, registeredFrom: '2026-03-15' };
    const txs = [
      tx('before', 'biz-chq', '2026-03-14', 113000, 'biz-sales'),
      tx('after', 'biz-chq', '2026-03-15', 113000, 'biz-sales'),
      tx('draw', 'biz-chq', '2026-04-01', -50000, 'transfer', { transferId: 'drawIn' }),
      tx('drawIn', 'chq', '2026-04-01', 50000, 'owner-draw', { transferId: 'draw' }),
      tx('lend', 'biz-chq', '2026-04-02', 30000, 'owner-contribution'),
      tx('cardPay', 'biz-chq', '2026-04-03', -20000, 'cc-payment'),
      tx('mine', 'chq', '2026-04-04', -11300, 'dining'),
      tx('paidPersonally', 'chq', '2026-04-05', -11300, 'biz-supplies', { businessId: 'acme' }),
      tx('sideSale', 'side-chq', '2026-04-06', 113000, 'biz-sales'),
      tx('usd', 'biz-usd', '2026-04-07', 100000, 'biz-sales'),
      tx('usdFee', 'biz-usd', '2026-04-08', -500, 'biz-licences'),
      tx('mystery', 'biz-chq', '2026-04-09', -1000, null),
      tx('nextYear', 'biz-chq', '2027-01-01', 113000, 'biz-sales'),
    ];
    const hst = rowsFor(txs, registration);
    expect(hst.rows.map((r) => [r.id, r.businessId])).toEqual([
      ['after', 'acme'],
      ['paidPersonally', 'acme'],
      ['sideSale', 'side'],
    ]);
    const r = hstReturn(hst, registration, hstPeriods(registration, '2026')[0], businesses);
    expect(lines(r)).toEqual([200000, 26000, 1300, 24700]);
    // Each business's share, adding up to the return.
    expect(lines(shareOf(r, 'acme'))).toEqual([100000, 13000, 1300, 11700]);
    expect(lines(shareOf(r, 'side'))).toEqual([100000, 13000, 0, 13000]);
    expect(r.byBusiness.map((b) => b.businessId)).toEqual(['acme', 'side']);
    expect(r.otherCurrencies).toEqual([{ currency: 'USD', count: 2, inCents: 100000, outCents: 500 }]);
    expect(r.unfiledCount).toBe(1);
    expect(r.registeredFrom).toBe('2026-03-15');
  });

  it('adds up by quarter to the year, and a refund undoes its sale exactly', () => {
    const quarterly: HstRegistration = { ...regular, period: 'quarterly' };
    const txs = [
      tx('q1', 'biz-chq', '2026-01-10', 12345, 'biz-sales'),
      tx('q2', 'biz-chq', '2026-05-10', 67891, 'biz-sales'),
      tx('q2cost', 'biz-visa', '2026-06-10', -4321, 'biz-supplies'),
      tx('q4', 'biz-chq', '2026-11-10', 99999, 'biz-sales'),
      tx('q4refund', 'biz-chq', '2026-12-10', -99999, 'biz-sales'),
    ];
    const hst = rowsFor(txs, quarterly);
    const quarters = hstPeriods(quarterly, '2026').map((p) => hstReturn(hst, quarterly, p, businesses));
    const year = hstReturn(hst, quarterly, { from: '2026-01-01', to: '2026-12-31', label: '2026' }, businesses);
    for (const i of [0, 1, 2, 3] as const) expect(quarters.reduce((s, q) => s + lines(q)[i], 0)).toBe(lines(year)[i]);
    expect(lines(quarters[3])).toEqual([0, 0, 0, 0]);
    expect(hstIn(-99999)).toBe(-hstIn(99999));
    expect(Object.is(hstIn(-1), 0)).toBe(true);
  });

  it('gives the same totals whatever order the rows come in', () => {
    const txs = Array.from({ length: 40 }, (_, i) =>
      tx(`t${i}`, i % 3 ? 'biz-visa' : 'biz-chq', `2026-0${(i % 9) + 1}-1${i % 10}`, i % 3 ? -(1000 + i * 137) : 5000 + i * 911, i % 3 ? (i % 2 ? 'biz-meals' : 'biz-office') : 'biz-sales')
    );
    const forward = annual(txs);
    const backward = annual([...txs].reverse());
    expect(lines(backward)).toEqual(lines(forward));
    expect(annual(txs, quick).line103Cents).toBe(annual([...txs].reverse(), quick).line103Cents);
  });

  it('computes nothing when the user isn’t registered', () => {
    const txs = [tx('inv', 'side-chq', '2026-02-01', 113000, 'biz-sales')];
    expect(hstRows(txs, categories, accountsById, businesses, undefined, '2026').rows).toEqual([]);
    expect(rowsFor(txs, { registered: false, method: 'quick' }).rows).toEqual([]);
  });
});

describe('hstReturn, Quick Method', () => {
  it('remits 8.8% of HST-included sales less 1% of the year’s first $30,000, with ITCs on capital only', () => {
    const quarterly: HstRegistration = { ...quick, period: 'quarterly' };
    const txs = [
      tx('jan', 'biz-chq', '2026-01-15', 2000000, 'biz-sales'),
      tx('apr', 'biz-chq', '2026-04-15', 2000000, 'biz-sales'),
      tx('export', 'biz-chq', '2026-04-16', 100000, 'biz-export'),
      tx('office', 'biz-visa', '2026-04-17', -11300, 'biz-office'),
      tx('laptop', 'biz-visa', '2026-05-01', -113000, 'biz-equipment'),
    ];
    const hst = rowsFor(txs, quarterly);
    const [q1, q2] = hstPeriods(quarterly, '2026').map((p) => hstReturn(hst, quarterly, p, businesses));
    // Q1: 8.8% of 20,000 = 1,760, less 1% of 20,000. Q2: 1,760 less 1% of the 10,000 left under the limit.
    expect([q1.collectedCents, q1.quickCreditCents, q1.line103Cents, q1.line106Cents]).toEqual([176000, 20000, 156000, 0]);
    expect([q2.collectedCents, q2.quickCreditCents, q2.line103Cents, q2.line106Cents, q2.line109Cents]).toEqual([176000, 10000, 166000, 13000, 153000]);
    // Line 101 with the HST, zero-rated sales included.
    expect(q2.line101Cents).toBe(2100000);
    // Only the laptop's tax is claimed, so only it is counted as estimated.
    expect([q1.fromReceipts, q2.estimated]).toEqual([0, 1]);
    // Filing yearly gives the same.
    const year = annual(txs, quick);
    expect([year.line103Cents, year.line106Cents]).toEqual([322000, 13000]);
  });

  it('takes the 1% credit once, on both businesses’ sales together, earliest first', () => {
    const r = annual([tx('acmeSale', 'biz-chq', '2026-01-15', 2000000, 'biz-sales'), tx('sideSale', 'side-chq', '2026-02-15', 2000000, 'biz-sales')], quick);
    expect([r.collectedCents, r.quickCreditCents, r.line103Cents]).toEqual([352000, 30000, 322000]);
    expect([shareOf(r, 'acme').quickCreditCents, shareOf(r, 'side').quickCreditCents]).toEqual([20000, 10000]);
    expect([shareOf(r, 'acme').line109Cents, shareOf(r, 'side').line109Cents]).toEqual([156000, 166000]);
  });

  it('uses 4.4% for goods bought for resale', () => {
    const r = annual([tx('sale', 'biz-chq', '2026-02-01', 1000000, 'biz-sales')], { ...quick, quickRate: 'goods' });
    expect([r.collectedCents, r.quickCreditCents, r.line103Cents]).toEqual([44000, 10000, 34000]);
  });

  it('gives back the credit a refunded sale earned', () => {
    const r = annual([tx('sale', 'biz-chq', '2026-02-01', 1000000, 'biz-sales'), tx('refund', 'biz-chq', '2026-02-02', -1000000, 'biz-sales')], quick);
    expect([r.collectedCents, r.quickCreditCents, r.line103Cents]).toEqual([0, 0, 0]);
  });
});

describe('summarizeBusiness with HST', () => {
  const summary = (txs: Transaction[], registration: HstRegistration) =>
    summarizeBusiness(expandSplits(txs), categories, accountsById, businesses, 'acme', '2026', { hst: rowsFor(txs, registration) });

  it('regular method: reports sales without their HST and costs without the ITC claimed', () => {
    const registration: HstRegistration = { registered: true, registeredFrom: '2026-02-01' };
    const s = summary(
      [
        tx('early', 'biz-chq', '2026-01-15', 113000, 'biz-sales'),
        tx('inv', 'biz-chq', '2026-02-15', 113000, 'biz-sales'),
        tx('lunch', 'biz-visa', '2026-02-16', -11300, 'biz-meals'),
        tx('fee', 'biz-chq', '2026-02-17', -1500, 'biz-interest'),
        tx('laptop', 'biz-visa', '2026-02-18', -226000, 'biz-equipment'),
        // The other business's money is in the HST rows, but not in this business's T2125.
        tx('sideSale', 'side-chq', '2026-02-19', 113000, 'biz-sales'),
      ],
      registration
    );
    // Before registration, the sale counts in full. Meals: 11,300 less the 650 claimed, deducted at 50%.
    expect([s.revenueCents, s.expensesCents, s.deductibleCents, s.capitalCents]).toEqual([213000, 12150, 6825, 200000]);
    expect([s.hstOffRevenueCents, s.hstOffCostsCents]).toEqual([13000, 26650]);
    expect(s.lines.map((l) => [l.line, l.amountCents, l.deductibleCents])).toEqual([
      ['8000', 213000, 213000],
      ['8523', 10650, 5325],
      ['8710', 1500, 1500],
      ['9936', 200000, 200000],
    ]);
  });

  it('Quick Method: reports sales with their HST less the remittance, and expenses as paid', () => {
    const s = summary([tx('inv', 'biz-chq', '2026-02-15', 1130000, 'biz-sales'), tx('office', 'biz-visa', '2026-02-16', -11300, 'biz-office')], quick);
    // 11,300 less (994.40 at 8.8%, less the 113.00 credit).
    expect([s.revenueCents, s.expensesCents]).toEqual([1130000 - 99440 + 11300, 11300]);
  });

  it('is unchanged without HST rows', () => {
    const txs = [tx('inv', 'biz-chq', '2026-02-15', 113000, 'biz-sales')];
    expect(summarizeBusiness(txs, categories, accountsById, businesses, 'acme', '2026').revenueCents).toBe(113000);
  });
});

describe('smallSupplier', () => {
  const test = (txs: Transaction[], registration?: HstRegistration, today = '2026-10-25') =>
    smallSupplier(expandSplits(txs), categories, accountsById, businesses, registration, '2026', today);

  it('adds up taxable sales across all businesses over four quarters, across the year’s start', () => {
    const s = test([
      tx('q2', 'biz-chq', '2025-05-01', 1000000, 'biz-sales'),
      tx('q3', 'side-chq', '2025-08-01', 1000000, 'biz-sales'),
      tx('q4', 'biz-chq', '2025-11-01', 600000, 'biz-export'),
      tx('q1', 'side-chq', '2026-02-01', 100000, 'biz-sales'),
      tx('interest', 'biz-chq', '2026-02-02', 900000, 'biz-other-income'),
      tx('usd', 'biz-usd', '2026-02-03', 900000, 'biz-sales'),
      tx('draw', 'biz-chq', '2026-02-04', 900000, 'owner-contribution'),
      tx('cost', 'biz-visa', '2026-02-05', -900000, 'biz-office'),
      tx('old', 'biz-chq', '2025-03-31', 900000, 'biz-sales'),
    ]);
    expect(s.quarters.map((q) => [q.quarter, q.cents])).toEqual([
      ['2025-Q2', 1000000],
      ['2025-Q3', 1000000],
      ['2025-Q4', 600000],
      ['2026-Q1', 100000],
      ['2026-Q2', 0],
      ['2026-Q3', 0],
      ['2026-Q4', 0],
    ]);
    expect(s.highest).toEqual({ from: '2025-Q2', to: '2026-Q1', cents: 2700000 });
    expect(s.latest).toEqual({ from: '2026-Q1', to: '2026-Q4', cents: 100000 });
    expect(s.status).toBe('approaching');
  });

  it('is over past $30,000 in four quarters, or in one', () => {
    expect(test([tx('a', 'biz-chq', '2026-01-10', 1500001, 'biz-sales'), tx('b', 'side-chq', '2026-06-10', 1500000, 'biz-sales')]).status).toBe('over');
    expect(test([tx('a', 'biz-chq', '2026-01-10', 1500000, 'biz-sales'), tx('b', 'side-chq', '2026-06-10', 1500000, 'biz-sales')]).status).toBe('approaching');
    const one = test([tx('a', 'biz-chq', '2026-07-10', 3000001, 'biz-sales')]);
    expect([one.status, one.quarterOver]).toEqual(['over', '2026-Q3']);
    expect(test([tx('a', 'biz-chq', '2026-07-10', 2500000, 'biz-sales')]).status).toBe('under');
  });

  it('counts sales made while registered without their HST, and stops at today’s quarter', () => {
    const registration: HstRegistration = { registered: true, registeredFrom: '2026-02-01' };
    const s = test([tx('a', 'biz-chq', '2026-01-10', 100000, 'biz-sales'), tx('b', 'side-chq', '2026-02-10', 113000, 'biz-sales')], registration, '2026-02-28');
    expect(s.quarters.map((q) => q.quarter)).toEqual(['2025-Q2', '2025-Q3', '2025-Q4', '2026-Q1']);
    expect(s.latest).toEqual({ from: '2025-Q2', to: '2026-Q1', cents: 200000 });
  });
});

describe('ITCs: from receipts, estimated, and software billed from abroad', () => {
  const receipts: ReceiptTaxes = new Map([['r-read', { taxCents: 1300, currency: 'CAD' }]]);
  const txs = [
    tx('paper', 'biz-chq', '2026-02-01', -11300, 'biz-office', { receiptId: 'r-read' }),
    tx('chairs', 'biz-chq', '2026-02-02', -22600, 'biz-office'),
    tx('lunch', 'biz-chq', '2026-02-03', -11300, 'biz-meals'),
    tx('adobe', 'biz-visa', '2026-02-04', -5650, 'biz-licences', { description: 'ADOBE *CREATIVE CLOUD 800-833-6687' }),
    tx('openai', 'biz-visa', '2026-02-05', -2825, 'biz-licences', { description: 'OPENAI *CHATGPT SUBSCR', receiptId: 'r-openai' }),
    // A Canadian vendor on the same line keeps its estimate.
    tx('cpa', 'biz-visa', '2026-02-06', -11300, 'biz-licences', { description: 'CPA ONTARIO DUES' }),
  ];

  it('estimates no HST on software billed from abroad, unless its receipt shows some', () => {
    const rows = rowsFor(txs, regular, new Map([...receipts, ['r-openai', { taxCents: 325, currency: 'CAD' }]]));
    expect(['adobe', 'openai', 'cpa'].map((id) => [id, rows.byId.get(id)?.taxCents, rows.byId.get(id)?.itcCents, rows.byId.get(id)?.taxFrom])).toEqual([
      ['adobe', 0, 0, 'foreign'],
      ['openai', 325, 325, 'receipt'],
      ['cpa', 1300, 1300, 'estimate'],
    ]);
    // Only on the licences line: a purchase from Microsoft filed as office expenses is estimated as before.
    expect(rowsFor([tx('ms', 'biz-chq', '2026-02-01', -11300, 'biz-office', { description: 'MICROSOFT STORE' })]).byId.get('ms')?.taxFrom).toBe('estimate');
  });

  it('splits line 106 into what receipts back and what’s estimated, adding up to it', () => {
    const r = annual(txs, regular, receipts);
    // Paper $13 from its receipt; the chairs $26, half the lunch's $13 and the CPA's $13 estimated; Adobe and OpenAI none.
    expect([r.line106Cents, r.itcFromReceiptsCents, r.itcEstimatedCents, r.itcNotClaimedCents]).toEqual([1300 + 2600 + 650 + 1300, 1300, 2600 + 650 + 1300, 0]);
    expect([r.fromReceipts, r.estimated, r.foreignSoftware]).toEqual([1, 3, 2]);
  });

  it('claims only from receipts read when the user says so, leaving the estimates in the costs', () => {
    const receiptsOnly: HstRegistration = { registered: true, itcSource: 'receipts' };
    const r = annual(txs, receiptsOnly, receipts);
    expect([r.line106Cents, r.itcFromReceiptsCents, r.itcEstimatedCents, r.itcNotClaimedCents]).toEqual([1300, 1300, 0, 2600 + 650 + 1300]);
    const rows = rowsFor(txs, receiptsOnly, receipts);
    expect([rows.byId.get('chairs')?.taxCents, rows.byId.get('chairs')?.itcCents, rows.byId.get('chairs')?.offT2125Cents]).toEqual([2600, 0, 0]);
    const s = summarizeBusiness(expandSplits(txs), categories, accountsById, businesses, 'acme', '2026', { hst: rows });
    // Office: paper less its ITC, the chairs with their HST.
    expect(s.lines.find((l) => l.line === '8810')?.amountCents).toBe(10000 + 22600);
  });

  it('is the same as before for the estimate setting unset or set', () => {
    expect(lines(annual(txs, { registered: true, itcSource: 'estimate' }, receipts))).toEqual(lines(annual(txs, regular, receipts)));
  });
});
