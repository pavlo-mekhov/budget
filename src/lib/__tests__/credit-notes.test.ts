import Papa from 'papaparse';

import { missingBusinessCategories } from '../business';
import { summarizeBusiness } from '../business-summary';
import { defaultCategories } from '../defaults';
import { hstPeriods, hstReturn, hstRows, smallSupplier, type HstLines } from '../hst';
import { invoiceBalances } from '../invoice-match';
import { creditNoteRowId, creditNotesIn } from '../revenue-basis';
import { taxReserveYears } from '../tax-reserve';
import type { Business, CreditNote, HstRegistration, Invoice, InvoicePayment, Transaction } from '../types';
import { yearEndCsv } from '../year-end';

/**
 * Credit notes synced from the invoicing platform: on the 'invoices' basis each issued one comes off revenue and
 * GST/HST collected on its own date, not its invoice's; void ones, and ones whose invoice never counted, don't; on the
 * cash basis nothing changes.
 */

const personal = defaultCategories();
const categories = [...personal, ...missingBusinessCategories(personal)];
const accountsById = new Map<string, { name: string; businessId: string | null; currency: 'CAD' | 'USD' }>([
  ['acme-chq', { name: 'Acme chequing', businessId: 'acme', currency: 'CAD' }],
  ['side-chq', { name: 'Side chequing', businessId: 'side', currency: 'CAD' }],
]);
// Acme counts revenue from its invoices from 2025 on; Side stays on the cash basis.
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

const note = (id: string, invoiceId: string, issueDate: string, subtotalCents: number, taxCents: number, patch: Partial<CreditNote> = {}): CreditNote => ({
  id,
  businessId: 'acme',
  number: id,
  invoiceId,
  client: { id: 'c1', name: 'Client' },
  issueDate,
  currency: 'CAD',
  subtotalCents,
  taxCents,
  totalCents: subtotalCents + taxCents,
  status: 'issued',
  reason: null,
  updatedAt: 0,
  receivedAt: 0,
  ...patch,
});

const invoices = [
  // Issued in 2025 (on the invoices basis then too): its credit note in January 2026 comes off 2026.
  inv('A0', '2025-12-01', 200000, 26000),
  inv('A1', '2026-01-15', 100000, 13000),
  // Before Acme's switch: it was never revenue, its deposit was.
  inv('A-pre', '2024-11-01', 50000, 6500),
  inv('A-void', '2026-02-01', 30000, 3900, { status: 'void' }),
  inv('A-usd', '2026-02-05', 10000, 0, { currency: 'USD' }),
  inv('S1', '2026-01-20', 10000, 1300, { businessId: 'side' }),
];
const creditNotes = [
  note('CN3', 'A0', '2026-01-05', 20000, 2600),
  // In Q2, while its invoice is in Q1.
  note('CN1', 'A1', '2026-04-10', 10000, 1300),
  note('CN-void', 'A1', '2026-03-11', 50000, 6500, { status: 'void' }),
  note('CN-pre', 'A-pre', '2026-02-01', 5000, 650),
  note('CN-ghost', 'ghost', '2026-02-02', 1000, 130),
  note('CN-onvoid', 'A-void', '2026-02-03', 3000, 390),
  note('CN-usd', 'A-usd', '2026-02-06', 1000, 0, { currency: 'USD' }),
  // Side's, on the cash basis.
  note('CN-side', 'S1', '2026-02-04', 10000, 1300, { businessId: 'side' }),
];
// A1 was paid in full in February; after CN1 the platform reversed that payment and recorded what's left, moving the
// credited money to the client's credit. The store leaves the reversed one out, so only the new version is here.
const payments: InvoicePayment[] = [
  { id: 'p1-r1', businessId: 'acme', invoiceId: 'A1', amountCents: 101700, date: '2026-02-10', method: 'etransfer', reference: null, receivedAt: 0 },
];
const txs = [tx('pay1', 'acme-chq', '2026-02-10', 113000, 'biz-sales', { invoicePaymentIds: ['p1'] })];
const lines = (r: HstLines) => [r.line101Cents, r.line103Cents, r.line106Cents, r.line109Cents];

