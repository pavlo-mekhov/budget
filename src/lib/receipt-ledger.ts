import type { ReceiptLogEntry } from './receipt-log';
import { monthName, PAYMENT_LABELS, scansOf, type Pairing, type ReceiptScan, type ScannedReceipt } from './receipt-scan';

/**
 * The receipt ledger: the receipt log with what was confirmed from each receipt's scan, filtered, totalled and
 * exported for an accountant (CSV, and a printable page the browser saves as a PDF). The GST/HST here is what the
 * receipts on file show. It isn't added to the GST/HST return: a receipt paid by a card whose statement is imported
 * is already a bank row there, so adding these would count it twice. A refund is a row of its own with negative
 * amounts, linked to the sale it refunds, so the totals are net of it.
 */

/** confirmed: a scan was confirmed onto it; needs_review: a scan is paired with it, waiting; no_receipt: neither. */
export type LedgerStatus = 'confirmed' | 'needs_review' | 'no_receipt';
export const STATUS_LABELS: Record<LedgerStatus, string> = { confirmed: 'Confirmed', needs_review: 'Needs review', no_receipt: 'No receipt' };

export interface LedgerRow {
  entry: ReceiptLogEntry;
  status: LedgerStatus;
  /** What was confirmed from its scan. */
  receipt: ScannedReceipt | null;
  /** Its confirmed scan, or the one paired with it waiting for review (a receipt of several files: its lead). */
  scanId: string | null;
  /** Every scan of its receipt: its own, then its other pages, invoices and card slip. */
  scanIds: string[];
  /** A refund's sale, when it's linked to one still in the log. */
  original: ReceiptLogEntry | null;
}

export function ledgerRows(entries: ReceiptLogEntry[], pairing: Pairing): LedgerRow[] {
  const proposed = new Map<string, string>();
  for (const [scanId, o] of pairing.pairs) proposed.set(o.entryId, scanId);
  for (const [scanId, options] of pairing.unsure) for (const o of options) if (!proposed.has(o.entryId)) proposed.set(o.entryId, scanId);
  const byId = new Map(entries.map((e) => [e.id, e]));
  return entries.map((entry) => {
    const original = entry.refundOf ? (byId.get(entry.refundOf) ?? null) : null;
    // What was confirmed stays when its scan is deleted (deleteScan): still confirmed, with no image to show.
    if (entry.receipt) {
      const scanIds = scansOf(entry);
      return { entry, status: 'confirmed', receipt: entry.receipt, scanId: entry.scanId ?? scanIds[0] ?? null, scanIds, original };
    }
    const scanId = proposed.get(entry.id) ?? null;
    const scanIds = scanId ? (pairing.units.get(scanId)?.scanIds ?? [scanId]) : [];
    return { entry, status: scanId ? 'needs_review' : 'no_receipt', receipt: null, scanId, scanIds, original };
  });
}

const isRefund = (row: Pick<LedgerRow, 'entry'>) => row.entry.cents < 0;

/**
 * A sale as a refund names it: "2026-10-26 · Rona · $75.89 · no. 0028 82641 25". `receipt`: what its receipt says,
 * when that's not confirmed onto it yet (read from its paired scan).
 */
export function saleLabel(sale: ReceiptLogEntry, labels: Pick<LedgerLabels, 'category'>, receipt: ScannedReceipt | null = sale.receipt ?? null): string {
  const r = receipt;
  return [r?.date ?? periodOf(sale), r?.vendorName ?? labels.category(sale.categoryId), money(r?.totalCents ?? sale.cents), r?.documentNumber ? `no. ${r.documentNumber}` : null].filter(Boolean).join(' · ');
}

export interface LedgerFilter {
  year: number | null;
  /** 1–12; an entry logged by year only matches no month. */
  month: number | null;
  categoryId: string | null;
  /** A business's ID, '' for not assigned, null for any. */
  businessId: string | null;
  status: LedgerStatus | null;
}

export const ANY: LedgerFilter = { year: null, month: null, categoryId: null, businessId: null, status: null };

