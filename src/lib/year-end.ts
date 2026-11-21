import { businessOf } from './business';
import { summarizeBusiness, type BusinessSummary } from './business-summary';
import { hstPeriods, hstReturn, hstRows, type HstLines, type HstRows, type ReceiptTaxes } from './hst';
import { rowCurrency } from './mirrors';
import { paidPersonally, type OwnerOf, type PaidPersonally } from './owner-money';
import { businessLabeler, byBusiness, categoryColumns, categoryLabeler, summarize, type ReceiptLogCategory, type ReceiptLogEntry } from './receipt-log';
import {
  creditNoteRowId,
  creditNotesIn,
  invoiceBasis,
  invoiceBasisIds,
  invoiceRowId,
  invoicesIn,
  isInvoicePayment,
  isUnconfirmedPayment,
  withUnconfirmedPayments,
  type CreditNoteSkip,
  type InvoiceBasis,
} from './revenue-basis';
import { partOf, rowIdOf } from './splits';
import type { Account, Business, Category, CreditNote, HstRegistration, Invoice, InvoicePayment, Transaction } from './types';

/**
 * The year-end pack: one CSV for the accountant with the year's T2125 summary for each business, the
 * GST/HST return (and its quarters for a quarterly filer), the expenses with no receipt read, the rows
 * still to file or check, the invoices of any business counting revenue from them (and their credit notes), and every
 * business transaction.
 * One file with sections rather than several: a browser
 * may block a page downloading several files in a row, and one file is one thing to send. Each section
 * starts with its title on a row of its own and its column names on the next, with a blank row between.
 *
 * RFC 4180: CRLF between rows, and a field with a comma, quote or line break in quotes (quotes doubled).
 * Money is a plain decimal (1234.56, -12.00) so a spreadsheet reads it as a number.
 */

/**
 * Business expenses over this much with no receipt read are listed as missing one. Our own threshold,
 * not the CRA's: the CRA expects a record of every expense (and, to claim an ITC, more detail on the
 * invoice the larger the purchase: as we understand it, from $100 and from $500). $75 picks out the ones
 * worth chasing. Change it here.
 */
export const MISSING_RECEIPT_OVER_CENTS = 7500;

export type Cell = string | number | null | undefined;

/** Money as a plain decimal: integer cents, so no floating-point rounding. */
export function csvMoney(cents: number): string {
  const abs = Math.abs(cents);
  return `${cents < 0 ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * A cell's text. Text that starts like a formula (=, +, -, @, a tab or CR) gets a leading apostrophe, so a
 * spreadsheet shows it rather than running it: bank descriptions and category names are the user's or
 * the bank's text, not ours. Numbers, and money (see `money`), are left alone.
 */
function cellText(cell: Cell): string {
  if (cell == null) return '';
  if (typeof cell === 'number') return String(cell);
  return /^[=+\-@\t\r]/.test(cell) ? `'${cell}` : cell;
}

/** A money cell: never escaped as a formula, even when negative. */
class MoneyCell {
  constructor(readonly text: string) {}
}
const money = (cents: number | null | undefined) => (cents == null ? null : new MoneyCell(csvMoney(cents)));
type Field = Cell | MoneyCell;