describe('creditNotesIn', () => {
  it('counts issued notes on invoices that counted, on their own dates, and says why the others don’t', () => {
    const found = creditNotesIn(creditNotes, invoices, 'acme', '2026-01-01', '2026-12-31', '2025-01-01');
    expect(found.counted.map(({ note, invoice }) => [note.id, invoice.id])).toEqual([
      ['CN3', 'A0'],
      ['CN1', 'A1'],
    ]);
    expect(found.notCounted.map(({ note, why }) => [note.id, why])).toEqual([
      ['CN-pre', 'invoice-before-basis'],
      ['CN-ghost', 'invoice-missing'],
      ['CN-onvoid', 'invoice-void'],
      ['CN-usd', 'other-currency'],
    ]);
    // A void note is in neither list; another business's isn't this one's.
    expect([...found.counted.map((x) => x.note.id), ...found.notCounted.map((x) => x.note.id)]).not.toContain('CN-void');
    expect(creditNotesIn(creditNotes, invoices, 'acme', '2026-04-01', '2026-06-30', '2025-01-01').counted.map((x) => x.note.id)).toEqual(['CN1']);
    expect(creditNoteRowId(creditNotes[0])).toBe('credit:acme:CN3');
  });
});

describe('summarizeBusiness: credit notes on the invoices basis, not registered', () => {
  const summary = (year: string, b = businesses, notes = creditNotes) => summarizeBusiness(txs, categories, accountsById, b, 'acme', year, { invoices, payments, creditNotes: notes });

  it('takes each issued note’s total off revenue in the month of its own date, once', () => {
    const s = summary('2026');
    // A1 at its total, less CN3 (on a 2025 invoice) and CN1; the deposit paying A1 isn't counted again.
    expect(s.revenueCents).toBe(113000 - 22600 - 11300);
    expect(s.invoicePayments).toEqual({ count: 1, cents: 113000 });
    expect(s.invoices?.credits).toMatchObject({ revenueCents: 33900, taxCents: 3900, totalCents: 33900 });
    expect(s.invoices?.credits.list.map((c) => c.id)).toEqual(['CN3', 'CN1']);
    expect(s.lines.map((l) => [l.line, l.names, l.amountCents, l.count])).toEqual([['8000', ['Invoices', 'Credit notes'], 79100, 3]]);
    expect(s.months.map((m) => [m.month, m.revenueCents])).toEqual([
      ['2026-01', 113000 - 22600],
      ['2026-04', -11300],
    ]);
    expect(s.netIncomeCents).toBe(79100);
  });

  it('leaves the invoice’s own year alone', () => {
    const s = summary('2025');
    expect(s.revenueCents).toBe(226000);
    expect(s.invoices?.credits.list).toEqual([]);
  });

  it('is the same as before with no credit notes, or only void ones', () => {
    const none = summary('2026', businesses, []);
    expect(none.revenueCents).toBe(113000);
    expect(none.invoices?.credits).toEqual({ list: [], revenueCents: 0, taxCents: 0, totalCents: 0 });
    expect(summary('2026', businesses, creditNotes.filter((c) => c.id === 'CN-void')).revenueCents).toBe(113000);
  });

  it('changes nothing on the cash basis: the deposits are the revenue, and a note moves no money', () => {
    // The money back for CN1 went out of the bank: on the cash basis that refund is what takes it off, once.
    const cashTxs = [...txs, tx('refund', 'acme-chq', '2026-04-12', -11300, 'biz-sales')];
    const run = (notes: CreditNote[]) => summarizeBusiness(cashTxs, categories, accountsById, allCash, 'acme', '2026', { invoices, payments, creditNotes: notes });
    const s = run(creditNotes);
    expect(s.basis).toBe('cash');
    expect(s.revenueCents).toBe(113000 - 11300);
    expect(s.invoices).toBeNull();
    expect(s.salesRefunds).toEqual({ count: 0, cents: 0, list: [] });
    expect(s).toEqual(run([]));
  });

  it('flags money out on Sales on the invoices basis once there are credit notes, as a refund for one would count twice', () => {
    const withRefund = [...txs, tx('refund', 'acme-chq', '2026-04-12', -11300, 'biz-sales')];
    const s = summarizeBusiness(withRefund, categories, accountsById, businesses, 'acme', '2026', { invoices, payments, creditNotes });
    // Still counted as before: flagged to check, not dropped.
    expect(s.revenueCents).toBe(79100 - 11300);
    expect(s.salesRefunds.count).toBe(1);
    expect(s.salesRefunds.cents).toBe(11300);
    expect(s.salesRefunds.list.map((t) => t.id)).toEqual(['refund']);
    const noNotes = summarizeBusiness(withRefund, categories, accountsById, businesses, 'acme', '2026', { invoices, payments });
    expect(noNotes.salesRefunds.count).toBe(0);
  });
});