export function filterLedger(rows: LedgerRow[], f: LedgerFilter): LedgerRow[] {
  return rows.filter(
    ({ entry, status }) =>
      (f.year == null || entry.year === f.year) &&
      (f.month == null || entry.month === f.month) &&
      (f.categoryId == null || entry.categoryId === f.categoryId) &&
      (f.businessId == null || (entry.businessId || '') === f.businessId) &&
      (f.status == null || status === f.status)
  );
}

/** Oldest first: by year, month (year-only entries first), the receipt's date (undated last), then as logged. */
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function sortLedger(rows: LedgerRow[]): LedgerRow[] {
  return [...rows].sort(
    (a, b) =>
      a.entry.year - b.entry.year ||
      (a.entry.month ?? 0) - (b.entry.month ?? 0) ||
      cmp(a.receipt?.date ?? '~', b.receipt?.date ?? '~') ||
      a.entry.createdAt - b.entry.createdAt
  );
}

/** What a receipt's subtotal is: as printed, or else its total and any store money, less tax and tip. */
export function subtotalOf(r: ScannedReceipt): number | null {
  if (r.subtotalCents != null) return r.subtotalCents;
  if (r.totalCents == null) return null;
  return r.totalCents + (r.redeemedCents ?? 0) - (r.taxCents ?? 0) - (r.otherTaxCents ?? 0) - (r.tipCents ?? 0);
}

export interface LedgerTotals {
  count: number;
  /** Every row's logged total (CAD). */
  totalCents: number;
  /** Confirmed receipts in CAD: what their scans show. */
  /** redeemedCents: store money and gift cards used, which totalCents (what was paid) is after. */
  receipts: { count: number; subtotalCents: number; taxCents: number; otherTaxCents: number; tipCents: number; redeemedCents: number; totalCents: number };
  /** Rows with no confirmed receipt: their logged totals, tax unknown. */
  withoutReceipt: { count: number; totalCents: number };
  /**
   * Confirmed receipts in another currency: in the logged total at what was logged for them in CAD, left out of the
   * receipts' totals, which add up what the receipts show.
   */
  otherCurrency: { count: number; totalCents: number };
  /** Refunds among the rows (in the totals above, as negative amounts). */
  refunds: { count: number; totalCents: number };
}

export function ledgerTotals(rows: LedgerRow[]): LedgerTotals {
  const t: LedgerTotals = {
    count: 0,
    totalCents: 0,
    receipts: { count: 0, subtotalCents: 0, taxCents: 0, otherTaxCents: 0, tipCents: 0, redeemedCents: 0, totalCents: 0 },
    withoutReceipt: { count: 0, totalCents: 0 },
    otherCurrency: { count: 0, totalCents: 0 },
    refunds: { count: 0, totalCents: 0 },
  };
  for (const { entry, receipt } of rows) {
    t.count++;
    t.totalCents += entry.cents;
    if (entry.cents < 0) {
      t.refunds.count++;
      t.refunds.totalCents += entry.cents;
    }
    if (!receipt) {
      t.withoutReceipt.count++;
      t.withoutReceipt.totalCents += entry.cents;
      continue;
    }
    if (receipt.currency && receipt.currency !== 'CAD') {
      t.otherCurrency.count++;
      t.otherCurrency.totalCents += entry.cents;
      continue;
    }
    t.receipts.count++;
    t.receipts.subtotalCents += subtotalOf(receipt) ?? 0;
    t.receipts.taxCents += receipt.taxCents ?? 0;
    t.receipts.otherTaxCents += receipt.otherTaxCents ?? 0;
    t.receipts.tipCents += receipt.tipCents ?? 0;
    t.receipts.redeemedCents += receipt.redeemedCents ?? 0;
    t.receipts.totalCents += receipt.totalCents ?? entry.cents;
  }
  return t;
}

export interface LedgerLabels {
  category: (id: string) => string;
  business: (id: string) => string;
  /** A scan's file name, for the CSV's receipt column. */
  fileName: (scanId: string) => string | null;
}

