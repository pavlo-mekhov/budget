import { missingBusinessCategories } from '../business';
import { summarizeBusiness } from '../business-summary';
import { defaultCategories } from '../defaults';
import { hstPeriods, hstReturn, hstRows, smallSupplier, type HstLines } from '../hst';
import { invoiceBasis, invoiceBasisFrom, invoiceBasisIds, invoiceRowId, invoicesIn, isInvoicePayment, revenueBasisIn, revenueBasisOf } from '../revenue-basis';
import { taxReserve, taxReserveYears } from '../tax-reserve';
import type { Business, HstRegistration, Invoice, InvoicePayment, Transaction } from '../types';

const personal = defaultCategories();
const categories = [...personal, ...missingBusinessCategories(personal)];
const accountsById = new Map<string, { businessId: string | null; currency: 'CAD' | 'USD' }>([
  ['acme-chq', { businessId: 'acme', currency: 'CAD' }],
  ['acme-usd', { businessId: 'acme', currency: 'USD' }],
  ['side-chq', { businessId: 'side', currency: 'CAD' }],
]);
// Acme counts revenue from its invoices, from 2025 on; Side stays on the cash basis.
const acme: Business = { id: 'acme', name: 'Acme', revenueBasis: 'invoices', revenueBasisFrom: '2025-01-01' };
const side: Business = { id: 'side', name: 'Side' };
const businesses = [acme, side];
const allCash: Business[] = [{ id: 'acme', name: 'Acme' }, side];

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

const inv = (id: string, issueDate: string, subtotalCents: number, taxCents: number, patch: Partial<Invoice> = {}): Invoice => ({
  id,
  businessId: 'acme',
  number: id,
  client: { id: 'c1', name: 'Client' },
  issueDate,
  dueDate: null,
  currency: 'CAD',
  subtotalCents,
  taxCents,
  totalCents: subtotalCents + taxCents,
  status: 'sent',
  url: null,
  updatedAt: 0,
  receivedAt: 0,
  ...patch,
});

const lines = (r: HstLines) => [r.line101Cents, r.line103Cents, r.line106Cents, r.line109Cents];

describe('revenue basis helpers', () => {
  it('is cash unless set to invoices', () => {
    expect([undefined, {}, { revenueBasis: 'cash' as const }, { revenueBasis: 'invoices' as const }].map(revenueBasisOf)).toEqual(['cash', 'cash', 'cash', 'invoices']);
    expect([...invoiceBasisIds(invoiceBasis(businesses), '2026')]).toEqual(['acme']);
    expect([...invoiceBasisIds(invoiceBasis(businesses), '2024')]).toEqual([]);
  });

  it('starts the invoices basis on the first day of the year saved, else of this year', () => {
    expect(invoiceBasisFrom(acme)).toBe('2025-01-01');
    expect(invoiceBasisFrom({ revenueBasis: 'invoices' }, '2026-10-25')).toBe('2026-01-01');
    expect(invoiceBasisFrom({ revenueBasis: 'invoices', revenueBasisFrom: null }, '2027-03-01')).toBe('2027-01-01');
    expect(invoiceBasisFrom({ revenueBasis: 'cash', revenueBasisFrom: '2025-01-01' })).toBeNull();
    expect(['2024', '2025', '2026'].map((y) => revenueBasisIn(acme, y))).toEqual(['cash', 'invoices', 'invoices']);
  });

  it('takes a deposit with payments or invoices tied to it as money for invoices', () => {
    const basis = invoiceBasis(businesses);
    const paid = (t: Partial<Transaction>, businessId = 'acme') => isInvoicePayment(basis, { date: '2026-02-01', amountCents: 100, ...t }, businessId);
    expect(paid({ invoicePaymentIds: ['p'] })).toBe(true);
    expect(paid({ invoiceIds: ['i'] })).toBe(true);
    expect(paid({ invoicePaymentIds: [], invoiceIds: [] })).toBe(false);
    expect(paid({ amountCents: -100, invoicePaymentIds: ['p'] })).toBe(false);
    // Before the basis starts, and for a business on the cash basis, it's revenue.
    expect(paid({ date: '2024-12-31', invoicePaymentIds: ['p'] })).toBe(false);
    expect(paid({ invoicePaymentIds: ['p'] }, 'side')).toBe(false);
  });

  it('sorts a period’s invoices into counted, void and other currencies', () => {
    const found = invoicesIn(
      [
        inv('2', '2026-03-31', 100, 0),
        inv('1', '2026-01-01', 100, 0),
        inv('v', '2026-02-01', 100, 0, { status: 'void' }),
        inv('u', '2026-02-02', 300, 0, { currency: 'USD' }),
        inv('u2', '2026-02-03', 200, 0, { currency: 'USD', status: 'paid' }),
        inv('late', '2026-04-01', 100, 0),
        inv('theirs', '2026-02-01', 100, 0, { businessId: 'side' }),
      ],
      'acme',
      '2026-01-01',
      '2026-03-31'
    );
    expect(found.counted.map((i) => i.id)).toEqual(['1', '2']);
    expect(found.void.map((i) => i.id)).toEqual(['v']);
    expect(found.otherCurrencies).toEqual([{ currency: 'USD', count: 2, totalCents: 500 }]);
    expect(invoiceRowId(inv('7', '2026-01-01', 0, 0))).toBe('invoice:acme:7');
  });
});

