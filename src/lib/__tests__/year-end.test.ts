import Papa from 'papaparse';

import { missingBusinessCategories } from '../business';
import { defaultCategories } from '../defaults';
import type { ReceiptTaxes } from '../hst';
import { expandSplits } from '../splits';
import type { Business, HstRegistration, Invoice, Transaction } from '../types';
import { csvMoney, MISSING_RECEIPT_OVER_CENTS, toCsv, yearEndCsv, yearEndFileName, type YearEndInput } from '../year-end';

const personal = defaultCategories();
const categories = [...personal, ...missingBusinessCategories(personal), { id: 'biz-mystery', name: 'Mystery', group: 'business' as const, monthlyLimitCents: null, order: 99 }];
const accountsById = new Map<string, { name: string; businessId: string | null; currency: 'CAD' | 'USD' }>([
  ['acme-chq', { name: 'Acme chequing', businessId: 'acme', currency: 'CAD' }],
  ['acme-usd', { name: 'Acme USD', businessId: 'acme', currency: 'USD' }],
  ['side-visa', { name: 'Side, "Visa"', businessId: 'side', currency: 'CAD' }],
  ['chq', { name: 'Personal chequing', businessId: null, currency: 'CAD' }],
]);
const businesses: Business[] = [
  { id: 'acme', name: 'Acme' },
  { id: 'side', name: 'Side' },
];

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

const rows = [
  tx('inv', 'acme-chq', '2026-02-01', 113000, 'biz-sales', { description: 'INVOICE 12, "ACME"\nPAID' }),
  tx('formula', 'acme-chq', '2026-02-02', -11300, 'biz-office', { description: '=HYPERLINK("http://x")', receiptId: 'r-read' }),
  tx('costco', 'acme-chq', '2026-03-05', -20000, null, {
    description: 'COSTCO',
    receiptId: 'r-pending',
    splits: [
      { amountCents: -12000, categoryId: 'biz-supplies' },
      { amountCents: -8000, categoryId: 'groceries', businessId: null },
    ],
  }),
  tx('small', 'acme-chq', '2026-03-06', -7500, 'biz-office'),
  tx('lunch', 'side-visa', '2026-04-01', -9000, 'biz-meals'),
  tx('nocat', 'acme-chq', '2026-05-01', -4000, null),
  tx('dining', 'acme-chq', '2026-05-02', -3000, 'dining'),
  tx('mystery', 'acme-chq', '2026-05-03', -1000, 'biz-mystery'),
  tx('usd', 'acme-usd', '2026-05-04', -5000, 'biz-office'),
  tx('draw', 'acme-chq', '2026-06-01', -50000, 'transfer'),
  tx('old', 'acme-chq', '2025-12-31', 99900, 'biz-sales'),
  tx('mine', 'chq', '2026-02-01', -2500, 'dining'),
];
const receipts: ReceiptTaxes = new Map([['r-read', { taxCents: 1300, currency: 'CAD' }]]);

const input = (registration: HstRegistration | undefined, patch: Partial<YearEndInput> = {}): YearEndInput => ({
  year: '2026',
  today: '2026-10-25',
  name: 'Pavlo',
  businesses,
  parts: expandSplits(rows),
  categories,
  accountsById,
  registration,
  receipts,
  ...patch,
});

/** The CSV parsed back, and its sections (split on blank rows) by their first row's first cell: the title. */
function parse(csv: string) {
  const parsed = Papa.parse<string[]>(csv.replace(/\r\n$/, ''), { newline: '\r\n', delimiter: ',' });
  expect(parsed.errors).toEqual([]);
  const groups: string[][][] = [[]];
  for (const row of parsed.data) {
    if (row.length === 1 && row[0] === '') groups.push([]);
    else groups[groups.length - 1].push(row);
  }
  return { rows: parsed.data, sections: new Map(groups.map((g) => [g[0][0], g])) };
}