const csvCell = (v: string | number | null) => {
  const s = v == null ? '' : String(v);
  // Quote what CSV needs quoted, and stop a spreadsheet reading text as a formula. A plain negative number (a
  // refund's amount) stays a number.
  const safe = typeof v === 'string' && /^[=+\-@\t\r]/.test(s) && !/^-\d+(\.\d+)?$/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const receiptCount = (n: number) => `${n} receipt${n === 1 ? '' : 's'}`;
const amount = (c: number | null | undefined) => (c == null ? '' : (c / 100).toFixed(2));
export const periodOf = (e: Pick<ReceiptLogEntry, 'year' | 'month'>) => (e.month ? `${e.year}-${String(e.month).padStart(2, '0')}` : String(e.year));

export const LEDGER_COLUMNS = [
  'Date',
  'Type',
  'Month',
  'Category',
  'Business',
  'Vendor',
  'Vendor address',
  'Vendor GST/HST number',
  'Description',
  'Receipt number',
  'Refund of',
  'Subtotal',
  'GST/HST',
  'Other tax',
  'Tip',
  'Store money, gift card',
  'Total',
  'Currency',
  'Payment',
  'Buyer name',
  'Status',
  'Note',
  'Receipt file',
  'Entry ID',
];

/**
 * The ledger as CSV: one row per receipt with what CRA asks to see for an input tax credit (vendor, date, total; the
 * vendor's GST/HST number from $100; the buyer's name, terms and a description from $500), then the totals.
 */
export function ledgerCsv(rows: LedgerRow[], labels: LedgerLabels): string {
  const lines: (string | number | null)[][] = [LEDGER_COLUMNS];
  for (const row of sortLedger(rows)) {
    const { entry, receipt: r, status, scanIds, original } = row;
    const payment = r?.paymentMethod ? [PAYMENT_LABELS[r.paymentMethod], r.cardType, r.cardLast4 ? `…${r.cardLast4}` : null].filter(Boolean).join(' ') : '';
    lines.push([
      r?.date ?? '',
      isRefund(row) ? 'Refund' : 'Purchase',
      periodOf(entry),
      labels.category(entry.categoryId),
      entry.businessId ? labels.business(entry.businessId) : '',
      r?.vendorName ?? '',
      r?.vendorAddress ?? '',
      r?.gstNumber ?? '',
      r?.description ?? '',
      r?.documentNumber ?? '',
      original ? saleLabel(original, labels) : (r?.originalReference ?? ''),
      amount(r ? subtotalOf(r) : null),
      amount(r?.taxCents),
      amount(r?.otherTaxCents),
      amount(r?.tipCents),
      amount(r?.redeemedCents),
      amount(r?.totalCents ?? entry.cents),
      r?.currency ?? 'CAD',
      payment,
      r?.recipientName ?? '',
      STATUS_LABELS[status],
      entry.note ?? '',
      // Every file of a receipt of several (an invoice's pages, the card slip).
      status === 'confirmed' ? scanIds.flatMap((id) => labels.fileName(id) ?? []).join('; ') : '',
      entry.id,
    ]);
  }
  const t = ledgerTotals(rows);
  lines.push([]);
  // The label, then blanks to the Description column, where the counts go.
  const pad = ['', '', '', '', '', '', ''];
  lines.push(['Totals (CAD)', ...pad, `${receiptCount(t.receipts.count)} on file`, '', '', amount(t.receipts.subtotalCents), amount(t.receipts.taxCents), amount(t.receipts.otherTaxCents), amount(t.receipts.tipCents), amount(t.receipts.redeemedCents), amount(t.receipts.totalCents)]);
  if (t.withoutReceipt.count) lines.push(['No receipt on file', ...pad, `${t.withoutReceipt.count} logged`, '', '', '', '', '', '', '', amount(t.withoutReceipt.totalCents)]);
  // Their rows show the receipts' own amounts; this is what was logged for them in CAD.
  if (t.otherCurrency.count) lines.push(['In another currency (CAD as logged)', ...pad, `${receiptCount(t.otherCurrency.count)} on file`, '', '', '', '', '', '', '', amount(t.otherCurrency.totalCents)]);
  if (t.refunds.count) lines.push([`Refunds (in the totals above)`, ...pad, `${t.refunds.count} refund${t.refunds.count === 1 ? '' : 's'}`, '', '', '', '', '', '', '', amount(t.refunds.totalCents)]);
  return lines.map((l) => l.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

const html = (s: string | number | null | undefined) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
const money = (c: number | null | undefined) =>
  c == null ? '' : `${c < 0 ? '−' : ''}$${(Math.abs(c) / 100).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** What the filter shows, in words: "March 2026 · Gas · Confirmed". */
export function filterTitle(f: LedgerFilter, labels: Pick<LedgerLabels, 'category' | 'business'>): string {
  const parts = [f.month && f.year ? `${monthName(f.month)} ${f.year}` : f.year ? String(f.year) : f.month ? monthName(f.month) : 'All receipts'];
  if (f.categoryId) parts.push(labels.category(f.categoryId));
  if (f.businessId != null) parts.push(f.businessId ? labels.business(f.businessId) : 'Not assigned');
  if (f.status) parts.push(STATUS_LABELS[f.status]);
  return parts.join(' · ');
}

/**
 * The ledger as a page to print or save as a PDF: the table and its totals, then each confirmed receipt's image on a
 * page of its own (`images`: scan ID → a link to its file; PDFs are listed by name, as a page can't show them).
 */
export function ledgerHtml(rows: LedgerRow[], title: string, labels: LedgerLabels, images: Map<string, { url: string; pdf: boolean; rotation?: number }>, printedOn: string): string {
  const sorted = sortLedger(rows);
  const t = ledgerTotals(rows);
  const body = sorted
    .map((row) => {
      const { entry, receipt: r, status, original } = row;
      const refundOf = original ? saleLabel(original, labels) : r?.originalReference;
      const cells = [
        r?.date ?? periodOf(entry),
        `${isRefund(row) ? '<strong>Refund</strong> ' : ''}${html(r?.vendorName ?? '')}${r?.vendorName || isRefund(row) ? '<br>' : ''}<span class="muted">${html(labels.category(entry.categoryId))}${entry.businessId ? ` · ${html(labels.business(entry.businessId))}` : ''}${entry.note ? ` · ${html(entry.note)}` : ''}</span>${isRefund(row) && refundOf ? `<br><span class="muted">Refund of ${html(refundOf)}</span>` : ''}`,
        html(r?.gstNumber ?? ''),
        `<span class="num">${money(r ? subtotalOf(r) : null)}</span>`,
        `<span class="num">${money(r?.taxCents)}</span>`,
        `<span class="num">${money(r?.totalCents ?? entry.cents)}</span>${r?.currency && r.currency !== 'CAD' ? ` ${html(r.currency)}` : ''}${r?.redeemedCents ? `<br><span class="muted">and ${money(Math.abs(r.redeemedCents))} in store money</span>` : ''}`,
        html(STATUS_LABELS[status]),
      ];
      return `<tr>${cells.map((c, i) => `<td${i >= 3 && i <= 5 ? ' class="num"' : ''}>${i === 0 ? html(c) : c}</td>`).join('')}</tr>`;
    })
    .join('\n');
  const pages = sorted
    .filter((r) => r.status === 'confirmed')
    // A receipt of several files: each on a page of its own, numbered.
    .flatMap(({ entry, receipt: r, scanIds }) => {
      const files = scanIds.filter((id) => images.has(id));
      return files.map((scanId, i) => ({ entry, r, scanId, part: files.length > 1 ? ` · file ${i + 1} of ${files.length}` : '' }));
    })
    .map(({ entry, r, scanId, part }) => {
      const image = images.get(scanId)!;
      const caption = `${html(r?.date ?? periodOf(entry))} · ${html(r?.vendorName ?? labels.category(entry.categoryId))} · ${money(r?.totalCents ?? entry.cents)}${part}`;
      return image.pdf
        ? `<section class="receipt"><p>${caption}</p><p class="muted">PDF receipt: ${html(labels.fileName(scanId) ?? '')} (kept in the app)</p></section>`
        : image.rotation
          ? // Turned as in Review (the photo was taken sideways): a sideways image fills the page's height.
            `<section class="receipt"><p>${caption}</p><div class="turned"><img class="r${image.rotation}" src="${html(image.url)}" alt="Receipt: ${caption}"></div></section>`
          : `<section class="receipt"><p>${caption}</p><img src="${html(image.url)}" alt="Receipt: ${caption}"></section>`;
    })
    .join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Receipts · ${html(title)}</title>
<style>
  body { font: 12px/1.4 -apple-system, "Segoe UI", Roboto, sans-serif; color: #111; margin: 24px; }
  h1 { font-size: 18px; margin: 0 0 4px; } .muted { color: #666; }
  table { border-collapse: collapse; width: 100%; margin-top: 12px; }
  th, td { border-bottom: 1px solid #ddd; padding: 4px 6px; text-align: left; vertical-align: top; }
  th { font-weight: 600; border-bottom: 2px solid #111; } .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  tfoot td { font-weight: 600; border-top: 2px solid #111; border-bottom: none; }
  .receipt { page-break-before: always; } .receipt img { max-width: 100%; max-height: 90vh; }
  .turned { height: 90vh; display: flex; align-items: center; justify-content: center; overflow: hidden; }
  .turned img.r180 { transform: rotate(180deg); }
  .turned img.r90, .turned img.r270 { max-width: 88vh; max-height: 90vw; } .turned img.r90 { transform: rotate(90deg); } .turned img.r270 { transform: rotate(270deg); }
  @media print { body { margin: 0; } }
</style></head><body>
<h1>Receipts · ${html(title)}</h1>
<p class="muted">Printed ${html(printedOn)}. GST/HST is as shown on the receipts on file; check it against the GST/HST return before claiming.</p>
<table>
<thead><tr><th>Date</th><th>Vendor</th><th>GST/HST no.</th><th class="num">Subtotal</th><th class="num">GST/HST</th><th class="num">Total</th><th>Status</th></tr></thead>
<tbody>
${body}
</tbody>
<tfoot>
<tr><td colspan="3">${receiptCount(t.receipts.count)} on file (CAD)</td><td class="num">${money(t.receipts.subtotalCents)}</td><td class="num">${money(t.receipts.taxCents)}</td><td class="num">${money(t.receipts.totalCents)}</td><td></td></tr>
${t.receipts.redeemedCents ? `<tr><td colspan="5">Paid in store money or gift cards on those receipts, not in their total</td><td class="num">${money(t.receipts.redeemedCents)}</td><td></td></tr>` : ''}
${t.withoutReceipt.count ? `<tr><td colspan="5">${t.withoutReceipt.count} logged with no receipt on file</td><td class="num">${money(t.withoutReceipt.totalCents)}</td><td></td></tr>` : ''}
${t.otherCurrency.count ? `<tr><td colspan="5">${receiptCount(t.otherCurrency.count)} in another currency, in CAD as logged</td><td class="num">${money(t.otherCurrency.totalCents)}</td><td></td></tr>` : ''}
${t.refunds.count ? `<tr><td colspan="5">Of which ${t.refunds.count} refund${t.refunds.count === 1 ? '' : 's'}</td><td class="num">${money(t.refunds.totalCents)}</td><td></td></tr>` : ''}
</tfoot>
</table>${pages}
</body></html>`;
}

/** A scan's file name, for the ledger's receipt column. */
export function fileNamer(scans: ReceiptScan[]): (scanId: string) => string | null {
  const byId = new Map(scans.map((s) => [s.id, s.fileName]));
  return (id) => byId.get(id) ?? null;
}