describe('summarizeBusiness, revenue from invoices, not registered', () => {
  const invoices = [
    inv('A1', '2026-01-15', 100000, 0),
    inv('A2', '2026-03-31', 50000, 0, { status: 'paid' }),
    inv('A-void', '2026-02-01', 20000, 0, { status: 'void' }),
    inv('A-usd', '2026-02-02', 30000, 0, { currency: 'USD' }),
    inv('A-old', '2025-12-20', 40000, 0),
    // Side's: it's on the cash basis, so they're not its revenue, nor Acme's.
    inv('S1', '2026-01-10', 999900, 0, { businessId: 'side' }),
  ];
  const txs = [
    // Paid A1: confirmed against its payment. Not revenue again.
    tx('pay1', 'acme-chq', '2026-02-10', 100000, 'biz-sales', { invoicePaymentIds: ['p1'] }),
    // Paid A2, said by the user before the payment was recorded, and never categorized.
    tx('pay2', 'acme-chq', '2026-04-05', 50000, null, { invoiceIds: ['A2'] }),
    // The USD invoice's payment, into the USD account.
    tx('pay-usd', 'acme-usd', '2026-02-20', 30000, 'biz-sales', { invoicePaymentIds: ['p-usd'] }),
    // Not matched, of A-old's balance and after its date: likely its payment (A-old counted in 2025, on the
    // invoices basis too), so it's held out until confirmed, not counted twice.
    tx('pay-old', 'acme-chq', '2026-01-05', 40000, 'biz-sales'),
    // The user said this one isn't an invoice payment: it counts, unflagged.
    tx('cash-sale', 'acme-chq', '2026-03-01', 2000, 'biz-sales', { notInvoicePayment: true }),
    tx('interest', 'acme-chq', '2026-02-15', 500, 'biz-other-income'),
    tx('office', 'acme-chq', '2026-02-16', -11300, 'biz-office'),
  ];
  const summary = (year = '2026', b = businesses) => summarizeBusiness(txs, categories, accountsById, b, 'acme', year, { invoices });

  it('counts the invoices on their dates, not the deposits that pay them', () => {
    const s = summary();
    expect(s.basis).toBe('invoices');
    // A1 and A2, the one that isn't an invoice payment, and the interest; not A-old's likely payment.
    expect(s.revenueCents).toBe(100000 + 50000 + 2000 + 500);
    expect(s.invoices).toMatchObject({ revenueCents: 150000, taxCents: 0, totalCents: 150000, voidCount: 1, otherCurrencies: [{ currency: 'USD', count: 1, totalCents: 30000 }] });
    expect(s.invoices?.list.map((i) => i.id)).toEqual(['A1', 'A2']);
    // The USD payment is left out without counting it in CAD; its invoice is the one listed.
    expect(s.invoicePayments).toEqual({ count: 2, cents: 150000 });
    expect(s.otherCurrencies).toEqual([]);
    expect(s.uncategorized.count).toBe(0);
    expect(s.unmatchedSales).toEqual({ count: 0, cents: 0 });
    expect(s.unconfirmed).toMatchObject({ count: 1, cents: 40000 });
    expect(s.unconfirmed.list.map((t) => t.id)).toEqual(['pay-old']);
    expect(s.lines.map((l) => [l.line, l.names, l.amountCents, l.count])).toEqual([
      ['8000', ['Sales, fees & commissions', 'Invoices'], 152000, 3],
      ['8230', ['Other business income'], 500, 1],
      ['8810', ['Office expenses'], 11300, 1],
    ]);
    expect(s.months.map((m) => [m.month, m.revenueCents])).toEqual([
      ['2026-01', 100000],
      ['2026-02', 500],
      ['2026-03', 52000],
    ]);
    expect(s.netIncomeCents).toBe(152500 - 11300);
  });

  it('counts each invoice in the year of its date', () => {
    const s = summary('2025');
    expect(s.invoices?.list.map((i) => i.id)).toEqual(['A-old']);
    expect(s.revenueCents).toBe(40000);
  });

  it('is unchanged on the cash basis: the deposits are the revenue', () => {
    const s = summary('2026', allCash);
    expect(s.basis).toBe('cash');
    expect(s.invoices).toBeNull();
    // pay2 has no category, so it isn't counted; the USD one is listed.
    expect(s.revenueCents).toBe(100000 + 40000 + 2000 + 500);
    expect(s.uncategorized.count).toBe(1);
    expect(s.otherCurrencies).toEqual([{ currency: 'USD', count: 1, inCents: 30000, outCents: 0 }]);
    expect(s.invoicePayments).toEqual({ count: 0, cents: 0 });
    expect(s.unmatchedSales).toEqual({ count: 0, cents: 0 });
  });
});