function field(value: Field): string {
  const text = value instanceof MoneyCell ? value.text : cellText(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Rows as CSV text, CRLF between rows (and after the last). */
export function toCsv(rows: Field[][]): string {
  return rows.map((r) => r.map(field).join(',') + '\r\n').join('');
}

export interface YearEndInput {
  year: string;
  today: string;
  /** The person's name, for the first row. */
  name?: string;
  businesses: Business[];
  /** The year's rows and MAX_TRANSFER_DAYS either side (transfers find their other side), with split rows as their parts. */
  parts: Transaction[];
  categories: Category[];
  accountsById: Map<string, Pick<Account, 'name' | 'businessId' | 'currency'>>;
  registration: HstRegistration | undefined;
  /** The read receipts' tax, by receipt ID (useReceiptTaxes): a receipt not in it hasn't been read. */
  receipts: ReceiptTaxes;
  /** The synced invoices (useInvoiceData), for the businesses on the 'invoices' basis. */
  invoices?: Invoice[];
  /** The payments recorded on them: which invoice a matched deposit pays. */
  payments?: InvoicePayment[];
  /** The credit notes on them: off revenue and GST/HST collected on their own dates. */
  creditNotes?: CreditNote[];
  /**
   * The receipt log (Receipts screen): paper receipts tallied by year and category, with no bank row behind them. Only
   * in a pack of the log owner's own businesses (all of them), as no one else can read it.
   */
  receiptLog?: { entries: ReceiptLogEntry[]; categories: ReceiptLogCategory[] };
  /** Rows the user said are expenses, not capital (Profile.dismissedCapitalChecks): not asked about again. */
  dismissedCapitalChecks?: string[];
  /**
   * Whose each business is (ownerOf), by ID, so money moved between the owner and it without a transfer counts as put
   * in or taken out (paidPersonally), as the Business tab's card counts it. A business missing from it counts transfers only.
   */
  owners?: Map<string, OwnerOf>;
}

interface Built {
  input: YearEndInput;
  hst: HstRows | null;
  summaries: { business: Business; summary: BusinessSummary; personal: PaidPersonally | null }[];
  categoriesById: Map<string, Category>;
  /** The businesses' rows dated in the year, each with its owner, in business order then date order. */
  rows: { t: Transaction; businessId: string }[];
  /** How many parts each split row has, by its stored ID. */
  partCounts: Map<string, number>;
  /** The businesses on the 'invoices' basis in the year, and what tells their invoice payments apart. */
  onInvoices: Set<string>;
  basis: InvoiceBasis;
  /** The rows (and parts) asked about as "Capital or expense?" (BusinessSummary.capitalChecks), by ID. */
  capitalChecks: Set<string>;
  /** Money out on the sales line of a business with credit notes (BusinessSummary.salesRefunds), by ID. */
  salesRefunds: Set<string>;
}

function build(input: YearEndInput): Built {
  const { year, businesses, parts, categories, accountsById, registration, receipts } = input;
  const invoices = input.invoices ?? [];
  const payments = input.payments ?? [];
  const creditNotes = input.creditNotes ?? [];
  const basis = withUnconfirmedPayments(invoiceBasis(businesses, invoices, payments), { transactions: parts, categories, accountsById, businesses, invoices, payments, creditNotes });
  const hst = registration?.registered ? hstRows(parts, categories, accountsById, businesses, registration, year, receipts, invoices, payments, creditNotes) : null;
  const summaries = businesses.map((business) => ({
    business,
    summary: summarizeBusiness(parts, categories, accountsById, businesses, business.id, year, {
      hst: hst ?? undefined,
      invoices,
      payments,
      creditNotes,
      dismissedCapitalChecks: input.dismissedCapitalChecks,
    }),
    personal: ((who) => (who ? paidPersonally(parts, categories, accountsById, businesses, business.id, who, year) : null))(input.owners?.get(business.id)),
  }));
  const capitalChecks = new Set(summaries.flatMap((s) => s.summary.capitalChecks.map((t) => t.id)));
  const salesRefunds = new Set(summaries.flatMap((s) => s.summary.salesRefunds.list.map((t) => t.id)));
  const order = new Map(businesses.map((b, i) => [b.id, i]));
  const rows = parts
    .flatMap((t) => {
      const businessId = businessOf(t, accountsById, businesses);
      return t.date.slice(0, 4) === year && businessId ? [{ t, businessId }] : [];
    })
    .sort((a, b) => order.get(a.businessId)! - order.get(b.businessId)! || a.t.date.localeCompare(b.t.date) || a.t.id.localeCompare(b.t.id));
  const partCounts = new Map<string, number>();
  for (const p of parts) {
    const part = partOf(p.id);
    if (part) partCounts.set(part.rowId, (partCounts.get(part.rowId) ?? 0) + 1);
  }
  return { input, hst, summaries, categoriesById: new Map(categories.map((c) => [c.id, c])), rows, partCounts, onInvoices: invoiceBasisIds(basis, year), basis, capitalChecks, salesRefunds };
}

/** All the businesses' sales deposits held out as maybe paying invoices, not confirmed yet (BusinessSummary.unconfirmed). */
function unconfirmedTotal(b: Built): { count: number; cents: number } {
  return b.summaries.reduce((u, { summary }) => ({ count: u.count + summary.unconfirmed.count, cents: u.cents + summary.unconfirmed.cents }), { count: 0, cents: 0 });
}

/** "Deposits not matched to an invoice: 2, $2,260.00 …", for the header and the GST/HST notes. */
const unconfirmedNote = (u: { count: number; cents: number }) =>
  `${u.count} deposit${u.count === 1 ? '' : 's'}, $${csvMoney(u.cents)} in all: ${u.count === 1 ? 'it may pay' : 'they may pay'} an invoice, so ${u.count === 1 ? 'it is' : 'they are'} not counted as revenue or GST/HST collected (the invoice is). Confirm ${u.count === 1 ? 'it' : 'them'} on the Invoices screen: one that is not an invoice payment then counts as a sale.`;

/** Is this row money for invoices of a business on the 'invoices' basis, so not counted as revenue (isInvoicePayment)? */
const paysInvoices = (b: Built, t: Transaction, businessId: string) => isInvoicePayment(b.basis, t, businessId);

/** Is this a sales deposit held out as maybe paying an invoice, not confirmed yet (isUnconfirmedPayment)? */
const maybePaysInvoice = (b: Built, t: Transaction, businessId: string) => isUnconfirmedPayment(b.basis, t, businessId);

const nameOf = (b: Built, businessId: string) => b.input.businesses.find((x) => x.id === businessId)?.name ?? '';
const accountName = (b: Built, t: Transaction) => b.input.accountsById.get(t.accountId)?.name ?? '(deleted account)';
const currencyOf = (b: Built, t: Transaction) => rowCurrency(t, b.input.accountsById);
const categoryName = (b: Built, t: Transaction) => (t.categoryId ? (b.categoriesById.get(t.categoryId)?.name ?? '(deleted category)') : '');

/** "1 of 3" for a split row's part (from expandSplits), else blank. */
function partLabel(b: Built, t: Transaction): string {
  const part = partOf(t.id);
  return part ? `${part.index + 1} of ${b.partCounts.get(part.rowId) ?? part.index + 1}` : '';
}

/** A row's receipt: read, attached but not (or not yet) read, or none. A split row's parts share its receipt. */
function receiptStatus(b: Built, t: Transaction): 'read' | 'not read' | 'none' {
  if (!t.receiptId) return 'none';
  return b.input.receipts.has(t.receiptId) ? 'read' : 'not read';
}

function headerSection(b: Built): Field[][] {
  const { year, today, name, registration } = b.input;
  const unconfirmed = unconfirmedTotal(b);
  const hst = registration?.registered
    ? `Registered: ${registration.method === 'quick' ? `Quick Method (${registration.quickRate === 'goods' ? 'goods for resale' : 'services'})` : 'regular method'}, files ${registration.period === 'quarterly' ? 'quarterly' : 'yearly'}${registration.registeredFrom ? `, from ${registration.registeredFrom}` : ''}`
    : 'Not registered';
  return [
    ['Year-end pack', year],
    ...(name ? [['Name', name]] : []),
    ['Prepared', today],
    ['Businesses', b.input.businesses.map((x) => x.name).join('; ')],
    ['GST/HST', hst],
    ...b.input.businesses.map((x) => [
      'Basis',
      `${x.name}: ${
        b.onInvoices.has(x.id)
          ? `revenue from invoices, on the invoice date (accrual), from ${b.basis.from.get(x.id)!.slice(0, 4)}; deposits paying them are not counted again (those paying earlier invoices are); other money on the day it moved`
          : `cash basis, money counted on the day it moved${b.basis.from.has(x.id) ? ` (revenue from invoices from ${b.basis.from.get(x.id)!.slice(0, 4)})` : ''}`
      }`,
    ]),
    ...(unconfirmed.count ? [['Deposits not matched to an invoice', unconfirmedNote(unconfirmed)]] : []),
    ['Note', 'Amounts in CAD; rows and invoices in other currencies are listed but not counted.'],
    [
      'Note',
      registration?.registered
        ? `T2125 amounts leave out the GST/HST collected and the ITCs claimed (Quick Method: sales count with their HST, less what is remitted). ${
            registration.itcSource === 'receipts'
              ? 'ITCs are claimed only from receipts read: a purchase with none counts with its HST, as a cost.'
              : 'HST on purchases is a read receipt’s, else estimated at 13/113 (software billed from abroad: none).'
          }`
        : 'T2125 amounts include any GST/HST paid.',
    ],
    ['Note', 'Worked out from bank rows by a budgeting app: an estimate to check with an accountant, not a filed return.'],
  ];
}

const KIND_LABEL = { income: 'Income', expense: 'Expense', capital: 'Capital (CCA, not deducted)' } as const;

/** (a) Each business's T2125 lines, then its totals, then all the businesses' net income together. */
function t2125Section(b: Built): Field[][] {
  const rows: Field[][] = [['T2125 summary'], ['Business', 'Line', 'Kind', 'Categories', 'Amount', 'Deductible', 'Transactions']];
  // Every row as wide as the column names, so a spreadsheet's columns line up.
  const total = (name: string, kind: string, label: string, amount: number, deductible: number | null = null): Field[] => [
    name,
    '',
    kind,
    label,
    money(amount),
    money(deductible),
    null,
  ];
  for (const { business, summary: s, personal } of b.summaries) {
    for (const l of s.lines) rows.push([business.name, l.line, KIND_LABEL[l.kind], l.names.join('; '), money(l.amountCents), money(l.deductibleCents), l.count]);
    rows.push(total(business.name, 'Total', 'Revenue', s.revenueCents, s.revenueCents));
    rows.push(total(business.name, 'Total', 'Expenses (meals at 50% deductible)', s.expensesCents, s.deductibleCents));
    rows.push(total(business.name, 'Total', 'Net income (before CCA)', s.netIncomeCents, s.netIncomeCents));
    if (s.capitalCents) rows.push(total(business.name, 'Total', 'Capital purchases (claimed as CCA)', s.capitalCents));
    // As the Business tab's card counts them: transfers, and money moved without one (paidPersonally).
    const paid = personal?.paidCents ?? 0;
    const received = personal?.receivedCents ?? 0;
    rows.push(total(business.name, 'Not counted', 'Money you put in (not income)', s.contributionsCents + paid));
    if (paid) rows.push(total(business.name, 'Not counted', '  of which business costs paid from your own cards and accounts', paid));
    rows.push(total(business.name, 'Not counted', 'Money you took out (draws: not an expense)', s.drawsCents + received));
    if (received) rows.push(total(business.name, 'Not counted', '  of which business money spent on you or paid to you', received));
    if (s.unconfirmed.count) {
      rows.push(total(business.name, 'Not counted', `Deposits not matched to an invoice (${s.unconfirmed.count}): may pay invoices; confirm them on the Invoices screen`, s.unconfirmed.cents));
    }
  }
  if (b.summaries.length > 1) {
    const net = b.summaries.reduce((sum, x) => sum + x.summary.netIncomeCents, 0);
    rows.push(total('All businesses', 'Total', 'Net income (before CCA)', net, net));
  }
  return rows;
}

const hstLineCells = (l: HstLines): Field[] => [money(l.line101Cents), money(l.line103Cents), money(l.line106Cents), money(l.line109Cents)];
const itcCells = (l: HstLines): Field[] => [l.fromReceipts, l.estimated, money(l.itcFromReceiptsCents), money(l.itcEstimatedCents)];

/** (b) The year's GST/HST return, and each quarter's for a quarterly filer, with each business's share. */
function hstSection(b: Built): Field[][] {
  const { registration, year, businesses } = b.input;
  const rows: Field[][] = [['GST/HST return']];
  if (!b.hst || !registration) return [...rows, [`Not registered for GST/HST: no return worked out for ${year}.`]];
  rows.push([
    'Period',
    'From',
    'To',
    'Method',
    'Business',
    'Line 101',
    'Line 103',
    'Line 106',
    'Line 109',
    'Purchases: tax from receipt',
    'Purchases: tax estimated',
    'Line 106: from receipts',
    'Line 106: estimated',
  ]);
  const year1 = hstPeriods(undefined, year)[0];
  const periods = registration.period === 'quarterly' ? [year1, ...hstPeriods(registration, year)] : [year1];
  const notes: string[] = [];
  for (const period of periods) {
    const r = hstReturn(b.hst, registration, period, businesses);
    const head = [period.label, period.from, period.to, r.method === 'quick' ? 'Quick Method' : 'Regular'];
    rows.push([...head, 'All businesses', ...hstLineCells(r), ...itcCells(r)]);
    if (businesses.length > 1) for (const share of r.byBusiness) rows.push([...head, nameOf(b, share.businessId), ...hstLineCells(share), ...itcCells(share)]);
    if (period === year1) {
      if (r.registeredFrom) notes.push(`Registered from ${r.registeredFrom}: rows before then are not counted.`);
      if (r.unfiledCount) notes.push(`${r.unfiledCount} business rows not filed on a T2125 line are not counted (see Needs attention).`);
      if (r.unconfirmed.count) notes.push(`Deposits not matched to an invoice: ${unconfirmedNote(r.unconfirmed)}`);
      if (r.itcNotClaimedCents) {
        notes.push(
          `ITCs are claimed only from receipts read: $${csvMoney(r.itcNotClaimedCents)} estimated on ${r.estimated} purchase${r.estimated === 1 ? '' : 's'} with no receipt is not claimed. Read their receipts to claim it.`
        );
      }
      if (r.foreignSoftware) {
        notes.push(
          `${r.foreignSoftware} purchase${r.foreignSoftware === 1 ? '' : 's'} of software billed from abroad (Adobe, Microsoft, OpenAI and the like) with no receipt read ${r.foreignSoftware === 1 ? 'has' : 'have'} no ITC: such vendors often charge no GST/HST, or HST that can’t be claimed. Check with an accountant.`
        );
      }
      for (const c of r.otherCurrencies) notes.push(`${c.count} rows in ${c.currency} accounts are not counted: no currency conversion yet.`);
      if (r.creditNotes) {
        const its = r.creditNotes === 1 ? 'its' : 'their';
        // Quick Method: line 103 drops by the remittance on them less the 1% credit, not by their HST.
        const off =
          r.method === 'quick'
            ? `off line 103 (the Quick Method remittance on ${r.creditNotes === 1 ? 'it' : 'them'} less the 1% credit, not ${its} HST) and ${its} amount off line 101`
            : `of tax off line 103 (and ${its} amount off line 101)`;
        notes.push(
          `${r.creditNotes} credit note${r.creditNotes === 1 ? '' : 's'} take${r.creditNotes === 1 ? 's' : ''} $${csvMoney(r.creditNotesLine103Cents)} ${off}, in the period of ${r.creditNotes === 1 ? 'its' : 'their'} own date, not ${r.creditNotes === 1 ? 'its invoice’s' : 'their invoices’'} (see Credit notes).`
        );
      }
      for (const c of r.otherCurrencyInvoices) {
        notes.push(`${c.count} invoice${c.count === 1 ? '' : 's'} in ${c.currency} ${c.count === 1 ? 'is' : 'are'} not counted: no currency conversion yet.`);
      }
    }
  }
  rows.push(['Line 101: sales and other revenue' + (registration.method === 'quick' ? ', with HST (Quick Method)' : ', without HST')]);
  // Sales are each business's invoices or its taxable deposits, by its revenue basis.
  const sales = !b.onInvoices.size ? 'deposits' : b.onInvoices.size === businesses.length ? 'invoices' : 'invoices for a business counting revenue from them, else deposits';
  rows.push([
    'Line 103: GST/HST collected' +
      (registration.method === 'quick'
        ? ` (Quick Method: the remittance at the flat rate on HST-included sales, less the 1% credit), sales from ${sales}`
        : `, ${sales === 'deposits' ? '13/113 of taxable deposits' : sales === 'invoices' ? 'the tax on each invoice' : 'the tax on each invoice for a business counting revenue from them, else 13/113 of taxable deposits'}`),
  ]);
  rows.push([
    'Line 106: input tax credits (meals at 50%)' +
      (registration.method === 'quick' ? '; Quick Method: capital purchases only' : '') +
      (registration.itcSource === 'receipts'
        ? '. Claimed only from receipts read.'
        : '. "From receipts" is backed by a receipt read; "estimated" is 13/113 of purchases with none: check with an accountant before claiming it.'),
  ]);
  rows.push(['Line 109: net tax (positive owing, negative a refund)']);
  for (const n of notes) rows.push([n]);
  return rows;
}

/** (d) Business expenses over the threshold with no receipt read: the row's business expense parts together. */
function missingReceiptsSection(b: Built): Field[][] {
  const rows: Field[][] = [
    [`Missing receipts: business expenses over $${csvMoney(MISSING_RECEIPT_OVER_CENTS)} with no receipt read`],
    ['Business', 'Date', 'Account', 'Description', 'Amount', 'Category', 'Receipt'],
  ];
  // By stored row: a receipt is the whole row's. Parts of one row with different owners are listed apart.
  const byRow = new Map<string, { t: Transaction; businessId: string; cents: number; categories: string[] }>();
  for (const { t, businessId } of b.rows) {
    const category = t.categoryId ? b.categoriesById.get(t.categoryId) : undefined;
    if (t.transferId || currencyOf(b, t) !== 'CAD' || category?.group !== 'business' || !category.t2125 || category.t2125.kind === 'income') continue;
    const key = `${rowIdOf(t.id)}|${businessId}`;
    const entry = byRow.get(key) ?? { t, businessId, cents: 0, categories: [] };
    entry.cents -= t.amountCents;
    if (!entry.categories.includes(category.name)) entry.categories.push(category.name);
    byRow.set(key, entry);
  }
  for (const e of byRow.values()) {
    const status = receiptStatus(b, e.t);
    if (e.cents <= MISSING_RECEIPT_OVER_CENTS || status === 'read') continue;
    rows.push([nameOf(b, e.businessId), e.t.date, accountName(b, e.t), e.t.description, money(-e.cents), e.categories.join('; '), status === 'none' ? 'None' : 'Attached, not read']);
  }
  if (rows.length === 2) rows.push(['None']);
  return rows;
}

/**
 * (d) The business rows the T2125 summary leaves out until they're filed (as summarizeBusiness sorts them),
 * the deposits it holds out as maybe paying invoices, and the expenses it counts that may be capital.
 */
function attentionSection(b: Built): Field[][] {
  const rows: Field[][] = [
    ['Needs attention: not counted in the T2125 summary, or to check'],
    ['Business', 'Date', 'Account', 'Description', 'Amount', 'Currency', 'Reason'],
  ];
  for (const { t, businessId } of b.rows) {
    const category = t.categoryId ? b.categoriesById.get(t.categoryId) : undefined;
    const currency = currencyOf(b, t);
    let reason: string | null = null;
    if (currency !== 'CAD') reason = `In a ${currency} account: no currency conversion yet`;
    else if (t.transferId || category?.group === 'transfer' || paysInvoices(b, t, businessId)) continue;
    else if (!category) reason = t.categoryId ? 'Category deleted' : 'No category';
    else if (category.group !== 'business') reason = `On a personal category (${category.name}): re-file it on a business one`;
    else if (!category.t2125) reason = `Business category with no T2125 line (${category.name})`;
    else if (maybePaysInvoice(b, t, businessId)) reason = 'Deposit not matched to an invoice: may pay one, so not counted; confirm it on the Invoices screen';
    else if (b.salesRefunds.has(t.id)) {
      reason = 'Money out on Sales, counted off revenue: if it is money back for a credit note, the note already took it off (see Credit notes), so it is counted twice';
    }
    else if (b.capitalChecks.has(t.id)) {
      reason = `Capital or expense? Counted as an expense on ${category.name}; something that lasts more than a year (a computer, furniture) is capital, claimed as CCA. Mark it on the Business tab`;
    }
    if (reason) rows.push([nameOf(b, businessId), t.date, accountName(b, t), t.description, money(t.amountCents), currency, reason]);
  }
  if (rows.length === 2) rows.push(['None']);
  return rows;
}

/**
 * The invoices of each business counting revenue from them, issued in the year: what each adds to revenue,
 * or why it doesn't count (void, another currency).
 */
function invoicesSection(b: Built): Field[][] {
  const rows: Field[][] = [
    ['Invoices: revenue for businesses counting it from invoices, on the invoice date'],
    ['Business', 'Number', 'Client', 'Date', 'Status', 'Currency', 'Subtotal', 'Tax', 'Total', 'Counted'],
  ];
  const { year, registration } = b.input;
  for (const business of b.input.businesses) {
    if (!b.onInvoices.has(business.id)) continue;
    const own = (b.input.invoices ?? []).filter((i) => i.businessId === business.id && i.issueDate.slice(0, 4) === year);
    const found = invoicesIn(own, business.id, `${year}-01-01`, `${year}-12-31`);
    const counted = new Set(found.counted);
    const all = [...own].sort((x, y) => x.issueDate.localeCompare(y.issueDate) || x.number.localeCompare(y.number, undefined, { numeric: true }));
    for (const i of all) {
      const how = counted.has(i)
        ? b.hst?.byId.has(invoiceRowId(i))
          ? registration?.method === 'quick'
            ? 'Revenue (with HST, less the Quick Method remittance)'
            : 'Revenue (subtotal; tax is GST/HST collected)'
          : 'Revenue (total: not registered on its date)'
        : i.status === 'void'
          ? 'Void: not counted'
          : `In ${i.currency}: not counted, no currency conversion yet`;
      rows.push([business.name, i.number, i.client.name, i.issueDate, i.status, i.currency, money(i.subtotalCents), money(i.taxCents), money(i.totalCents), how]);
    }
    if (!all.length) rows.push([business.name, '', '', '', '', '', null, null, null, `No invoices synced for ${year}`]);
  }
  if (rows.length === 2) rows.push(['No business counts revenue from invoices: every one is on the cash basis.']);
  return rows;
}

const CREDIT_NOTE_SKIPS: Record<CreditNoteSkip, string> = {
  'other-currency': 'Not counted: in another currency, no currency conversion yet',
  'invoice-void': 'Not counted: its invoice is void',
  'invoice-before-basis': 'Not counted: its invoice is from before revenue counted from invoices (cash basis then)',
  'invoice-missing': 'Not counted: its invoice is not synced',
};

/**
 * The credit notes dated in the year on the invoices of each business counting revenue from them: what each takes
 * off, in the period of its own date, or why it doesn't. Left out when there are none.
 */
function creditNotesSection(b: Built): Field[][] {
  const { year, registration } = b.input;
  const rows: Field[][] = [
    ['Credit notes: off revenue and GST/HST collected on their own date, not their invoice’s'],
    ['Business', 'Number', 'Invoice', 'Client', 'Date', 'Currency', 'Subtotal', 'Tax', 'Total', 'Counted'],
  ];
  for (const business of b.input.businesses) {
    const from = b.basis.from.get(business.id);
    if (!b.onInvoices.has(business.id) || !from) continue;
    const invoices = b.input.invoices ?? [];
    const found = creditNotesIn(b.input.creditNotes ?? [], invoices, business.id, `${year}-01-01`, `${year}-12-31`, from);
    const why = new Map(found.notCounted.map((x) => [x.note, x.why]));
    const all = [...found.counted.map((x) => x.note), ...found.notCounted.map((x) => x.note)].sort(
      (x, y) => x.issueDate.localeCompare(y.issueDate) || x.number.localeCompare(y.number, undefined, { numeric: true })
    );
    for (const c of all) {
      const skip = why.get(c);
      const how = skip
        ? CREDIT_NOTE_SKIPS[skip]
        : b.hst?.byId.has(creditNoteRowId(c))
          ? registration?.method === 'quick'
            ? 'Off revenue (with HST, less the Quick Method remittance)'
            : 'Off revenue (subtotal) and GST/HST collected (tax)'
          : 'Off revenue (total: not registered on its date or its invoice’s)';
      const invoice = invoices.find((i) => i.businessId === business.id && i.id === c.invoiceId);
      rows.push([business.name, c.number, invoice?.number ?? '', c.client.name, c.issueDate, c.currency, money(c.subtotalCents), money(c.taxCents), money(c.totalCents), how]);
    }
  }
  return rows.length === 2 ? [] : rows;
}

/** (c) Every business row in the year, a split row's parts each on their own. */
function transactionsSection(b: Built): Field[][] {
  const rows: Field[][] = [
    ['Transactions'],
    [
      'Business',
      'Date',
      'Account',
      'Description',
      'Amount',
      'Currency',
      'Category',
      'T2125 line',
      'HST treatment',
      'HST amount',
      'ITC claimed',
      'HST source',
      'Split part',
      'Receipt',
      'Invoice payment',
    ],
  ];
  for (const { t, businessId } of b.rows) {
    const category = t.categoryId ? b.categoriesById.get(t.categoryId) : undefined;
    const line = category?.group === 'business' ? category.t2125?.line : undefined;
    const hst = b.hst?.byId.get(t.id);
    const receipt = receiptStatus(b, t);
    rows.push([
      nameOf(b, businessId),
      t.date,
      accountName(b, t),
      t.description,
      money(t.amountCents),
      currencyOf(b, t),
      categoryName(b, t),
      line ?? '',
      hst?.treatment ?? '',
      hst ? money(hst.taxCents) : null,
      hst && hst.kind !== 'sale' ? money(hst.itcCents) : null,
      hst?.taxFrom === 'foreign' ? 'none: software billed from abroad' : (hst?.taxFrom ?? ''),
      partLabel(b, t),
      receipt === 'none' ? '' : receipt,
      paysInvoices(b, t, businessId) ? 'Yes: not revenue, its invoices are' : maybePaysInvoice(b, t, businessId) ? 'Maybe: not matched yet, so not counted (see Needs attention)' : '',
    ]);
  }
  rows.push([
    'HST amount: collected on a sale, or paid on a purchase (a refund negative). HST source: a read receipt, or estimated at 13/113' +
      (b.input.registration?.itcSource === 'receipts' ? ' (an estimate is not claimed: ITC claimed 0)' : '') +
      '; software billed from abroad with no receipt: none.',
  ]);
  if (b.onInvoices.size) rows.push(['Invoice payment: a deposit paying invoices of a business counting revenue from them, so not counted again (see Invoices).']);
  return rows;
}

/**
 * The year's totals from the receipt log, by category. Left out when nothing was logged for the year. The log
 * isn't tied to bank rows, so it's shown beside the T2125 rather than added to it: a receipt paid by a card whose
 * statement is imported is already in the expenses above.
 */
function receiptLogSection(b: Built): Field[][] {
  const log = b.input.receiptLog;
  const year = Number(b.input.year);
  // The log is its owner's, given only to the pack of their own businesses. A receipt for none of them (one deleted,
  // handed on, or shared with them) is in no other pack, so it counts here as not assigned rather than being lost.
  const packIds = b.input.businesses.map((x) => x.id);
  const entries = (log?.entries ?? [])
    .filter((e) => e.year === year)
    .map((e) => (!e.businessId || packIds.includes(e.businessId) ? e : { ...e, businessId: null }));
  if (!log || entries.length === 0) return [];
  const labelOf = categoryLabeler(log.categories);
  const { total } = summarize(entries, log.categories.map((c) => c.id));
  const rows: Field[][] = [['Paper receipts logged'], ['Category', 'Receipts', 'Total']];
  for (const id of categoryColumns(entries, log.categories)) {
    const count = entries.filter((e) => e.categoryId === id).length;
    if (count) rows.push([labelOf(id), count, money(total.byCategory[id] ?? 0)]);
  }
  rows.push(['Total', total.count, money(total.cents)]);
  if (entries.some((e) => e.businessId)) {
    const nameOf = businessLabeler(b.input.businesses);
    rows.push(['For', 'Receipts', 'Total']);
    for (const t of byBusiness(entries, packIds)) rows.push([nameOf(t.id), t.count, money(t.cents)]);
    rows.push(['“Not assigned”: logged without a business, or for one that isn’t yours now, so free for whichever one needs it.']);
  }
  rows.push(['Logged on the Receipts screen, by year and category only, with no bank row behind them. Not added to the T2125 above: one paid by a card whose statement is imported is already counted there.']);
  return rows;
}

/** The whole pack as one CSV, its sections in order: summary first, the long transaction list last. */
export function yearEndCsv(input: YearEndInput): string {
  const b = build(input);
  const sections = [
    headerSection(b),
    t2125Section(b),
    hstSection(b),
    missingReceiptsSection(b),
    receiptLogSection(b),
    attentionSection(b),
    invoicesSection(b),
    creditNotesSection(b),
    transactionsSection(b),
  ].filter((s) => s.length > 0);
  return toCsv(sections.flatMap((s, i) => (i > 0 ? [[], ...s] : s)));
}

/** The file name the pack downloads as. */
export const yearEndFileName = (year: string) => `year-end-pack-${year}.csv`;