/** A section's rows (after its title and column names), by the start of its title. */
function section(csv: string, title: string): Record<string, string>[] {
  const { sections } = parse(csv);
  const [, found] = [...sections].find(([k]) => k.startsWith(title)) ?? [];
  if (!found) throw new Error(`No section ${title}`);
  const [, head, ...body] = found;
  return body.filter((r) => r.length === head.length).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

describe('csvMoney and toCsv', () => {
  it('formats cents as a plain decimal, a minus for money out', () => {
    expect([123456, -1200, 5, -5, 0, 100].map(csvMoney)).toEqual(['1234.56', '-12.00', '0.05', '-0.05', '0.00', '1.00']);
  });

  it('quotes fields with commas, quotes or line breaks, CRLF between rows', () => {
    expect(toCsv([['a,b', 'say "hi"', 'two\nlines', 'plain', 3, null]])).toBe('"a,b","say ""hi""","two\nlines",plain,3,\r\n');
  });

  it('keeps text that looks like a formula from running, but not money', () => {
    expect(toCsv([['=SUM(A1)', '+1', '-x', '@me', 'ok']])).toBe("'=SUM(A1),'+1,'-x,'@me,ok\r\n");
    expect(yearEndCsv(input(undefined))).toContain(',-113.00,');
  });

  it('names the file for the year', () => {
    expect(yearEndFileName('2026')).toBe('year-end-pack-2026.csv');
  });
});

describe('yearEndCsv', () => {
  it('is well-formed CSV that parses back to the text it was given', () => {
    const csv = yearEndCsv(input({ registered: true }));
    const tx = section(csv, 'Transactions');
    expect(tx.find((r) => r.Date === '2026-02-01')?.Description).toBe('INVOICE 12, "ACME"\nPAID');
    expect(tx.find((r) => r.Date === '2026-04-01')?.Account).toBe('Side, "Visa"');
    expect(tx.find((r) => r.Date === '2026-02-02')?.Description).toBe('\'=HYPERLINK("http://x")');
  });

  it('sums each business’s T2125 lines, with the HST out while registered', () => {
    const t2125 = section(yearEndCsv(input({ registered: true })), 'T2125 summary');
    const acme = t2125.filter((r) => r.Business === 'Acme');
    expect(acme.filter((r) => r.Line).map((r) => [r.Line, r.Categories, r.Amount, r.Deductible, r.Transactions])).toEqual([
      ['8000', 'Sales, fees & commissions', '1000.00', '1000.00', '1'],
      ['8810', 'Office expenses', '166.37', '166.37', '2'],
      ['8811', 'Supplies', '106.19', '106.19', '1'],
    ]);
    expect(acme.find((r) => r.Categories.startsWith('Net income'))?.Amount).toBe('727.44');
    expect(acme.find((r) => r.Categories.startsWith('Money you took out'))?.Amount).toBe('500.00');
    // Side: a $90 lunch less its $5.18 ITC (half of $10.35), half of the rest deducted.
    expect(t2125.filter((r) => r.Business === 'Side' && r.Line).map((r) => [r.Line, r.Amount, r.Deductible])).toEqual([['8523', '84.82', '42.41']]);
    expect(t2125.find((r) => r.Business === 'All businesses')?.Amount).toBe('685.03');
  });

  it('counts money moved between the owner and the business without a transfer, as the Business tab does', () => {
    // Costco's $80 of groceries on Acme's chequing, filed as personal: Acme's money spent on the owner, taken out. And a
    // $40 Acme cost on the owner's personal chequing: put in.
    const paid = [...rows, tx('pcost', 'chq', '2026-07-01', -4000, 'biz-office', { businessId: 'acme' })];
    const owners = new Map(businesses.map((b) => [b.id, { ownerUid: 'pavlo', viewerIsOwner: true }]));
    const acme = section(yearEndCsv(input(undefined, { parts: expandSplits(paid), owners })), 'T2125 summary').filter((r) => r.Business === 'Acme');
    const amount = (label: string) => acme.find((r) => r.Categories.startsWith(label))?.Amount;
    expect(amount('Money you took out')).toBe('580.00');
    expect(amount('  of which business money')).toBe('80.00');
    expect(amount('Money you put in')).toBe('40.00');
    expect(amount('  of which business costs')).toBe('40.00');
  });

  it('includes the HST in the amounts while not registered, and says there’s no return', () => {
    const csv = yearEndCsv(input(undefined));
    expect(section(csv, 'T2125 summary').find((r) => r.Business === 'Acme' && r.Line === '8000')?.Amount).toBe('1130.00');
    expect(csv).toContain('Not registered for GST/HST: no return worked out for 2026.');
  });

  it('gives the year’s return, then each quarter’s for a quarterly filer, all businesses and each one’s share', () => {
    const hst = section(yearEndCsv(input({ registered: true, period: 'quarterly' })), 'GST/HST return');
    expect(hst.map((r) => [r.Period, r.Business, r['Line 101'], r['Line 103'], r['Line 106'], r['Line 109']])).toEqual([
      // Office: $13.00 from its receipt and $8.63 estimated; supplies $13.81; the lunch's ITC $5.18.
      ['2026', 'All businesses', '1000.00', '130.00', '40.62', '89.38'],
      ['2026', 'Acme', '1000.00', '130.00', '35.44', '94.56'],
      ['2026', 'Side', '0.00', '0.00', '5.18', '-5.18'],
      ['Q1 2026', 'All businesses', '1000.00', '130.00', '35.44', '94.56'],
      ['Q1 2026', 'Acme', '1000.00', '130.00', '35.44', '94.56'],
      ['Q1 2026', 'Side', '0.00', '0.00', '0.00', '0.00'],
      ['Q2 2026', 'All businesses', '0.00', '0.00', '5.18', '-5.18'],
      ['Q2 2026', 'Acme', '0.00', '0.00', '0.00', '0.00'],
      ['Q2 2026', 'Side', '0.00', '0.00', '5.18', '-5.18'],
      ['Q3 2026', 'All businesses', '0.00', '0.00', '0.00', '0.00'],
      ['Q3 2026', 'Acme', '0.00', '0.00', '0.00', '0.00'],
      ['Q3 2026', 'Side', '0.00', '0.00', '0.00', '0.00'],
      ['Q4 2026', 'All businesses', '0.00', '0.00', '0.00', '0.00'],
      ['Q4 2026', 'Acme', '0.00', '0.00', '0.00', '0.00'],
      ['Q4 2026', 'Side', '0.00', '0.00', '0.00', '0.00'],
    ]);
    expect(hst[0]['Purchases: tax from receipt']).toBe('1');
    expect(hst[0]['Purchases: tax estimated']).toBe('3');
  });

  it('lists every business row in the year, a split’s parts each on their own, with their HST', () => {
    const tx = section(yearEndCsv(input({ registered: true })), 'Transactions');
    expect(tx.map((r) => [r.Business, r.Date, r.Amount, r.Category, r['T2125 line'], r['HST treatment'], r['HST amount'], r['ITC claimed'], r['HST source'], r['Split part'], r.Receipt])).toEqual([
      ['Acme', '2026-02-01', '1130.00', 'Sales, fees & commissions', '8000', 'taxable', '130.00', '', '', '', ''],
      ['Acme', '2026-02-02', '-113.00', 'Office expenses', '8810', 'taxable', '13.00', '13.00', 'receipt', '', 'read'],
      ['Acme', '2026-03-05', '-120.00', 'Supplies', '8811', 'taxable', '13.81', '13.81', 'estimate', '1 of 2', 'not read'],
      ['Acme', '2026-03-06', '-75.00', 'Office expenses', '8810', 'taxable', '8.63', '8.63', 'estimate', '', ''],
      ['Acme', '2026-05-01', '-40.00', '', '', '', '', '', '', '', ''],
      ['Acme', '2026-05-02', '-30.00', 'Dining & drinks', '', '', '', '', '', '', ''],
      ['Acme', '2026-05-03', '-10.00', 'Mystery', '', '', '', '', '', '', ''],
      ['Acme', '2026-05-04', '-50.00', 'Office expenses', '8810', '', '', '', '', '', ''],
      ['Acme', '2026-06-01', '-500.00', 'Transfers between accounts', '', '', '', '', '', '', ''],
      ['Side', '2026-04-01', '-90.00', 'Meals & entertainment', '8523', 'taxable', '10.35', '5.18', 'estimate', '', ''],
    ]);
  });

  it('lists business expenses over $75 with no receipt read, a split row by its business parts', () => {
    expect(MISSING_RECEIPT_OVER_CENTS).toBe(7500);
    const missing = section(yearEndCsv(input({ registered: true })), 'Missing receipts');
    // Not the $113 office purchase (its receipt was read), nor the $75.00 one (not over), nor the USD one.
    expect(missing.map((r) => [r.Business, r.Date, r.Amount, r.Category, r.Receipt])).toEqual([
      ['Acme', '2026-03-05', '-120.00', 'Supplies', 'Attached, not read'],
      ['Side', '2026-04-01', '-90.00', 'Meals & entertainment', 'None'],
    ]);
  });

  it('lists the rows the T2125 summary leaves out, and why', () => {
    const attention = section(yearEndCsv(input(undefined)), 'Needs attention');
    expect(attention.map((r) => [r.Date, r.Reason])).toEqual([
      ['2026-05-01', 'No category'],
      ['2026-05-02', 'On a personal category (Dining & drinks): re-file it on a business one'],
      ['2026-05-03', 'Business category with no T2125 line (Mystery)'],
      ['2026-05-04', 'In a USD account: no currency conversion yet'],
    ]);
  });

  it('says so when a list is empty', () => {
    const csv = yearEndCsv(input(undefined, { parts: [] }));
    expect(parse(csv).rows.filter((r) => r[0] === 'None')).toHaveLength(2);
    expect(csv).toContain('No business counts revenue from invoices: every one is on the cash basis.');
  });
});

describe('yearEndCsv, revenue from invoices', () => {
  const invoice = (id: string, issueDate: string, subtotalCents: number, taxCents: number, patch: Partial<Invoice> = {}): Invoice => ({
    id,
    businessId: 'acme',
    number: id,
    client: { id: 'c1', name: 'Client, Inc.' },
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
  const invoices = [
    invoice('INV-2', '2026-04-01', 20000, 2600, { status: 'void' }),
    invoice('INV-1', '2026-03-01', 100000, 13000),
    invoice('INV-3', '2026-05-01', 50000, 0, { currency: 'USD' }),
    invoice('INV-0', '2025-12-01', 70000, 9100),
    // Side's: it's on the cash basis.
    invoice('S-1', '2026-03-01', 10000, 1300, { businessId: 'side' }),
  ];
  // INV-1's payment, never categorized: neither revenue nor a row to file.
  const paid = tx('paid', 'acme-chq', '2026-03-05', 113000, null, { invoicePaymentIds: ['p1'] });
  const onInvoices: Business[] = [{ ...businesses[0], revenueBasis: 'invoices', revenueBasisFrom: '2026-01-01' }, businesses[1]];
  const csv = yearEndCsv(input({ registered: true }, { businesses: onInvoices, parts: expandSplits([...rows, paid]), invoices }));

  it('says which basis each business is on', () => {
    const basis = parse(csv).rows.filter((r) => r[0] === 'Basis').map((r) => r[1]);
    expect(basis).toEqual([expect.stringMatching(/^Acme: revenue from invoices, on the invoice date/), 'Side: cash basis, money counted on the day it moved']);
  });

  it('lists the year’s invoices of a business counting revenue from them, and whether each counts', () => {
    expect(section(csv, 'Invoices').map((r) => [r.Business, r.Number, r.Client, r.Date, r.Status, r.Currency, r.Subtotal, r.Tax, r.Total, r.Counted])).toEqual([
      ['Acme', 'INV-1', 'Client, Inc.', '2026-03-01', 'sent', 'CAD', '1000.00', '130.00', '1130.00', 'Revenue (subtotal; tax is GST/HST collected)'],
      ['Acme', 'INV-2', 'Client, Inc.', '2026-04-01', 'void', 'CAD', '200.00', '26.00', '226.00', 'Void: not counted'],
      ['Acme', 'INV-3', 'Client, Inc.', '2026-05-01', 'sent', 'USD', '500.00', '0.00', '500.00', 'In USD: not counted, no currency conversion yet'],
    ]);
  });

  it('counts the invoice on line 8000 and its tax on line 103, and not its payment again', () => {
    const acme = section(csv, 'T2125 summary').find((r) => r.Business === 'Acme' && r.Line === '8000');
    expect([acme?.Categories, acme?.Amount, acme?.Transactions]).toEqual(['Sales, fees & commissions; Invoices', '2000.00', '2']);
    const year = section(csv, 'GST/HST return').find((r) => r.Period === '2026' && r.Business === 'Acme');
    expect([year?.['Line 101'], year?.['Line 103']]).toEqual(['2000.00', '260.00']);
    expect(csv).toContain('Line 103: GST/HST collected, the tax on each invoice for a business counting revenue from them, else 13/113 of taxable deposits');
    expect(csv).toContain('1 invoice in USD is not counted: no currency conversion yet.');
  });

  it('marks the payment in the transaction list, and doesn’t ask for it to be filed', () => {
    const tx = section(csv, 'Transactions');
    expect(tx.find((r) => r.Description === 'paid')?.['Invoice payment']).toBe('Yes: not revenue, its invoices are');
    expect(tx.find((r) => r.Date === '2026-02-01')?.['Invoice payment']).toBe('');
    expect(section(csv, 'Needs attention').map((r) => r.Description)).not.toContain('paid');
  });

  it('counts a payment on an invoice from before the switch as it lands, and keeps earlier years on the cash basis', () => {
    const old = tx('old-paid', 'acme-chq', '2026-01-10', 79100, 'biz-sales', { invoiceIds: ['INV-0'] });
    const pack = yearEndCsv(input({ registered: true }, { businesses: onInvoices, parts: expandSplits([...rows, paid, old]), invoices }));
    expect(section(pack, 'Transactions').find((r) => r.Description === 'old-paid')?.['Invoice payment']).toBe('');
    const acme = section(pack, 'T2125 summary').find((r) => r.Business === 'Acme' && r.Line === '8000');
    expect([acme?.Amount, acme?.Transactions]).toEqual(['2700.00', '3']);
    const earlier = yearEndCsv(input(undefined, { year: '2025', businesses: onInvoices, invoices }));
    expect(parse(earlier).rows.find((r) => r[0] === 'Basis')?.[1]).toBe('Acme: cash basis, money counted on the day it moved (revenue from invoices from 2026)');
    expect(earlier).toContain('No business counts revenue from invoices: every one is on the cash basis.');
  });
});

describe('yearEndCsv: paper receipts from the receipt log', () => {
  const categories = [
    { id: 'gas', label: 'Gas', key: 'g' },
    { id: 'materials', label: 'Materials', key: 'm' },
  ];
  const entry = (id: string, year: number, categoryId: string, cents: number) => ({ id, year, categoryId, cents, createdAt: 0 });

  it('totals the year’s logged receipts by category, leaving other years out', () => {
    const csv = yearEndCsv(
      input(undefined, {
        receiptLog: {
          categories,
          entries: [entry('a', 2026, 'gas', 4000), entry('b', 2026, 'gas', 1050), entry('c', 2025, 'gas', 999), entry('d', 2026, 'materials', 12345)],
        },
      })
    );
    expect(section(csv, 'Paper receipts logged')).toEqual([
      { Category: 'Gas', Receipts: '2', Total: '50.50' },
      { Category: 'Materials', Receipts: '1', Total: '123.45' },
      { Category: 'Total', Receipts: '3', Total: '173.95' },
    ]);
  });

  it('counts receipts for the pack’s businesses and those not assigned, by business, and one for another business as not assigned', () => {
    const csv = yearEndCsv(
      input(undefined, {
        receiptLog: {
          categories,
          entries: [
            { ...entry('a', 2026, 'gas', 4000), businessId: 'acme' },
            entry('b', 2026, 'gas', 1050),
            { ...entry('c', 2026, 'materials', 500), businessId: 'side' },
            { ...entry('d', 2026, 'materials', 99900), businessId: 'someone-elses' },
          ],
        },
      })
    );
    const rows = section(csv, 'Paper receipts logged');
    // 'someone-elses' (shared with the user, deleted, or handed on) is in no other pack: here, as not assigned.
    expect(rows.find((r) => r.Category === 'Total')).toEqual({ Category: 'Total', Receipts: '4', Total: '1054.50' });
    const at = rows.findIndex((r) => r.Category === 'For');
    expect(rows.slice(at + 1, at + 4).map((r) => Object.values(r))).toEqual([
      ['Acme', '1', '40.00'],
      ['Side', '1', '5.00'],
      ['Not assigned', '2', '1009.50'],
    ]);
    expect(rows.some((r) => Object.values(r).includes('Removed business'))).toBe(false);
  });

  it('leaves the section out when nothing was logged that year', () => {
    const csv = yearEndCsv(input(undefined, { receiptLog: { categories, entries: [entry('c', 2025, 'gas', 999)] } }));
    expect(() => section(csv, 'Paper receipts logged')).toThrow(/No section/);
  });
});

describe('yearEndCsv: a deposit not yet matched to its invoice', () => {
  // The audit's case: from 2026 on invoices, regular method; invoice i1 for $1,130 ($130 tax) on Oct 1, and an
  // e-Transfer of $1,130 on Oct 5, on Sales, not confirmed against it.
  const i1: Invoice = {
    id: 'i1',
    businessId: 'acme',
    number: '1',
    client: { id: 'c1', name: 'Client' },
    issueDate: '2026-10-01',
    dueDate: null,
    currency: 'CAD',
    subtotalCents: 100000,
    taxCents: 13000,
    totalCents: 113000,
    status: 'sent',
    url: null,
    updatedAt: 0,
    receivedAt: 0,
  };
  const acme: Business[] = [{ id: 'acme', name: 'Acme', revenueBasis: 'invoices', revenueBasisFrom: '2026-01-01' }];
  const deposit = tx('d1', 'acme-chq', '2026-10-05', 113000, 'biz-sales', { description: 'INTERAC E-TRANSFER FROM CLIENT' });
  const csv = yearEndCsv(input({ registered: true }, { businesses: acme, parts: [deposit], invoices: [i1] }));

  it('counts the sale once, from the invoice: revenue $1,000 and line 103 $130', () => {
    const t2125 = section(csv, 'T2125 summary');
    expect(t2125.find((r) => r.Business === 'Acme' && r.Kind === 'Total' && r.Categories === 'Revenue')?.Amount).toBe('1000.00');
    expect(t2125.find((r) => r.Line === '8000')?.Amount).toBe('1000.00');
    const year = section(csv, 'GST/HST return').find((r) => r.Period === '2026');
    expect([year?.['Line 101'], year?.['Line 103'], year?.['Line 109']]).toEqual(['1000.00', '130.00', '130.00']);
  });

  it('says so in the header, the T2125, the GST/HST notes, Needs attention and the transaction list', () => {
    const header = parse(csv).rows.find((r) => r[0] === 'Deposits not matched to an invoice');
    expect(header?.[1]).toMatch(/^1 deposit, \$1130\.00 in all: it may pay an invoice, so it is not counted as revenue or GST\/HST collected .*Invoices screen/);
    expect(section(csv, 'T2125 summary').find((r) => r.Kind === 'Not counted' && r.Categories.startsWith('Deposits not matched'))?.Amount).toBe('1130.00');
    expect(csv).toContain('Deposits not matched to an invoice: 1 deposit, $1130.00 in all');
    expect(section(csv, 'Needs attention').map((r) => [r.Description, r.Reason])).toEqual([
      ['INTERAC E-TRANSFER FROM CLIENT', 'Deposit not matched to an invoice: may pay one, so not counted; confirm it on the Invoices screen'],
    ]);
    expect(section(csv, 'Transactions')[0]['Invoice payment']).toBe('Maybe: not matched yet, so not counted (see Needs attention)');
  });

  it('says nothing of it once confirmed', () => {
    const confirmed = yearEndCsv(input({ registered: true }, { businesses: acme, parts: [{ ...deposit, invoiceIds: ['i1'] }], invoices: [i1] }));
    expect(confirmed).not.toContain('Deposits not matched');
    expect(section(confirmed, 'GST/HST return').find((r) => r.Period === '2026')?.['Line 103']).toBe('130.00');
  });
});

describe('yearEndCsv: ITCs by where they come from', () => {
  const purchases = [
    tx('paper', 'acme-chq', '2026-02-01', -11300, 'biz-office', { receiptId: 'r-read' }),
    tx('chairs', 'acme-chq', '2026-02-02', -22600, 'biz-office'),
    tx('adobe', 'acme-chq', '2026-02-03', -5650, 'biz-licences', { description: 'ADOBE *CREATIVE CLOUD' }),
  ];
  const year = (registration: HstRegistration) => {
    const csv = yearEndCsv(input(registration, { parts: purchases }));
    return { csv, row: section(csv, 'GST/HST return').find((r) => r.Period === '2026' && r.Business === 'All businesses')! };
  };

  it('splits line 106 into receipts and estimates, and gives software billed from abroad none', () => {
    const { csv, row } = year({ registered: true });
    expect([row['Line 106'], row['Line 106: from receipts'], row['Line 106: estimated']]).toEqual(['39.00', '13.00', '26.00']);
    expect([row['Purchases: tax from receipt'], row['Purchases: tax estimated']]).toEqual(['1', '1']);
    expect(csv).toContain('1 purchase of software billed from abroad (Adobe, Microsoft, OpenAI and the like) with no receipt read has no ITC');
    const adobe = section(csv, 'Transactions').find((r) => r.Description === 'ADOBE *CREATIVE CLOUD');
    expect([adobe?.['HST amount'], adobe?.['ITC claimed'], adobe?.['HST source']]).toEqual(['0.00', '0.00', 'none: software billed from abroad']);
  });

  it('claims only from receipts read when asked, and says what isn’t claimed', () => {
    const { csv, row } = year({ registered: true, itcSource: 'receipts' });
    expect([row['Line 106'], row['Line 106: from receipts'], row['Line 106: estimated']]).toEqual(['13.00', '13.00', '0.00']);
    expect(csv).toContain('ITCs are claimed only from receipts read: $26.00 estimated on 1 purchase with no receipt is not claimed.');
    // Not claimed, so the chairs count with their HST, as a cost.
    expect(section(csv, 'T2125 summary').find((r) => r.Line === '8810')?.Amount).toBe('326.00');
  });
});

describe('yearEndCsv: capital or expense?', () => {
  const laptop = tx('laptop', 'acme-chq', '2026-03-01', -200000, 'biz-office', { description: 'BEST BUY' });
  const pens = tx('pens', 'acme-chq', '2026-03-02', -49999, 'biz-supplies');
  const ad = tx('ad', 'acme-chq', '2026-03-03', -90000, 'biz-advertising');

  it('asks about office and supplies purchases from $500, and not once dismissed', () => {
    const attention = (dismissed?: string[]) =>
      section(yearEndCsv(input(undefined, { parts: [laptop, pens, ad], dismissedCapitalChecks: dismissed })), 'Needs attention').map((r) => [r.Description, r.Reason]);
    expect(attention()).toEqual([['BEST BUY', expect.stringMatching(/^Capital or expense\? Counted as an expense on Office expenses/)]]);
    expect(attention(['laptop'])).toEqual([]);
  });
});