describe('revenue from invoices, registered, regular method', () => {
  // From March 1, filing quarterly.
  const registration: HstRegistration = { registered: true, period: 'quarterly', registeredFrom: '2026-03-01' };
  const invoices = [
    // The day before registration: no HST collected, and counted at its total.
    inv('B1', '2026-02-28', 100000, 13000),
    inv('B2', '2026-03-01', 100000, 13000),
    inv('B3', '2026-04-01', 20000, 2600, { status: 'void' }),
    inv('B4', '2026-06-30', 50000, 6500),
    // Zero-rated (an export): no tax, still a sale.
    inv('B5', '2026-07-01', 10000, 0),
    inv('B-usd', '2026-05-01', 10000, 0, { currency: 'USD' }),
  ];
  const txs = [
    tx('pay', 'acme-chq', '2026-03-10', 113000, 'biz-sales', { invoicePaymentIds: ['p2'] }),
    tx('sale', 'acme-chq', '2026-05-01', 11300, 'biz-sales'),
    tx('office', 'acme-chq', '2026-05-02', -11300, 'biz-office'),
  ];
  const hst = hstRows(txs, categories, accountsById, businesses, registration, '2026', new Map(), invoices);
  const quarter = (i: number) => hstReturn(hst, registration, hstPeriods(registration, '2026')[i], businesses);

  it('takes HST collected from each invoice’s own tax, from the day registration took effect', () => {
    expect(hst.rows.map((r) => [r.id, r.date, r.taxCents, r.taxFrom])).toEqual([
      ['invoice:acme:B2', '2026-03-01', 13000, 'invoice'],
      ['sale', '2026-05-01', 1300, null],
      ['office', '2026-05-02', 1300, 'estimate'],
      ['invoice:acme:B4', '2026-06-30', 6500, 'invoice'],
      ['invoice:acme:B5', '2026-07-01', 0, 'invoice'],
    ]);
    expect(hst.byId.has('pay')).toBe(false);
    expect(hst.otherCurrencyInvoices).toEqual([{ id: 'invoice:acme:B-usd', date: '2026-05-01', businessId: 'acme', currency: 'USD', totalCents: 10000 }]);
  });

  it('puts each invoice in the quarter of its date', () => {
    const q1 = quarter(0);
    expect(lines(q1)).toEqual([100000, 13000, 0, 13000]);
    expect(q1.registeredFrom).toBe('2026-03-01');
    expect(q1.invoices).toBe(1);
    // B4 on June 30 and the unmatched sale; the ITC is still from the expense.
    expect(lines(quarter(1))).toEqual([60000, 7800, 1300, 6500]);
    expect(quarter(1).otherCurrencyInvoices).toEqual([{ currency: 'USD', count: 1, totalCents: 10000 }]);
    // B5 on July 1: a zero-rated sale.
    expect(lines(quarter(2))).toEqual([10000, 0, 0, 0]);
    expect(lines(quarter(3))).toEqual([0, 0, 0, 0]);
    const year = hstReturn(hst, registration, hstPeriods(undefined, '2026')[0], businesses);
    expect(lines(year)).toEqual([170000, 20800, 1300, 19500]);
    expect(year.invoices).toBe(3);
  });

  it('counts an invoice at its subtotal while registered, and at its total before', () => {
    const s = summarizeBusiness(txs, categories, accountsById, businesses, 'acme', '2026', { hst, invoices });
    // B1 at its total; B2, B4 and B5 at their subtotals; the sale less its HST.
    expect(s.revenueCents).toBe(113000 + 100000 + 50000 + 10000 + 10000);
    expect(s.invoices).toMatchObject({ revenueCents: 273000, taxCents: 32500, totalCents: 292500 });
    expect(s.hstOffRevenueCents).toBe(13000 + 6500 + 1300);
    expect(s.hstOffCostsCents).toBe(1300);
    expect(s.netIncomeCents).toBe(283000 - 10000);
  });
});

