import { ANY, filterLedger, filterTitle, ledgerCsv, ledgerHtml, ledgerRows, ledgerTotals, subtotalOf, type LedgerLabels } from '../receipt-ledger';
import type { ReceiptLogEntry } from '../receipt-log';
import type { Pairing, ScannedReceipt } from '../receipt-scan';

const receipt = (over: Partial<ScannedReceipt> = {}): ScannedReceipt => ({
  kind: 'purchase',
  date: '2026-03-14',
  vendorName: 'Lakeshore Building Supply',
  vendorAddress: '120 Front St, Kingston ON',
  description: 'Lumber',
  subtotalCents: 10000,
  taxCents: 1300,
  otherTaxCents: null,
  tipCents: null,
  totalCents: 11300,
  redeemedCents: null,
  gstNumber: '123456789 RT0001',
  recipientName: null,
  paymentMethod: 'card',
  cardType: 'Visa',
  cardLast4: '4242',
  currency: 'CAD',
  documentNumber: null,
  originalReference: null,
  originalDate: null,
  ...over,
});

const SCAN = 'a'.repeat(64);
const entries: ReceiptLogEntry[] = [
  { id: 'lumber', year: 2026, month: 3, categoryId: 'materials', cents: 11300, scanId: SCAN, receipt: receipt(), createdAt: 1, businessId: 'reno' },
  { id: 'gas', year: 2026, month: 3, categoryId: 'gas', cents: 4520, createdAt: 2, note: 'van' },
  { id: 'lunch', year: 2026, month: 4, categoryId: 'food', cents: 2100, createdAt: 3 },
  { id: 'usd', year: 2026, month: 4, categoryId: 'materials', cents: 5000, scanId: 'b'.repeat(64), receipt: receipt({ currency: 'USD', totalCents: 5000, taxCents: 0, subtotalCents: 5000 }), createdAt: 4 },
];
const pairing: Pairing = { pairs: new Map([['c'.repeat(64), { entryId: 'gas', score: 130, flags: [] }]]), unsure: new Map(), unmatched: [], missing: ['lunch'], confirmed: new Set(), units: new Map(), leadOf: new Map(), suggestions: new Map(), photos: new Map() };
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

  it('keeps a receipt confirmed, details and all, once its scan is deleted', () => {
    // deleteScan takes the scan off the entry and leaves what was confirmed from it.
    const kept = { ...entries[0], scanId: null };
    const [row] = ledgerRows([kept], pairing);
    expect(row).toMatchObject({ status: 'confirmed', scanId: null, receipt: { gstNumber: '123456789 RT0001', taxCents: 1300 } });
    expect(ledgerTotals([row]).receipts.taxCents).toBe(1300);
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
    // The US$50.00 receipt was logged at the C$68.50 it cost: everything logged counts that, as the log does.
    const t = ledgerTotals(ledgerRows(entries.map((e) => (e.id === 'usd' ? { ...e, cents: 6850 } : e)), pairing));
    expect(t.receipts).toMatchObject({ count: 1, subtotalCents: 10000, taxCents: 1300, totalCents: 11300 });
    expect(t.withoutReceipt).toEqual({ count: 2, totalCents: 6620 });
    expect(t.otherCurrency).toEqual({ count: 1, totalCents: 6850 });
    expect(t.count).toBe(4);
    expect(t.totalCents).toBe(11300 + 6620 + 6850);
  });

  it('works a subtotal out when none was printed', () => {
    expect(subtotalOf(receipt({ subtotalCents: null, totalCents: 6500, taxCents: 250, otherTaxCents: 350, tipCents: 900 }))).toBe(5000);
    // Store money is part of what the till added up: $81.94 + $10.65 = $92.59, $89.97 paid after $2.62 of it.
    expect(subtotalOf(receipt({ subtotalCents: null, totalCents: 8997, redeemedCents: 262, taxCents: 1065, otherTaxCents: null, tipCents: null }))).toBe(8194);
  });
});

describe('ledgerCsv', () => {
  const csv = ledgerCsv(ledgerRows(entries, pairing), labels);
  const lines = csv.trim().split('\r\n');

  it('has a row per receipt with what CRA asks for', () => {
    expect(lines[0]).toContain('Vendor GST/HST number');
    expect(lines[1]).toBe(
      '2026-03-14,Purchase,2026-03,Materials,Renovations,Lakeshore Building Supply,"120 Front St, Kingston ON",123456789 RT0001,Lumber,,,100.00,13.00,,,,113.00,CAD,Credit card Visa …4242,,Confirmed,,IMG_0001.jpg,lumber'
    );
    expect(lines[2]).toContain('45.20,CAD,,,Needs review,van,,gas');
  });

  it('ends with the totals', () => {
    expect(csv).toContain('Totals (CAD),,,,,,,,1 receipt on file,,,100.00,13.00,0.00,0.00,0.00,113.00');
    expect(csv).toContain('No receipt on file,,,,,,,,2 logged,,,,,,,,66.20');
    expect(csv).toContain('In another currency (CAD as logged),,,,,,,,1 receipt on file,,,,,,,,50.00');
  });

  it('keeps a spreadsheet from reading text as a formula', () => {
    const risky = ledgerCsv(ledgerRows([{ ...entries[1], note: '=HYPERLINK("x")' }], pairing), labels);
    expect(risky).toContain(`"'=HYPERLINK(""x"")"`);
  });
});