describe('hstRows and hstReturn: credit notes, registered, regular method', () => {
  const registration: HstRegistration = { registered: true, period: 'quarterly' };
  const hst = hstRows(txs, categories, accountsById, businesses, registration, '2026', new Map(), invoices, payments, creditNotes);
  const period = (i: number) => hstReturn(hst, registration, hstPeriods(registration, '2026')[i], businesses);
  const year = hstReturn(hst, registration, hstPeriods(undefined, '2026')[0], businesses);

  it('takes each note’s tax off as a negative sale on its own date', () => {
    expect(hst.rows.map((r) => [r.id, r.date, r.grossCents, r.taxCents, r.taxFrom])).toEqual([
      ['credit:acme:CN3', '2026-01-05', -22600, -2600, 'credit-note'],
      ['invoice:acme:A1', '2026-01-15', 113000, 13000, 'invoice'],
      ['credit:acme:CN1', '2026-04-10', -11300, -1300, 'credit-note'],
    ]);
    // Not the deposit paying A1, nor the notes that don't count, nor Side's (cash basis: from its deposits).
    expect(hst.byId.has('pay1')).toBe(false);
  });

  it('puts each note in the period of its date, not its invoice’s', () => {
    const q1 = period(0);
    expect(lines(q1)).toEqual([100000 - 20000, 13000 - 2600, 0, 13000 - 2600]);
    expect([q1.creditNotes, q1.creditNotesLine103Cents, q1.invoices]).toEqual([1, 2600, 1]);
    // Q2 has only CN1: a refund of tax, with no sale against it.
    const q2 = period(1);
    expect(lines(q2)).toEqual([-10000, -1300, 0, -1300]);
    expect([q2.creditNotes, q2.creditNotesLine103Cents]).toEqual([1, 1300]);
    expect(lines(year)).toEqual([70000, 9100, 0, 9100]);
    // Their tax: line 103 without them less line 103 with them.
    const without = hstReturn(hstRows(txs, categories, accountsById, businesses, registration, '2026', new Map(), invoices, payments, []), registration, year.period, businesses);
    expect(year.creditNotesLine103Cents).toBe(without.line103Cents - year.line103Cents);
    expect(year.creditNotesLine103Cents).toBe(2600 + 1300);
    expect(year.byBusiness.find((b) => b.businessId === 'acme')?.creditNotes).toBe(2);
  });

  it('leaves the invoice’s year as it was', () => {
    const hst2025 = hstRows(txs, categories, accountsById, businesses, registration, '2025', new Map(), invoices, payments, creditNotes);
    const r = hstReturn(hst2025, registration, hstPeriods(undefined, '2025')[0], businesses);
    expect(lines(r)).toEqual([200000, 26000, 0, 26000]);
    expect(r.creditNotes).toBe(0);
  });

  it('takes the subtotal off revenue and the tax off what came off it', () => {
    const s = summarizeBusiness(txs, categories, accountsById, businesses, 'acme', '2026', { hst, invoices, payments, creditNotes });
    expect(s.revenueCents).toBe(100000 - 20000 - 10000);
    expect(s.hstOffRevenueCents).toBe(13000 - 2600 - 1300);
    expect(s.invoices?.credits).toMatchObject({ revenueCents: 30000, taxCents: 3900, totalCents: 33900 });
  });

  it('flows into the tax set-aside', () => {
    const years = taxReserveYears({ years: ['2026'], parts: txs, categories, accountsById, businesses, registration, receipts: new Map(), invoices, payments, creditNotes });
    expect(years[0].netIncomeCents).toEqual([70000, 0]);
    expect(years[0].hst && lines(hstReturn(years[0].hst, registration, hstPeriods(undefined, '2026')[0], businesses))).toEqual([70000, 9100, 0, 9100]);
  });

  it('takes no tax off for a note on an invoice issued before registration: its total comes off revenue, as the invoice counted', () => {
    const from: HstRegistration = { registered: true, registeredFrom: '2026-02-01' };
    const rows = hstRows(txs, categories, accountsById, businesses, from, '2026', new Map(), invoices, payments, creditNotes);
    expect(rows.byId.has('credit:acme:CN1')).toBe(false);
    expect(rows.byId.has('credit:acme:CN3')).toBe(false);
    const s = summarizeBusiness(txs, categories, accountsById, businesses, 'acme', '2026', { hst: rows, invoices, payments, creditNotes });
    expect(s.revenueCents).toBe(113000 - 22600 - 11300);
    expect(s.hstOffRevenueCents).toBe(0);
  });

  it('changes nothing on the cash basis', () => {
    const cash = (notes: CreditNote[]) => hstRows(txs, categories, accountsById, allCash, registration, '2026', new Map(), invoices, payments, notes);
    expect(cash(creditNotes)).toEqual(cash([]));
    expect(lines(hstReturn(cash(creditNotes), registration, hstPeriods(undefined, '2026')[0], allCash))).toEqual([100000, 13000, 0, 13000]);
  });
});

