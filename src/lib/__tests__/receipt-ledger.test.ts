import { ANY, filterLedger, filterTitle, ledgerCsv, ledgerHtml, ledgerRows, ledgerTotals, subtotalOf, type LedgerLabels } from '../receipt-ledger';
import type { ReceiptLogEntry } from '../receipt-log';
import type { Pairing, ScannedReceipt } from '../receipt-scan';

const receipt = (over: Partial<ScannedReceipt> = {}): ScannedReceipt => ({
  date: '2026-03-14',
  vendorName: 'Lakeshore Building Supply',
  vendorAddress: '120 Front St, Kingston ON',
  description: 'Lumber',
  subtotalCents: 10000,
  taxCents: 1300,
  otherTaxCents: null,
  tipCents: null,
  totalCents: 11300,
  gstNumber: '123456789 RT0001',
  recipientName: null,
  paymentMethod: 'card',
  cardType: 'Visa',
  cardLast4: '4242',
  currency: 'CAD',
  ...over,
});

const SCAN = 'a'.repeat(64);
const entries: ReceiptLogEntry[] = [
  { id: 'lumber', year: 2026, month: 3, categoryId: 'materials', cents: 11300, scanId: SCAN, receipt: receipt(), createdAt: 1, businessId: 'reno' },
  { id: 'gas', year: 2026, month: 3, categoryId: 'gas', cents: 4520, createdAt: 2, note: 'van' },
  { id: 'lunch', year: 2026, month: 4, categoryId: 'food', cents: 2100, createdAt: 3 },
  { id: 'usd', year: 2026, month: 4, categoryId: 'materials', cents: 5000, scanId: 'b'.repeat(64), receipt: receipt({ currency: 'USD', totalCents: 5000, taxCents: 0, subtotalCents: 5000 }), createdAt: 4 },
];
const pairing: Pairing = { pairs: new Map([['c'.repeat(64), { entryId: 'gas', score: 130, flags: [] }]]), unsure: new Map(), unmatched: [], missing: ['lunch'] };
const labels: LedgerLabels = { category: (id) => id[0].toUpperCase() + id.slice(1), business: () => 'Renovations', fileName: () => 'IMG_0001.jpg' };

describe('ledgerRows', () => {
  it('marks each logged receipt confirmed, waiting for review, or with no receipt', () => {
    expect(ledgerRows(entries, pairing).map((r) => [r.entry.id, r.status])).toEqual([
      ['lumber', 'confirmed'],
      ['gas', 'needs_review'],
      ['lunch', 'no_receipt'],
      ['usd', 'confirmed'],
    ]);
  });
});

describe('filterLedger', () => {
  const rows = ledgerRows(entries, pairing);
  it('filters by month, category, business and status', () => {
    expect(filterLedger(rows, { ...ANY, year: 2026, month: 3 }).map((r) => r.entry.id)).toEqual(['lumber', 'gas']);
    expect(filterLedger(rows, { ...ANY, categoryId: 'materials' }).map((r) => r.entry.id)).toEqual(['lumber', 'usd']);
    expect(filterLedger(rows, { ...ANY, businessId: 'reno' }).map((r) => r.entry.id)).toEqual(['lumber']);
    expect(filterLedger(rows, { ...ANY, businessId: '' }).map((r) => r.entry.id)).toEqual(['gas', 'lunch', 'usd']);
    expect(filterLedger(rows, { ...ANY, status: 'no_receipt' }).map((r) => r.entry.id)).toEqual(['lunch']);
  });

  it('says what it shows', () => {
    expect(filterTitle({ ...ANY, year: 2026, month: 3, categoryId: 'gas', status: 'confirmed' }, labels)).toBe('March 2026 · Gas · Confirmed');
    expect(filterTitle(ANY, labels)).toBe('All receipts');
  });
});

describe('ledgerTotals', () => {
  it('totals subtotal, GST/HST and total of the receipts on file, apart from those without one and other currencies', () => {
    const t = ledgerTotals(ledgerRows(entries, pairing));
    expect(t.receipts).toMatchObject({ count: 1, subtotalCents: 10000, taxCents: 1300, totalCents: 11300 });
    expect(t.withoutReceipt).toEqual({ count: 2, totalCents: 6620 });
    expect(t.otherCurrency).toBe(1);
    expect(t.totalCents).toBe(11300 + 6620);
  });

  it('works a subtotal out when none was printed', () => {
    expect(subtotalOf(receipt({ subtotalCents: null, totalCents: 6500, taxCents: 250, otherTaxCents: 350, tipCents: 900 }))).toBe(5000);
  });
});

describe('ledgerCsv', () => {
  const csv = ledgerCsv(ledgerRows(entries, pairing), labels);
  const lines = csv.trim().split('\r\n');

  it('has a row per receipt with what CRA asks for', () => {
    expect(lines[0]).toContain('Vendor GST/HST number');
    expect(lines[1]).toBe(
      '2026-03-14,2026-03,Materials,Renovations,Lakeshore Building Supply,"120 Front St, Kingston ON",123456789 RT0001,Lumber,100.00,13.00,,,113.00,CAD,Credit card Visa …4242,,Confirmed,,IMG_0001.jpg,lumber'
    );
    expect(lines[2]).toContain('45.20,CAD,,,Needs review,van,,gas');
  });

  it('ends with the totals', () => {
    expect(csv).toContain('Totals (CAD),,,,,,,1 receipts on file,100.00,13.00,0.00,0.00,113.00');
    expect(csv).toContain('No receipt on file,,,,,,,2 logged,,,,,66.20');
  });

  it('keeps a spreadsheet from reading text as a formula', () => {
    const risky = ledgerCsv(ledgerRows([{ ...entries[1], note: '=HYPERLINK("x")' }], pairing), labels);
    expect(risky).toContain(`"'=HYPERLINK(""x"")"`);
  });
});

describe('ledgerHtml', () => {
  it('prints the table and each receipt’s image, escaping what was read', () => {
    const rows = ledgerRows([{ ...entries[0], receipt: receipt({ vendorName: '<b>Lakeshore</b>' }) }], pairing);
    const page = ledgerHtml(rows, 'March 2026', labels, new Map([[SCAN, { url: 'https://firebasestorage.googleapis.com/x?a=1&b=2', pdf: false }]]), '2026-11-21');
    expect(page).toContain('&lt;b&gt;Lakeshore&lt;/b&gt;');
    expect(page).not.toContain('<b>Lakeshore');
    expect(page).toContain('src="https://firebasestorage.googleapis.com/x?a=1&amp;b=2"');
    expect(page).toContain('$113.00');
  });
});