describe('refunds', () => {
  // A sale, and a partial refund of it linked to it (the test receipts' Rona pair).
  const sale: ReceiptLogEntry = {
    id: 'sale',
    year: 2026,
    month: 10,
    categoryId: 'materials',
    cents: 7589,
    scanId: 'c'.repeat(64),
    receipt: receipt({ date: '2026-10-26', vendorName: 'RONA+ N.W. London', subtotalCents: 6716, taxCents: 873, totalCents: 7589, documentNumber: '0028 82641 25' }),
    createdAt: 1,
  };
  const refund: ReceiptLogEntry = {
    id: 'refund',
    year: 2026,
    month: 11,
    categoryId: 'materials',
    cents: -1498,
    refundOf: 'sale',
    scanId: 'd'.repeat(64),
    receipt: receipt({ kind: 'refund', date: '2026-11-03', vendorName: 'RONA Inc.', subtotalCents: -1326, taxCents: -172, totalCents: -1498, originalReference: 'Orig Str 82641 Trx 28', originalDate: '2026-10-26' }),
    createdAt: 2,
  };
  const none: Pairing = { pairs: new Map(), unsure: new Map(), unmatched: [], missing: [], confirmed: new Set(), units: new Map(), leadOf: new Map(), suggestions: new Map(), photos: new Map() };
  const rows = ledgerRows([sale, refund], none);

  it('links a refund to its sale and nets the totals', () => {
    expect(rows[1].original?.id).toBe('sale');
    const t = ledgerTotals(rows);
    expect(t.receipts).toMatchObject({ count: 2, subtotalCents: 6716 - 1326, taxCents: 873 - 172, totalCents: 7589 - 1498 });
    expect(t.refunds).toEqual({ count: 1, totalCents: -1498 });
  });

  it('says which rows are refunds, and of what, in the CSV', () => {
    const lines = ledgerCsv(rows, labels).trim().split('\r\n');
    expect(lines[2]).toContain('2026-11-03,Refund,2026-11,Materials');
    expect(lines[2]).toContain(',2026-10-26 · RONA+ N.W. London · $75.89 · no. 0028 82641 25,-13.26,-1.72,,,,-14.98,');
    expect(lines[1]).toContain(',Purchase,');
    expect(lines.at(-1)).toBe('Refunds (in the totals above),,,,,,,,1 refund,,,,,,,,-14.98');
  });

  it('names what a refund prints about its sale when the sale isn’t in the log', () => {
    const alone = ledgerRows([{ ...refund, refundOf: null }], none);
    expect(ledgerCsv(alone, labels)).toContain(',Orig Str 82641 Trx 28,');
  });

  it('prints a refund as one, with its sale, and a sideways receipt turned', () => {
    const page = ledgerHtml(rows, 'November 2026', labels, new Map([['d'.repeat(64), { url: 'https://x/y', pdf: false, rotation: 90 }]]), '2026-11-21');
    expect(page).toContain('<strong>Refund</strong> RONA Inc.');
    expect(page).toContain('Refund of 2026-10-26 · RONA+ N.W. London');
    expect(page).toContain('−$14.98');
    expect(page).toContain('class="r90"');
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

  it('shows store money used, on the receipt’s row and in the totals', () => {
    // Canadian Tire: TOTAL 92.59, CTM REDEEMED 2.62, the card charged 89.97.
    const rows = ledgerRows([{ ...entries[0], cents: 8997, receipt: receipt({ subtotalCents: 8194, taxCents: 1065, totalCents: 8997, redeemedCents: 262 }) }], pairing);
    const page = ledgerHtml(rows, 'March 2026', labels, new Map(), '2026-11-28');
    expect(page).toContain('and $2.62 in store money');
    expect(page).toContain('Paid in store money or gift cards on those receipts, not in their total</td><td class="num">$2.62');
    expect(page).toContain('$81.94');
  });

  it('adds no store money row when none was used', () => {
    const page = ledgerHtml(ledgerRows([entries[0]], pairing), 'March 2026', labels, new Map(), '2026-11-28');
    expect(page).not.toContain('store money');
  });
});