describe('credit notes, Quick Method', () => {
  const registration: HstRegistration = { registered: true, method: 'quick' };
  const quickInvoices = [inv('C1', '2026-01-10', 100000, 13000)];
  const quickNotes = [note('CN-q', 'C1', '2026-02-01', 10000, 1300)];
  const hst = hstRows([], categories, accountsById, businesses, registration, '2026', new Map(), quickInvoices, [], quickNotes);

  it('gives back the flat rate and the 1% credit on the note’s HST-included total', () => {
    const r = hstReturn(hst, registration, hstPeriods(registration, '2026')[0], businesses);
    // 8.8% of $1,130 less 8.8% of $113, and 1% of each.
    expect(r.collectedCents).toBe(9944 - 994);
    expect(r.quickCreditCents).toBe(1130 - 113);
    expect(lines(r)).toEqual([113000 - 11300, 7933, 0, 7933]);
    // Line 103 drops by the note's remittance less its credit, $8.81, not by its HST of $13.00.
    expect([r.creditNotes, r.creditNotesLine103Cents]).toEqual([1, 994 - 113]);
    const without = hstRows([], categories, accountsById, businesses, registration, '2026', new Map(), quickInvoices, [], []);
    expect(hstReturn(without, registration, r.period, businesses).line103Cents - r.line103Cents).toBe(881);
  });

  it('says so in the year-end pack', () => {
    const csv = yearEndCsv({
      year: '2026',
      today: '2026-10-25',
      businesses,
      parts: [],
      categories,
      accountsById,
      registration,
      receipts: new Map(),
      invoices: quickInvoices,
      payments: [],
      creditNotes: quickNotes,
    });
    expect(csv).toContain(
      '1 credit note takes $8.81 off line 103 (the Quick Method remittance on it less the 1% credit, not its HST) and its amount off line 101, in the period of its own date'
    );
  });

  it('counts the change to the credit later sales earn when a note brings the year back under its $30,000', () => {
    // $30,510 of sales, then a $1,130 note (back to $29,380), then a $1,130 sale in Q2 (back to $30,510).
    const quarterly: HstRegistration = { ...registration, period: 'quarterly' };
    const capInvoices = [inv('C1', '2026-01-10', 2700000, 351000), inv('C2', '2026-04-15', 100000, 13000)];
    const capNotes = [note('CN-cap', 'C1', '2026-02-01', 100000, 13000)];
    const run = (notes: CreditNote[]) => hstRows([], categories, accountsById, businesses, quarterly, '2026', new Map(), capInvoices, [], notes);
    const [withNotes, withoutNotes] = [run(capNotes), run([])];
    // The note gives back $620 of the credit, which C2 then earns; without it C2 earns none.
    expect(withNotes.byId.get('credit:acme:CN-cap')?.quickCreditCents).toBe(-620);
    expect(withNotes.byId.get('invoice:acme:C2')?.quickCreditCents).toBe(620);
    expect(withoutNotes.byId.get('invoice:acme:C2')?.quickCreditCents).toBe(0);
    for (const period of [hstPeriods(undefined, '2026')[0], ...hstPeriods(quarterly, '2026')]) {
      const r = hstReturn(withNotes, quarterly, period, businesses);
      const off = hstReturn(withoutNotes, quarterly, period, businesses).line103Cents - r.line103Cents;
      expect(r.creditNotesLine103Cents).toBe(off);
      expect(r.byBusiness.reduce((sum, b) => sum + b.creditNotesLine103Cents, 0)).toBe(off);
    }
    // The year: the note's remittance alone, as the credit is the full $300 either way.
    expect(hstReturn(withNotes, quarterly, hstPeriods(undefined, '2026')[0], businesses).creditNotesLine103Cents).toBe(9944);
    // Q1: the remittance less the credit given back. Q2 has no note, but C2's credit is the note's doing.
    expect(hstReturn(withNotes, quarterly, hstPeriods(quarterly, '2026')[0], businesses).creditNotesLine103Cents).toBe(9944 - 620);
    expect(hstReturn(withNotes, quarterly, hstPeriods(quarterly, '2026')[1], businesses).creditNotesLine103Cents).toBe(620);
  });

  it('reports the sales with their HST, less what’s remitted on them, net of the note', () => {
    const s = summarizeBusiness([], categories, accountsById, businesses, 'acme', '2026', { hst, invoices: quickInvoices, creditNotes: quickNotes });
    expect(s.revenueCents).toBe(113000 - 11300 - 7933);
    expect(s.hstOffRevenueCents).toBe(7933);
  });
});