describe('revenue from invoices, Quick Method', () => {
  const registration: HstRegistration = { registered: true, method: 'quick' };
  const invoices = [inv('C1', '2026-01-10', 100000, 13000), inv('C2', '2026-02-01', 50000, 0)];
  const txs = [
    tx('pay', 'acme-chq', '2026-01-12', 113000, 'biz-sales', { invoicePaymentIds: ['p1'] }),
    tx('sale', 'acme-chq', '2026-03-01', 22600, 'biz-sales'),
  ];
  const hst = hstRows(txs, categories, accountsById, businesses, registration, '2026', new Map(), invoices);

  it('remits the flat rate on HST-included invoice totals, with the 1% credit, and nothing on matched deposits', () => {
    const r = hstReturn(hst, registration, hstPeriods(registration, '2026')[0], businesses);
    // 8.8% of $1,130 and of $226 (zero-rated C2 has none), less 1% of both.
    expect(r.collectedCents).toBe(9944 + 1989);
    expect(r.quickCreditCents).toBe(1130 + 226);
    expect(lines(r)).toEqual([113000 + 50000 + 22600, 10577, 0, 10577]);
    expect(hst.byId.has('pay')).toBe(false);
  });

  it('reports invoice sales with their HST, less what’s remitted on them', () => {
    const s = summarizeBusiness(txs, categories, accountsById, businesses, 'acme', '2026', { hst, invoices });
    expect(s.revenueCents).toBe(113000 - (9944 - 1130) + 50000 + 22600 - (1989 - 226));
    expect(s.hstOffRevenueCents).toBe(10577);
  });
});

describe('the combined return, one business on each basis', () => {
  const registration: HstRegistration = { registered: true };
  const invoices = [
    inv('D1', '2026-02-01', 100000, 13000),
    // Side is on the cash basis: its synced invoice doesn't count.
    inv('E1', '2026-02-01', 999900, 129987, { businessId: 'side' }),
  ];
  const txs = [
    tx('acme-pay', 'acme-chq', '2026-02-05', 113000, 'biz-sales', { invoicePaymentIds: ['p1'] }),
    tx('acme-office', 'acme-chq', '2026-02-06', -5650, 'biz-office'),
    // Matched, but Side counts its deposits.
    tx('side-sale', 'side-chq', '2026-02-10', 56500, 'biz-sales', { invoicePaymentIds: ['p9'] }),
  ];
  const hst = hstRows(txs, categories, accountsById, businesses, registration, '2026', new Map(), invoices);
  const r = hstReturn(hst, registration, hstPeriods(registration, '2026')[0], businesses);
  const shareOf = (id: string) => r.byBusiness.find((b) => b.businessId === id)!;

  it('adds up each business’s share, each on its own basis', () => {
    expect(lines(r)).toEqual([150000, 19500, 650, 18850]);
    expect(lines(shareOf('acme'))).toEqual([100000, 13000, 650, 12350]);
    expect(lines(shareOf('side'))).toEqual([50000, 6500, 0, 6500]);
    expect([shareOf('acme').invoices, shareOf('side').invoices]).toEqual([1, 0]);
    for (const i of [0, 1, 2, 3]) expect(lines(shareOf('acme'))[i] + lines(shareOf('side'))[i]).toBe(lines(r)[i]);
  });

  it('flows into the tax set-aside through summarizeBusiness and hstReturn', () => {
    const years = taxReserveYears({ years: ['2026'], parts: txs, categories, accountsById, businesses, registration, receipts: new Map(), invoices });
    expect(years[0].netIncomeCents).toEqual([100000 - 5000, 50000]);
    const reserve = taxReserve({ years, registration, businesses, today: '2026-10-25', percent: 25, savingsCents: null });
    expect(reserve.items.map((i) => [i.kind, i.netIncomeCents ?? i.netTaxCents, i.cents])).toEqual([
      ['hst', 18850, 18850],
      ['income', 145000, 36250],
    ]);
  });
});