describe('smallSupplier: credit notes', () => {
  const quarters = (b: Business[], notes = creditNotes) =>
    Object.fromEntries(smallSupplier(txs, categories, accountsById, b, undefined, '2026', '2026-10-25', invoices, payments, notes).quarters.map((q) => [q.quarter, q.cents]));

  it('takes each note off the quarter of its own date', () => {
    expect(quarters(businesses)).toEqual({
      '2025-Q2': 0,
      '2025-Q3': 0,
      '2025-Q4': 226000,
      '2026-Q1': 113000 - 22600,
      '2026-Q2': -11300,
      '2026-Q3': 0,
      '2026-Q4': 0,
    });
  });

  it('changes nothing on the cash basis', () => {
    expect(quarters(allCash)).toEqual(quarters(allCash, []));
  });
});

describe('invoiceBalances: credited', () => {
  it('owes the total less what’s paid and credited, leaving void notes out', () => {
    const [a1] = invoiceBalances([inv('A1', '2026-01-15', 100000, 13000)], payments, creditNotes);
    expect([a1.paidCents, a1.creditedCents, a1.balanceCents]).toEqual([101700, 11300, 0]);
    const [open] = invoiceBalances([inv('A1', '2026-01-15', 100000, 13000)], [], creditNotes);
    expect([open.creditedCents, open.balanceCents]).toEqual([11300, 101700]);
    // Another business's note with the same invoice ID isn't this one's.
    const [theirs] = invoiceBalances([inv('S1', '2026-01-20', 10000, 1300, { businessId: 'side' })], [], [note('x', 'S1', '2026-02-01', 100, 13)]);
    expect(theirs.creditedCents).toBe(0);
  });
});

describe('yearEndCsv: credit notes', () => {
  const registration: HstRegistration = { registered: true };
  const pack = (notes: CreditNote[], extra: Transaction[] = []) =>
    yearEndCsv({
      year: '2026',
      today: '2026-10-25',
      businesses,
      parts: [...txs, ...extra],
      categories,
      accountsById,
      registration,
      receipts: new Map(),
      invoices,
      payments,
      creditNotes: notes,
    });
  const parse = (csv: string) => Papa.parse<string[]>(csv.replace(/\r\n$/, ''), { newline: '\r\n', delimiter: ',' }).data;
  /** A section's rows as objects, by the start of its title. */
  const section = (csv: string, title: string) => {
    const rows = parse(csv);
    const start = rows.findIndex((r) => r[0].startsWith(title));
    if (start < 0) return null;
    const head = rows[start + 1];
    const body: Record<string, string>[] = [];
    for (const r of rows.slice(start + 2)) {
      if (r.length !== head.length) break;
      body.push(Object.fromEntries(head.map((h, i) => [h, r[i]])));
    }
    return body;
  };
  const csv = pack(creditNotes);

  it('lists the year’s notes, each with what it takes off or why it doesn’t', () => {
    expect(section(csv, 'Credit notes')?.map((r) => [r.Business, r.Number, r.Invoice, r.Date, r.Subtotal, r.Tax, r.Total, r.Counted])).toEqual([
      ['Acme', 'CN3', 'A0', '2026-01-05', '200.00', '26.00', '226.00', 'Off revenue (subtotal) and GST/HST collected (tax)'],
      ['Acme', 'CN-pre', 'A-pre', '2026-02-01', '50.00', '6.50', '56.50', 'Not counted: its invoice is from before revenue counted from invoices (cash basis then)'],
      ['Acme', 'CN-ghost', '', '2026-02-02', '10.00', '1.30', '11.30', 'Not counted: its invoice is not synced'],
      ['Acme', 'CN-onvoid', 'A-void', '2026-02-03', '30.00', '3.90', '33.90', 'Not counted: its invoice is void'],
      ['Acme', 'CN-usd', 'A-usd', '2026-02-06', '10.00', '0.00', '10.00', 'Not counted: in another currency, no currency conversion yet'],
      ['Acme', 'CN1', 'A1', '2026-04-10', '100.00', '13.00', '113.00', 'Off revenue (subtotal) and GST/HST collected (tax)'],
    ]);
  });

  it('takes them off the T2125 and the return, and says so', () => {
    const t2125 = section(csv, 'T2125 summary')?.find((r) => r.Business === 'Acme' && r.Line === '8000');
    expect([t2125?.Categories, t2125?.Amount, t2125?.Transactions]).toEqual(['Invoices; Credit notes', '700.00', '3']);
    const ret = section(csv, 'GST/HST return')?.find((r) => r.Period === '2026' && r.Business === 'All businesses');
    expect([ret?.['Line 101'], ret?.['Line 103']]).toEqual(['700.00', '91.00']);
    expect(csv).toContain('2 credit notes take $39.00 of tax off line 103 (and their amount off line 101), in the period of their own date');
  });

  it('flags money out on Sales as maybe counted twice', () => {
    const flagged = pack(creditNotes, [tx('refund', 'acme-chq', '2026-04-12', -11300, 'biz-sales')]);
    expect(section(flagged, 'Needs attention')?.find((r) => r.Description === 'refund')?.Reason).toMatch(/^Money out on Sales/);
  });

  it('leaves the section out with no credit notes, or only void ones', () => {
    expect(section(pack([]), 'Credit notes')).toBeNull();
    expect(section(pack(creditNotes.filter((c) => c.status === 'void')), 'Credit notes')).toBeNull();
    expect(pack([])).not.toContain('credit note');
  });
});