describe('smallSupplier with revenue from invoices', () => {
  const invoices = [
    inv('F0', '2025-05-01', 100000, 0),
    inv('F1', '2026-03-31', 1500000, 0),
    inv('F2', '2026-04-01', 1600000, 0),
    inv('F-void', '2026-05-01', 5000000, 0, { status: 'void' }),
    inv('F-usd', '2026-05-02', 5000000, 0, { currency: 'USD' }),
  ];
  const txs = [
    tx('pay', 'acme-chq', '2026-04-10', 1500000, 'biz-sales', { invoicePaymentIds: ['p1'] }),
    tx('side-sale', 'side-chq', '2026-01-05', 10000, 'biz-sales'),
  ];
  const quarters = (b: Business[], registration?: HstRegistration) =>
    Object.fromEntries(smallSupplier(txs, categories, accountsById, b, registration, '2026', '2026-10-25', invoices).quarters.map((q) => [q.quarter, q.cents]));

  it('counts the invoices by the quarter of their date, not the deposits paying them', () => {
    expect(quarters(businesses)).toEqual({ '2025-Q2': 100000, '2025-Q3': 0, '2025-Q4': 0, '2026-Q1': 1510000, '2026-Q2': 1600000, '2026-Q3': 0, '2026-Q4': 0 });
    const test = smallSupplier(txs, categories, accountsById, businesses, undefined, '2026', '2026-10-25', invoices);
    expect(test.highest.cents).toBe(3110000);
    expect(test.status).toBe('over');
    expect(test.quarterOver).toBeNull();
  });

  it('counts deposits on the cash basis, and an invoice issued while registered without its HST', () => {
    expect(quarters(allCash)['2026-Q2']).toBe(1500000);
    const taxed = [inv('G1', '2026-03-01', 100000, 13000)];
    const run = (registration: HstRegistration | undefined) =>
      smallSupplier([], categories, accountsById, businesses, registration, '2026', '2026-10-25', taxed).quarters.find((q) => q.quarter === '2026-Q1')!.cents;
    expect(run({ registered: true })).toBe(100000);
    expect(run(undefined)).toBe(113000);
  });
});

describe('switching to invoices from a year on', () => {
  // Switched in October 2026, from 2026: 2025 was filed on the cash basis.
  const switched: Business = { id: 'acme', name: 'Acme', revenueBasis: 'invoices', revenueBasisFrom: '2026-01-01' };
  const sw = [switched, side];
  const pay = (id: string, invoiceId: string, amountCents: number, date: string): InvoicePayment => ({
    id,
    businessId: 'acme',
    invoiceId,
    amountCents,
    date,
    method: 'etransfer',
    reference: null,
    receivedAt: 0,
  });
  const invoices = [inv('EARLY', '2025-05-01', 20000, 2600), inv('OLD', '2025-12-15', 100000, 13000), inv('NEW', '2026-03-01', 50000, 6500)];
  const payments = [pay('p-early', 'EARLY', 22600, '2025-06-01'), pay('p-old', 'OLD', 113000, '2026-11-10'), pay('p-new', 'NEW', 56500, '2026-03-20')];
  const txs = [
    tx('dep-early', 'acme-chq', '2025-06-01', 22600, 'biz-sales', { invoicePaymentIds: ['p-early'] }),
    // The reviewer's case: last year's invoice, paid after the switch.
    tx('dep-old', 'acme-chq', '2026-11-10', 113000, 'biz-sales', { invoicePaymentIds: ['p-old'] }),
    tx('dep-new', 'acme-chq', '2026-03-20', 56500, 'biz-sales', { invoicePaymentIds: ['p-new'] }),
  ];
  const summary = (year: string, options: Parameters<typeof summarizeBusiness>[6] = { invoices, payments }, t = txs) =>
    summarizeBusiness(t, categories, accountsById, sw, 'acme', year, options);

  it('counts a deposit paying an invoice from before the switch as revenue when it lands, once', () => {
    const s = summary('2026');
    expect(s.basis).toBe('invoices');
    // dep-old's money, and NEW (not dep-new, its payment).
    expect(s.revenueCents).toBe(113000 + 56500);
    expect(s.invoices?.list.map((i) => i.id)).toEqual(['NEW']);
    expect(s.invoicePayments).toEqual({ count: 1, cents: 56500 });
    // Tied to an invoice, so not flagged as a sale that may be counted twice.
    expect(s.unmatchedSales).toEqual({ count: 0, cents: 0 });
    // 2025 is on the cash basis: OLD isn't counted there, so dep-old in 2026 is its only count.
    expect(summary('2025').invoices).toBeNull();
    expect(summary('2025').revenueCents).toBe(22600);
  });

  it('does the same for a deposit the user tied to the invoice, before its payment was recorded', () => {
    const said = [tx('dep-old', 'acme-chq', '2026-11-10', 113000, 'biz-sales', { invoiceIds: ['OLD'] })];
    expect(summary('2026', { invoices, payments: [] }, said).revenueCents).toBe(113000 + 56500);
    // One paying invoices from both sides of the switch counts in full.
    const both = [tx('dep-both', 'acme-chq', '2026-11-10', 169500, 'biz-sales', { invoiceIds: ['OLD', 'NEW'] })];
    expect(summary('2026', { invoices, payments: [] }, both).revenueCents).toBe(169500 + 56500);
    // A payment not loaded is taken as one on an invoice from the switch on.
    expect(summary('2026', { invoices, payments: [] }).revenueCents).toBe(56500);
  });

  it('keeps a year before the switch wholly on the cash basis', () => {
    const s = summary('2025');
    expect(s.basis).toBe('cash');
    expect(s.invoicePayments).toEqual({ count: 0, cents: 0 });
    expect(s.lines.map((l) => [l.line, l.names, l.amountCents])).toEqual([['8000', ['Sales, fees & commissions'], 22600]]);
    const registration: HstRegistration = { registered: true };
    const hst2025 = hstRows(txs, categories, accountsById, sw, registration, '2025', new Map(), invoices, payments);
    expect(hst2025.rows.map((r) => [r.id, r.taxCents, r.taxFrom])).toEqual([['dep-early', 2600, null]]);
  });

  it('takes the HST on a pre-switch invoice’s payment from the deposit, and on a later invoice from the invoice', () => {
    const registration: HstRegistration = { registered: true };
    const hst = hstRows(txs, categories, accountsById, sw, registration, '2026', new Map(), invoices, payments);
    expect(hst.rows.map((r) => [r.id, r.taxCents, r.taxFrom])).toEqual([
      ['invoice:acme:NEW', 6500, 'invoice'],
      ['dep-old', 13000, null],
    ]);
    const r = hstReturn(hst, registration, hstPeriods(undefined, '2026')[0], sw);
    expect(lines(r)).toEqual([150000, 19500, 0, 19500]);
    expect(summary('2026', { hst, invoices, payments }).revenueCents).toBe(150000);
    const years = taxReserveYears({ years: ['2025', '2026'], parts: txs, categories, accountsById, businesses: sw, registration, receipts: new Map(), invoices, payments });
    expect(years.map((y) => y.netIncomeCents[0])).toEqual([20000, 150000]);
  });

  it('uses each quarter’s own basis in a run of four that spans the switch', () => {
    // A run of four ending in 2026-Q1 starts in 2025-Q2, on the cash basis.
    const early = [
      tx('dep-early', 'acme-chq', '2025-06-01', 22600, 'biz-sales', { invoicePaymentIds: ['p-early'] }),
      tx('dep-q4', 'acme-chq', '2025-12-20', 10000, 'biz-sales'),
      ...txs.slice(1),
    ];
    const test = smallSupplier(early, categories, accountsById, sw, undefined, '2026', '2026-12-31', invoices, payments);
    expect(Object.fromEntries(test.quarters.map((q) => [q.quarter, q.cents]))).toEqual({
      // Cash: the deposits, matched or not; EARLY and OLD themselves aren't counted.
      '2025-Q2': 22600,
      '2025-Q3': 0,
      '2025-Q4': 10000,
      // Invoices: NEW, not dep-new; dep-old pays OLD, from before the switch, so it counts as it lands.
      '2026-Q1': 56500,
      '2026-Q2': 0,
      '2026-Q3': 0,
      '2026-Q4': 113000,
    });
    expect(test.highest).toEqual({ from: '2026-Q1', to: '2026-Q4', cents: 169500 });
  });
});

describe('deposits that may pay an invoice, not confirmed yet', () => {
  // Counts revenue from invoices from 2026; 2025 was on the cash basis.
  const switched: Business = { id: 'acme', name: 'Acme', revenueBasis: 'invoices', revenueBasisFrom: '2026-01-01' };
  const sw = [switched, side];
  const registration: HstRegistration = { registered: true };
  const pay = (id: string, invoiceId: string, amountCents: number, date: string, patch: Partial<InvoicePayment> = {}): InvoicePayment => ({
    id,
    businessId: 'acme',
    invoiceId,
    amountCents,
    date,
    method: 'etransfer',
    reference: null,
    receivedAt: 0,
    ...patch,
  });
  const etransfer = (id: string, date: string, amountCents: number, patch: Partial<Transaction> = {}) =>
    tx(id, 'acme-chq', date, amountCents, 'biz-sales', { description: 'INTERAC E-TRANSFER FROM CLIENT', ...patch });
  const run = (txs: Transaction[], invoices: Invoice[], payments: InvoicePayment[] = [], year = '2026') => {
    const hst = hstRows(txs, categories, accountsById, sw, registration, year, new Map(), invoices, payments);
    const s = summarizeBusiness(txs, categories, accountsById, sw, 'acme', year, { hst, invoices, payments });
    const r = hstReturn(hst, registration, hstPeriods(undefined, year)[0], sw);
    return { hst, s, r };
  };
  const i1 = inv('i1', '2026-10-01', 100000, 13000);

  it('holds out a deposit of an open invoice’s balance: revenue and HST collected once, from the invoice', () => {
    const { hst, s, r } = run([etransfer('d1', '2026-10-05', 113000)], [i1]);
    expect(s.revenueCents).toBe(100000);
    expect(lines(r)).toEqual([100000, 13000, 0, 13000]);
    expect(s.unconfirmed).toEqual({ count: 1, cents: 113000, list: [expect.objectContaining({ id: 'd1' })] });
    expect(s.unmatchedSales).toEqual({ count: 0, cents: 0 });
    expect(hst.byId.has('d1')).toBe(false);
    expect(hst.unconfirmed).toEqual([{ id: 'd1', date: '2026-10-05', businessId: 'acme', amountCents: 113000 }]);
    expect(r.unconfirmed).toEqual({ count: 1, cents: 113000 });
    // Not in the small-supplier test either: the invoice is.
    const test = smallSupplier([etransfer('d1', '2026-10-05', 113000)], categories, accountsById, sw, undefined, '2026', '2026-12-31', [i1]);
    expect(test.quarters.find((q) => q.quarter === '2026-Q4')?.cents).toBe(113000);
  });

  it('counts it once the user decides: a confirmed payment stays out, one turned down is a sale', () => {
    const confirmed = run([etransfer('d1', '2026-10-05', 113000, { invoiceIds: ['i1'] })], [i1]);
    expect([confirmed.s.revenueCents, confirmed.s.unconfirmed.count, confirmed.s.invoicePayments.count]).toEqual([100000, 0, 1]);
    for (const patch of [{ notInvoicePayment: true }, { notInvoiceMatch: ['invoice:i1'] }]) {
      const { s, r } = run([etransfer('d1', '2026-10-05', 113000, patch)], [i1]);
      expect([s.revenueCents, s.unconfirmed.count, r.line103Cents]).toEqual([200000, 0, 26000]);
    }
  });

  it('holds a deposit suggested for a recorded payment, and for a part payment, but not an unrecorded part payment', () => {
    const partial = { ...i1, status: 'partial' as const };
    // $500 recorded and deposited, then the $630 left (the balance) deposited before it's recorded.
    const { s } = run([etransfer('d1', '2026-10-05', 50000), etransfer('d2', '2026-10-20', 63000)], [partial], [pay('p1', 'i1', 50000, '2026-10-05')]);
    expect(s.unconfirmed).toMatchObject({ count: 2, cents: 113000 });
    expect(s.revenueCents).toBe(100000);
    // Nothing recorded: $500 fits no invoice's balance, so it counts as a sale, flagged as maybe a payment.
    const unrecorded = run([etransfer('d1', '2026-10-05', 50000)], [i1]).s;
    expect(unrecorded.unconfirmed.count).toBe(0);
    expect(unrecorded.unmatchedSales).toEqual({ count: 1, cents: 50000 });
    expect(unrecorded.revenueCents).toBe(100000 + 50000 - 5752);
  });

  it('holds one deposit per open invoice of the same amount, the earliest first', () => {
    const i2 = inv('i2', '2026-10-02', 100000, 13000);
    const deposits = [etransfer('d1', '2026-10-05', 113000), etransfer('d2', '2026-10-06', 113000), etransfer('d3', '2026-10-07', 113000)];
    const { s, r } = run(deposits, [i1, i2]);
    expect(s.unconfirmed.list.map((t) => t.id)).toEqual(['d1', 'd2']);
    // The third is a sale of its own.
    expect(s.unmatchedSales).toEqual({ count: 1, cents: 113000 });
    expect(s.revenueCents).toBe(200000 + 100000);
    expect(r.line103Cents).toBe(26000 + 13000);
  });

  it('doesn’t hold a deposit dated before its invoice, unless a payment recorded on it matches', () => {
    const early = run([etransfer('d1', '2026-09-25', 113000)], [i1]).s;
    expect([early.unconfirmed.count, early.unmatchedSales.count, early.revenueCents]).toEqual([0, 1, 200000]);
    const recorded = run([etransfer('d1', '2026-09-25', 113000)], [i1], [pay('p1', 'i1', 113000, '2026-10-01')]).s;
    expect([recorded.unconfirmed.count, recorded.revenueCents]).toEqual([1, 100000]);
  });

  it('keeps the cash-basis years, and payments on invoices from them, as they were', () => {
    const old = inv('old', '2025-12-01', 100000, 13000);
    const txs = [etransfer('d-2025', '2025-12-20', 113000), etransfer('d-2026', '2026-01-10', 113000)];
    // 2025 is on the cash basis: its deposit is revenue, whatever invoice it fits.
    const y2025 = run(txs, [old], [], '2025');
    expect([y2025.s.basis, y2025.s.revenueCents, y2025.s.unconfirmed.count, y2025.r.line103Cents]).toEqual(['cash', 100000, 0, 13000]);
    // In 2026, a deposit fitting only last year's invoice (never counted itself) is revenue when it lands.
    const y2026 = run([txs[1]], [old]);
    expect([y2026.s.revenueCents, y2026.s.unconfirmed.count]).toEqual([100000, 0]);
  });

  it('is only for sales deposits in CAD of a business counting revenue from invoices', () => {
    const other = [
      tx('interest', 'acme-chq', '2026-10-05', 113000, 'biz-other-income'),
      tx('usd', 'acme-usd', '2026-10-05', 113000, 'biz-sales'),
      tx('side', 'side-chq', '2026-10-05', 113000, 'biz-sales'),
    ];
    const sideInvoice = inv('s1', '2026-10-01', 100000, 13000, { businessId: 'side' });
    const { s } = run(other, [i1, { ...i1, id: 'i-usd', currency: 'USD' }, sideInvoice]);
    expect(s.unconfirmed.count).toBe(0);
    const side = summarizeBusiness(other, categories, accountsById, sw, 'side', '2026', { invoices: [sideInvoice] });
    expect([side.basis, side.revenueCents, side.unconfirmed.count]).toEqual(['cash', 113000, 0]);
  });

  it('flows into the tax set-aside, and says how much is held out', () => {
    const txs = [etransfer('d1', '2026-10-05', 113000)];
    const years = taxReserveYears({ years: ['2026'], parts: txs, categories, accountsById, businesses: sw, registration, receipts: new Map(), invoices: [i1] });
    expect(years[0].netIncomeCents).toEqual([100000, 0]);
    expect(years[0].unconfirmed).toEqual({ count: 1, cents: 113000 });
    const reserve = taxReserve({ years, registration, businesses: sw, today: '2026-11-11', percent: 25, savingsCents: null });
    expect(reserve.items.map((i) => [i.kind, i.cents])).toEqual([
      ['hst', 13000],
      ['income', 25000],
    ]);
    expect(reserve.unconfirmed).toEqual({ count: 1, cents: 113000 });
  });
});
