import { businessOf } from './business';
import { matchesPattern } from './categorize';
import { BUSINESS_CATEGORIES, FOREIGN_SOFTWARE_KEYWORDS } from './defaults';
import { rowCurrency } from './mirrors';
import type { ReceiptResult } from './receipts';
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
} from './revenue-basis';
import { partOf } from './splits';
import type { Account, Business, Category, CreditNote, Currency, HstRegistration, HstTreatment, Invoice, InvoicePayment, Transaction } from './types';

/**
 * GST/HST for a sole proprietor in Ontario. Registration is the person's, not a business's, so all of the
 * user's businesses share it and file one return; each business's share is broken out. A business on the
 * cash basis (revenue-basis.ts) has no invoices to go by, so a taxable deposit is taken to include the 13%
 * HST, and the HST collected is 13/113 of it, on the day it landed. A business on the 'invoices' basis
 * collects each invoice's own tax, exactly, in the period of its issue date (when we believe the tax
 * generally becomes collectible: see revenue-basis.ts), and the deposits paying its invoices add nothing.
 * A purchase's tax is its receipt's when one was read, else 13/113 too. That estimate is wrong for a vendor who charged 5% GST (another province),
 * another province's HST, or none (many foreign ones), which is why a receipt's tax wins. Two guards on it:
 * software billed from abroad (FOREIGN_SOFTWARE_KEYWORDS, on the licences line) gets no estimate, and the
 * user can claim ITCs only from receipts read (HstRegistration.itcSource), leaving the estimates as what
 * isn't claimed. Whether to claim estimated ITCs at all is for an accountant: the CRA expects the supplier's
 * invoice or receipt to back each one.
 *
 * Each row's tax is rounded to the cent, half away from zero (Math.round, as the rest of the app, on the
 * amount without its sign, so a refund is its sale's exact opposite), and the totals are sums of rows. The
 * T2125 amounts and the tax then add back to what the bank shows, the same whatever order rows come in,
 * and the businesses' shares add up to the return exactly. Working the tax out on a period's total
 * instead, as the form's worksheet does, can differ by a cent or so per row.
 *
 * Not modelled, as far as we know each needs an accountant: pre-registration ITCs on goods and capital on
 * hand when registration took effect; the change-in-use rules for capital used partly for personal use;
 * input tax on a vehicle over the prescribed cost; the place-of-supply rules for customers outside Ontario
 * (they'd be charged 5% GST or their own province's HST); the instalments a quarterly or large annual filer
 * may owe; separate returns for a division (ETA s. 239); and, for a business on the cash basis, the
 * accrual timing the CRA expects for anything invoiced.
 */

/** Ontario's HST, as a percentage: the 5% federal GST plus 8% provincial. */
export const HST_PERCENT = 13;

/**
 * The Quick Method's remittance rates for a business with a permanent establishment in Ontario that sells
 * there, in tenths of a percent of HST-included sales: 8.8% for services, 4.4% for goods bought for resale
 * (when they're at least 40% of the cost of what's sold). From the CRA's Quick Method tables (RC4058, "Quick
 * Method of Accounting for GST/HST"); check them each year, as they change whenever a tax rate does. Not
 * every registrant may use it: annual taxable sales must be $400,000 or less, and legal, accounting and
 * financial consulting services can't.
 *
 * One rate for all the businesses. A registrant whose businesses are of different types (one a service,
 * one reselling goods) may need a different rate for each, or may not qualify for the lower one: as we
 * understand RC4058 the rate follows what the registrant mostly sells, and the rules for a mix are more
 * involved than this models. Check with an accountant.
 */
export const QUICK_RATE_PERMILLE = { services: 88, goods: 44 } as const;

/**
 * The Quick Method's 1% credit on the first $30,000 of eligible (HST-included) sales in each fiscal year.
 * It's the registrant's, so the businesses' sales count together toward the $30,000.
 */
export const QUICK_CREDIT_PERCENT = 1;
export const QUICK_CREDIT_LIMIT_CENTS = 3_000_000;

/**
 * A small supplier needn't register: once taxable sales (zero-rated too, exempt ones not) pass $30,000 in a
 * single calendar quarter or in four consecutive ones, the person has to. "Approaching" is our own warning.
 */
export const SMALL_SUPPLIER_LIMIT_CENTS = 3_000_000;
export const SMALL_SUPPLIER_APPROACHING_CENTS = 2_500_000;

/** `cents × num / den` rounded half away from zero, so a refund is the exact opposite of its sale (never -0). */
function share(cents: number, num: number, den: number): number {
  const rounded = Math.round((Math.abs(cents) * num) / den);
  return cents < 0 ? -rounded || 0 : rounded;
}

/** The HST in an amount that includes it: 13/113 of it. */
export const hstIn = (cents: number) => share(cents, HST_PERCENT, 100 + HST_PERCENT);

/** The T2125 line for licences, memberships and subscriptions, where software lands (PERSONAL_TO_BUSINESS). */
export const LICENCES_LINE = '8760';

/** Is this purchase from software billed, as far as we know, from outside Canada (FOREIGN_SOFTWARE_KEYWORDS)? */
export const isForeignSoftware = (description: string) => FOREIGN_SOFTWARE_KEYWORDS.some((k) => matchesPattern(description, k));

const DEFAULT_BY_LINE = new Map(BUSINESS_CATEGORIES.flatMap((c) => (c.t2125 && c.hst ? [[c.t2125.line, c.hst] as const] : [])));

/** The treatment a category on this T2125 line gets unless the user set one: the built-in category's, else taxable. */
export const defaultHstFor = (line: string): HstTreatment => DEFAULT_BY_LINE.get(line) ?? 'taxable';

/** A business category's GST/HST treatment: its own, else its line's default (a category saved before there was one). */
export function hstTreatment(category: Pick<Category, 'hst' | 't2125'>): HstTreatment {
  return category.hst ?? (category.t2125 ? defaultHstFor(category.t2125.line) : 'taxable');
}

/** Was the user registered on this day? From registeredFrom on, or all along without one. */
export function registeredOn(registration: HstRegistration | undefined, date: string): boolean {
  return !!registration?.registered && (!registration.registeredFrom || date >= registration.registeredFrom);
}

export interface HstPeriod {
  /** inclusive, "YYYY-MM-DD" */
  from: string;
  /** inclusive, "YYYY-MM-DD" */
  to: string;
  /** "2026", or "Q1 2026". */
  label: string;
}

const QUARTER_ENDS = ['03-31', '06-30', '09-30', '12-31'];

/**
 * The GST/HST reporting periods in the year: the year, or its calendar quarters. A sole proprietor's fiscal
 * year is the calendar year (as the Business tab assumes), so a quarterly filer's periods are calendar quarters.
 */
export function hstPeriods(registration: Pick<HstRegistration, 'period'> | undefined, year: string): HstPeriod[] {
  if (registration?.period !== 'quarterly') return [{ from: `${year}-01-01`, to: `${year}-12-31`, label: year }];
  return QUARTER_ENDS.map((end, i) => ({
    from: `${year}-${String(i * 3 + 1).padStart(2, '0')}-01`,
    to: `${year}-${end}`,
    label: `Q${i + 1} ${year}`,
  }));
}

/** "YYYY-Qn" for a date. */
export const quarterOf = (date: string) => `${date.slice(0, 4)}-Q${Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1}`;

/** The tax a read receipt shows, by receipt ID. */
export type ReceiptTaxes = Map<string, Pick<ReceiptResult, 'taxCents' | 'currency'>>;

/** One row's (or split part's) GST/HST, while the user was registered. */
export interface RowHst {
  id: string;
  date: string;
  /** The business whose money it is. */
  businessId: string;
  /** A sale is money on an income line; an expense or capital purchase is money on the others. */
  kind: 'sale' | 'expense' | 'capital';
  treatment: HstTreatment;
  /** The money as the T2125 counts it, HST included: sales in, expenses and purchases out (refunds negative). */
  grossCents: number;
  /** The HST in it: collected on a taxable sale (13/113), or paid on a taxable purchase (its receipt's, or 13/113). */
  taxCents: number;
  /** The ITC claimed on a purchase: the tax paid, at 50% for meals. Quick Method: on capital purchases only. */
  itcCents: number;
  /** An estimated ITC not claimed, as the user claims ITCs only from receipts read (itcSource 'receipts'). */
  itcNotClaimedCents: number;
  /** Quick Method, on a taxable sale: the remittance at the flat rate, and the part of the 1% credit it earns. */
  quickCents: number;
  quickCreditCents: number;
  /**
   * Where the tax came from: on a taxable purchase, the receipt read for this row, 13/113 of the amount, or
   * none for software billed from abroad with no receipt ('foreign', isForeignSoftware); on a sale, the
   * invoice's own tax ('invoice', an 'invoices' business's invoice), or a credit note's, taken off ('credit-note':
   * a sale with its gross and tax negative, on the note's date). A sale deposit's: null.
   */
  taxFrom: 'receipt' | 'estimate' | 'foreign' | 'invoice' | 'credit-note' | null;
  /** What comes off the T2125 amount: the HST collected (Quick Method: the remittance less the credit), or the ITC. */
  offT2125Cents: number;
}

export interface HstRows {
  /**
   * Every business's rows, and the 'invoices' businesses' invoices (by invoiceRowId) and credit notes (by
   * creditNoteRowId), in date order (then by ID).
   */
  rows: RowHst[];
  byId: Map<string, RowHst>;
  /** The businesses' rows while registered, in non-CAD accounts: left out, as there's no FX conversion yet. */
  otherCurrencies: { id: string; date: string; businessId: string; currency: Currency; amountCents: number }[];
  /** The 'invoices' businesses' invoices while registered, not void, in another currency: left out too. */
  otherCurrencyInvoices: { id: string; date: string; businessId: string; currency: Currency; totalCents: number }[];
  /** Their rows while registered with no category, one with no T2125 line, or a personal one: left out until filed. */
  unfiled: { id: string; date: string; businessId: string }[];
  /** Sales deposits that may pay invoices, not confirmed yet (withUnconfirmedPayments): left out, as the invoice has the tax. */
  unconfirmed: { id: string; date: string; businessId: string; amountCents: number }[];
}

/**
 * The GST/HST in all of the user's businesses' rows dated in `year`, from the day they registered (nothing
 * when not registered). `transactions` has split rows as their parts (expandSplits): a part takes its own
 * category's treatment, and never its row's receipt, whose tax is for the whole purchase. Transfers (draws,
 * contributions, card payments) are never part of it. Pass the result to summarizeBusiness to take the HST
 * out of a business's T2125 amounts, and to hstReturn for a period's return.
 *
 * A business on the 'invoices' basis in `year` (revenue-basis.ts) collects HST on its `invoices` instead: each one
 * issued in the year while registered, not void and in CAD, is a sale of its total with its own tax (none:
 * zero-rated, as far as we can tell; an exempt supply can't be told apart, and isn't expected on an
 * invoice). Its deposits that pay those invoices are left out altogether (isInvoicePayment, with `payments`
 * saying which invoice each pays); its other deposits count as above, except a sales deposit that may pay
 * one of them and isn't confirmed yet (withUnconfirmedPayments), which is left out and listed in `unconfirmed`.
 *
 * Its `creditNotes` against those invoices (creditNotesIn) take their tax off in the period of their own issue
 * date, not the invoice's: a sale of minus their total with minus their tax. Only while registered on both the
 * note's date and its invoice's: an invoice issued before registration counted no HST, so its note takes none off
 * (summarizeBusiness takes it off revenue at its total instead, as the invoice was counted).
 */
export function hstRows(
  transactions: Transaction[],
  categories: Category[],
  accountsById: Map<string, Pick<Account, 'businessId' | 'currency'>>,
  businesses: Pick<Business, 'id' | 'revenueBasis' | 'revenueBasisFrom'>[],
  registration: HstRegistration | undefined,
  year: string,
  receipts: ReceiptTaxes = new Map(),
  invoices: Invoice[] = [],
  payments: InvoicePayment[] = [],
  creditNotes: CreditNote[] = []
): HstRows {
  const categoriesById = new Map(categories.map((c) => [c.id, c]));
  const quick = registration?.method === 'quick';
  const quickPermille = QUICK_RATE_PERMILLE[registration?.quickRate ?? 'services'];
  const receiptsOnly = registration?.itcSource === 'receipts';
  const basis = withUnconfirmedPayments(invoiceBasis(businesses, invoices, payments), { transactions, categories, accountsById, businesses, invoices, payments, creditNotes });
  const onInvoices = invoiceBasisIds(basis, year);
  const rows: RowHst[] = [];
  const result: HstRows = { rows, byId: new Map(), otherCurrencies: [], otherCurrencyInvoices: [], unfiled: [], unconfirmed: [] };

  for (const t of transactions) {
    const businessId = businessOf(t, accountsById, businesses);
    if (t.date.slice(0, 4) !== year || !businessId || !registeredOn(registration, t.date)) continue;
    // A payment on an invoice: the invoice has the tax.
    if (isInvoicePayment(basis, t, businessId)) continue;
    // Maybe one, not confirmed yet: the invoice it likely pays has the tax.
    if (isUnconfirmedPayment(basis, t, businessId)) {
      result.unconfirmed.push({ id: t.id, date: t.date, businessId, amountCents: t.amountCents });
      continue;
    }
    const currency = rowCurrency(t, accountsById);
    if (currency !== 'CAD') {
      result.otherCurrencies.push({ id: t.id, date: t.date, businessId, currency, amountCents: t.amountCents });
      continue;
    }
    const category = t.categoryId ? categoriesById.get(t.categoryId) : undefined;
    if (t.transferId || category?.group === 'transfer') continue;
    const line = category?.group === 'business' ? category.t2125 : undefined;
    if (!category || !line) {
      result.unfiled.push({ id: t.id, date: t.date, businessId });
      continue;
    }
    const treatment = hstTreatment(category);
    const kind = line.kind === 'income' ? 'sale' : line.kind;
    const gross = kind === 'sale' ? t.amountCents : -t.amountCents;
    const row: RowHst = {
      id: t.id,
      date: t.date,
      businessId,
      kind,
      treatment,
      grossCents: gross,
      taxCents: 0,
      itcCents: 0,
      itcNotClaimedCents: 0,
      quickCents: 0,
      quickCreditCents: 0,
      taxFrom: null,
      offT2125Cents: 0,
    };
    if (treatment === 'taxable') {
      if (kind === 'sale') {
        row.taxCents = hstIn(gross);
        if (quick) row.quickCents = share(gross, quickPermille, 1000);
      } else {
        const receipt = t.receiptId && !partOf(t.id) ? receipts.get(t.receiptId) : undefined;
        // A receipt in another currency, or with more tax than the purchase, isn't this row's HST.
        const fromReceipt =
          receipt?.taxCents != null && receipt.taxCents >= 0 && receipt.taxCents <= Math.abs(gross) && (!receipt.currency || receipt.currency === 'CAD');
        // Software billed from abroad with no receipt: no HST estimated, so no ITC (isForeignSoftware).
        const foreign = !fromReceipt && line.line === LICENCES_LINE && isForeignSoftware(t.description);
        row.taxCents = fromReceipt ? (gross < 0 ? -receipt.taxCents! || 0 : receipt.taxCents!) : foreign ? 0 : hstIn(gross);
        row.taxFrom = fromReceipt ? 'receipt' : foreign ? 'foreign' : 'estimate';
        // The ITC on meals and entertainment is limited to 50%, as the deduction is (ETA s. 236).
        const itc = !quick || kind === 'capital' ? share(row.taxCents, line.deductiblePercent ?? 100, 100) : 0;
        // Claiming only from receipts read, an estimate is noted as not claimed, and the purchase is counted
        // with its HST, as a cost.
        if (receiptsOnly && row.taxFrom === 'estimate') row.itcNotClaimedCents = itc;
        else row.itcCents = itc;
      }
    }
    rows.push(row);
  }

  for (const businessId of onInvoices) {
    const found = invoicesIn(invoices, businessId, `${year}-01-01`, `${year}-12-31`);
    for (const i of found.counted) {
      if (!registeredOn(registration, i.issueDate)) continue;
      // Quick Method: the flat rate is on the HST-included total, as for a deposit. A zero-rated sale has none.
      const treatment: HstTreatment = i.taxCents > 0 ? 'taxable' : 'zero-rated';
      rows.push({
        id: invoiceRowId(i),
        date: i.issueDate,
        businessId,
        kind: 'sale',
        treatment,
        grossCents: i.totalCents,
        taxCents: i.taxCents,
        itcCents: 0,
        itcNotClaimedCents: 0,
        quickCents: quick && treatment === 'taxable' ? share(i.totalCents, quickPermille, 1000) : 0,
        quickCreditCents: 0,
        taxFrom: 'invoice',
        offT2125Cents: 0,
      });
    }
    for (const i of invoices) {
      if (i.businessId !== businessId || i.status === 'void' || i.currency === 'CAD' || i.issueDate.slice(0, 4) !== year || !registeredOn(registration, i.issueDate)) continue;
      result.otherCurrencyInvoices.push({ id: invoiceRowId(i), date: i.issueDate, businessId, currency: i.currency, totalCents: i.totalCents });
    }
    const notes = creditNotesIn(creditNotes, invoices, businessId, `${year}-01-01`, `${year}-12-31`, basis.from.get(businessId)!);
    for (const { note, invoice } of notes.counted) {
      if (!registeredOn(registration, note.issueDate) || !registeredOn(registration, invoice.issueDate)) continue;
      const treatment: HstTreatment = note.taxCents > 0 ? 'taxable' : 'zero-rated';
      rows.push({
        id: creditNoteRowId(note),
        date: note.issueDate,
        businessId,
        kind: 'sale',
        treatment,
        grossCents: -note.totalCents,
        taxCents: -note.taxCents || 0,
        itcCents: 0,
        itcNotClaimedCents: 0,
        quickCents: quick && treatment === 'taxable' ? share(-note.totalCents, quickPermille, 1000) : 0,
        quickCreditCents: 0,
        taxFrom: 'credit-note',
        offT2125Cents: 0,
      });
    }
  }

  rows.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const credits = quick ? quickCredits(rows) : null;
  for (const row of rows) {
    if (credits) row.quickCreditCents = credits.get(row.id) ?? 0;
    // Quick Method sales are reported with their HST, less what's remitted on them (see summarizeBusiness).
    row.offT2125Cents = row.kind !== 'sale' ? row.itcCents : quick ? row.quickCents - row.quickCreditCents : row.taxCents;
    result.byId.set(row.id, row);
  }
  return result;
}

/**
 * The Quick Method's 1% credit each taxable sale in `rows` (a year's, in date order) earns, by row ID. It goes to
 * the year's first $30,000 of eligible sales, all businesses together, earliest first, so a row earns the same part
 * of it whether the return is yearly or by quarter. A refund gives back what its sale earned when it brings the
 * total back under the limit.
 */
function quickCredits(rows: RowHst[]): Map<string, number> {
  const credits = new Map<string, number>();
  let eligible = 0;
  const capped = (cents: number) => Math.min(Math.max(cents, 0), QUICK_CREDIT_LIMIT_CENTS);
  for (const row of rows) {
    if (row.kind !== 'sale' || row.treatment !== 'taxable') continue;
    const within = capped(eligible + row.grossCents) - capped(eligible);
    eligible += row.grossCents;
    credits.set(row.id, share(within, QUICK_CREDIT_PERCENT, 100));
  }
  return credits;
}

/**
 * The GST/HST return's (GST34) lines, as we understand the form; check them against the current one:
 * 101 sales and other revenue (regular method: without the HST; Quick Method: we believe with it),
 * 103 GST/HST collected (Quick Method: the remittance at the flat rate less the 1% credit, which we
 * believe RC4058's worksheet takes off before line 103), 106 ITCs, and 109 net tax (103 less 106, with no
 * adjustments on 104 or 107). Positive net tax is owed; negative is a refund.
 */
export interface HstLines {
  line101Cents: number;
  line103Cents: number;
  line106Cents: number;
  line109Cents: number;
  /** Regular method: the HST in taxable sales. Quick Method: the remittance at the flat rate, before the credit. */
  collectedCents: number;
  /** Quick Method: the 1% credit taken off. */
  quickCreditCents: number;
  /** Taxable purchases whose claimed tax came from a read receipt, and those estimated at 13/113 (Quick Method: capital ones only). */
  fromReceipts: number;
  estimated: number;
  /** Line 106 split by where it came from: receipts read, and estimates (none when claiming only from receipts). They add up to it. */
  itcFromReceiptsCents: number;
  itcEstimatedCents: number;
  /** Claiming only from receipts read: the estimated ITCs left out, on `estimated` purchases. */
  itcNotClaimedCents: number;
  /** Purchases of software billed from abroad with no receipt read: no HST estimated, so no ITC (isForeignSoftware). */
  foreignSoftware: number;
  /** Sales from invoices (an 'invoices' business's), whose tax is the invoice's own. */
  invoices: number;
  /**
   * Credit notes on those invoices dated in the period, and what they take off line 103 (positive): lines 101 and
   * 103 have them already. Regular method: their tax. Quick Method: the remittance on them at the flat rate less
   * their part of the 1% credit, and any change to the credit the period's later sales earn, as a note can bring
   * the year's sales back under the credit's $30,000: line 103 with the year's notes less line 103 without them.
   */
  creditNotes: number;
  creditNotesLine103Cents: number;
}

export interface HstReturn extends HstLines {
  period: HstPeriod;
  method: 'regular' | 'quick';
  /** Each business's share, in the order of `businesses`: they add up to the return's lines. */
  byBusiness: (HstLines & { businessId: string })[];
  /** Left out: the businesses' rows in non-CAD accounts, by currency, and their rows not filed on a T2125 line. */
  otherCurrencies: { currency: Currency; count: number; inCents: number; outCents: number }[];
  /** Left out too: the 'invoices' businesses' invoices in another currency, by currency. */
  otherCurrencyInvoices: { currency: Currency; count: number; totalCents: number }[];
  unfiledCount: number;
  /** Left out: sales deposits that may pay invoices, not confirmed yet (HstRows.unconfirmed). */
  unconfirmed: { count: number; cents: number };
  /** When registration took effect inside the period: rows before that day aren't counted. */
  registeredFrom: string | null;
}

const noLines = (): HstLines => ({
  line101Cents: 0,
  line103Cents: 0,
  line106Cents: 0,
  line109Cents: 0,
  collectedCents: 0,
  quickCreditCents: 0,
  fromReceipts: 0,
  estimated: 0,
  itcFromReceiptsCents: 0,
  itcEstimatedCents: 0,
  itcNotClaimedCents: 0,
  foreignSoftware: 0,
  invoices: 0,
  creditNotes: 0,
  creditNotesLine103Cents: 0,
});

/** `creditsWithoutNotes`: Quick Method, with credit notes in the year, the 1% credit each sale would earn without them. */
function addRow(lines: HstLines, row: RowHst, quick: boolean, creditsWithoutNotes: Map<string, number> | null) {
  if (row.kind === 'sale') {
    lines.line101Cents += quick ? row.grossCents : row.grossCents - row.taxCents;
    lines.collectedCents += quick ? row.quickCents : row.taxCents;
    lines.quickCreditCents += row.quickCreditCents;
    if (row.taxFrom === 'invoice') lines.invoices++;
    if (row.taxFrom === 'credit-note') {
      lines.creditNotes++;
      lines.creditNotesLine103Cents -= quick ? row.quickCents - row.quickCreditCents : row.taxCents;
    } else if (creditsWithoutNotes) {
      // A note can bring the year's sales back under the credit's limit, so a later sale earns more of it.
      lines.creditNotesLine103Cents += row.quickCreditCents - (creditsWithoutNotes.get(row.id) ?? 0);
    }
  } else {
    lines.line106Cents += row.itcCents;
    // Quick Method: only capital purchases' tax is claimed, so only theirs matters.
    if (quick && row.kind !== 'capital') return;
    if (row.taxFrom === 'receipt') {
      lines.fromReceipts++;
      lines.itcFromReceiptsCents += row.itcCents;
    } else if (row.taxFrom === 'estimate') {
      lines.estimated++;
      lines.itcEstimatedCents += row.itcCents;
      lines.itcNotClaimedCents += row.itcNotClaimedCents;
    } else if (row.taxFrom === 'foreign') lines.foreignSoftware++;
  }
}

function finish(lines: HstLines) {
  lines.line103Cents = lines.collectedCents - lines.quickCreditCents;
  lines.line109Cents = lines.line103Cents - lines.line106Cents;
}

/** The user's one GST/HST return for a period, from hstRows for the period's year, with each business's share. */
export function hstReturn(hst: HstRows, registration: HstRegistration | undefined, period: HstPeriod, businesses: Pick<Business, 'id'>[]): HstReturn {
  const within = (r: { date: string }) => r.date >= period.from && r.date <= period.to;
  const quick = registration?.method === 'quick';
  const from = registration?.registeredFrom;
  const shares = new Map(businesses.map((b) => [b.id, { businessId: b.id, ...noLines() }]));
  const r: HstReturn = {
    ...noLines(),
    period,
    method: quick ? 'quick' : 'regular',
    byBusiness: [],
    otherCurrencies: [],
    otherCurrencyInvoices: [],
    unfiledCount: hst.unfiled.filter(within).length,
    unconfirmed: hst.unconfirmed.filter(within).reduce((u, d) => ({ count: u.count + 1, cents: u.cents + d.amountCents }), { count: 0, cents: 0 }),
    registeredFrom: from && from > period.from && from <= period.to ? from : null,
  };
  const notes = quick && hst.rows.some((row) => row.taxFrom === 'credit-note');
  const creditsWithoutNotes = notes ? quickCredits(hst.rows.filter((row) => row.taxFrom !== 'credit-note')) : null;
  for (const row of hst.rows.filter(within)) {
    addRow(r, row, quick, creditsWithoutNotes);
    const own = shares.get(row.businessId);
    if (own) addRow(own, row, quick, creditsWithoutNotes);
  }
  finish(r);
  r.byBusiness = [...shares.values()];
  r.byBusiness.forEach(finish);
  const other = new Map<Currency, HstReturn['otherCurrencies'][number]>();
  for (const row of hst.otherCurrencies.filter(within)) {
    const total = other.get(row.currency) ?? { currency: row.currency, count: 0, inCents: 0, outCents: 0 };
    total.count++;
    if (row.amountCents > 0) total.inCents += row.amountCents;
    else total.outCents -= row.amountCents;
    other.set(row.currency, total);
  }
  r.otherCurrencies = [...other.values()].sort((a, b) => a.currency.localeCompare(b.currency));
  const otherInvoices = new Map<Currency, HstReturn['otherCurrencyInvoices'][number]>();
  for (const i of hst.otherCurrencyInvoices.filter(within)) {
    const total = otherInvoices.get(i.currency) ?? { currency: i.currency, count: 0, totalCents: 0 };
    total.count++;
    total.totalCents += i.totalCents;
    otherInvoices.set(i.currency, total);
  }
  r.otherCurrencyInvoices = [...otherInvoices.values()].sort((a, b) => a.currency.localeCompare(b.currency));
  return r;
}

export interface SmallSupplier {
  /** Taxable sales (zero-rated too; any HST charged left out) of all the user's businesses, by calendar quarter "YYYY-Qn". */
  quarters: { quarter: string; cents: number }[];
  /** The four quarters ending with the latest one counted: today's, or the year's last. */
  latest: { from: string; to: string; cents: number };
  /** Of the runs of four quarters ending in the year, the one with the most. */
  highest: { from: string; to: string; cents: number };
  /** The first quarter that was over the limit on its own. */
  quarterOver: string | null;
  status: 'under' | 'approaching' | 'over';
}

/**
 * The small-supplier test for the year, across ALL the user's businesses: registration is the person's,
 * so a sole proprietor's businesses count together. Their taxable sales in CAD accounts (no FX conversion
 * yet) by calendar quarter, over each run of four ending in `year` (up to today's quarter). A sale made
 * while registered counts without its HST. `transactions` should run from April 1 of the year before (the
 * first run starts there), with split rows as their parts. A business on the 'invoices' basis counts its
 * `invoices` instead (not void, in CAD; their totals, as no HST is charged before registering), on their
 * issue dates, and not the deposits that pay them (`payments` say which invoice a deposit pays) or may pay
 * them, not confirmed yet (withUnconfirmedPayments): in the quarters from its switch on, as a run of four can
 * start before it, where its deposits count. Its `creditNotes` on those invoices come off in the quarter of their
 * own date, as their invoice was counted (at the subtotal while registered on both days, else the total).
 */
export function smallSupplier(
  transactions: Transaction[],
  categories: Category[],
  accountsById: Map<string, Pick<Account, 'businessId' | 'currency'>>,
  businesses: Pick<Business, 'id' | 'revenueBasis' | 'revenueBasisFrom'>[],
  registration: HstRegistration | undefined,
  year: string,
  today: string,
  invoices: Invoice[] = [],
  payments: InvoicePayment[] = [],
  creditNotes: CreditNote[] = []
): SmallSupplier {
  const categoriesById = new Map(categories.map((c) => [c.id, c]));
  const last = today.slice(0, 4) === year ? quarterOf(today) : `${year}-Q4`;
  const keys: string[] = [];
  for (let y = Number(year) - 1; y <= Number(year); y++) {
    for (let q = 1; q <= 4; q++) {
      const key = `${y}-Q${q}`;
      if (key >= `${Number(year) - 1}-Q2` && key <= last) keys.push(key);
    }
  }
  const totals = new Map(keys.map((k) => [k, 0]));
  const basis = withUnconfirmedPayments(invoiceBasis(businesses, invoices, payments), { transactions, categories, accountsById, businesses, invoices, payments, creditNotes });
  const onInvoices = invoiceBasisIds(basis, year);

  for (const t of transactions) {
    const quarter = quarterOf(t.date);
    if (!totals.has(quarter) || t.transferId || rowCurrency(t, accountsById) !== 'CAD') continue;
    const category = t.categoryId ? categoriesById.get(t.categoryId) : undefined;
    const businessId = businessOf(t, accountsById, businesses);
    if (!businessId || category?.group !== 'business' || category.t2125?.kind !== 'income') continue;
    if (isInvoicePayment(basis, t, businessId) || isUnconfirmedPayment(basis, t, businessId)) continue;
    const treatment = hstTreatment(category);
    if (treatment === 'exempt') continue;
    const tax = treatment === 'taxable' && registeredOn(registration, t.date) ? hstIn(t.amountCents) : 0;
    totals.set(quarter, totals.get(quarter)! + t.amountCents - tax);
  }
  for (const businessId of onInvoices) {
    const from = [`${Number(year) - 1}-04-01`, basis.from.get(businessId)!].sort()[1];
    for (const i of invoicesIn(invoices, businessId, from, `${year}-12-31`).counted) {
      const quarter = quarterOf(i.issueDate);
      if (!totals.has(quarter)) continue;
      // Without any HST charged: an invoice issued while registered counts at its subtotal.
      totals.set(quarter, totals.get(quarter)! + (registeredOn(registration, i.issueDate) ? i.subtotalCents : i.totalCents));
    }
    for (const { note, invoice } of creditNotesIn(creditNotes, invoices, businessId, from, `${year}-12-31`, basis.from.get(businessId)!).counted) {
      const quarter = quarterOf(note.issueDate);
      if (!totals.has(quarter)) continue;
      const taxed = registeredOn(registration, note.issueDate) && registeredOn(registration, invoice.issueDate);
      totals.set(quarter, totals.get(quarter)! - (taxed ? note.subtotalCents : note.totalCents));
    }
  }

  const quarters = keys.map((quarter) => ({ quarter, cents: totals.get(quarter)! }));
  // Runs of four ending in the year; a year with no quarter yet (in the future) has none.
  const runs = quarters.flatMap((q, i) =>
    i >= 3 && q.quarter.startsWith(year) ? [{ from: quarters[i - 3].quarter, to: q.quarter, cents: quarters.slice(i - 3, i + 1).reduce((s, x) => s + x.cents, 0) }] : []
  );
  const none = { from: `${year}-Q1`, to: `${year}-Q1`, cents: 0 };
  const latest = runs[runs.length - 1] ?? none;
  const highest = runs.reduce((a, b) => (b.cents > a.cents ? b : a), latest);
  const quarterOver = quarters.find((q) => q.quarter.startsWith(year) && q.cents > SMALL_SUPPLIER_LIMIT_CENTS)?.quarter ?? null;
  const status =
    quarterOver || highest.cents > SMALL_SUPPLIER_LIMIT_CENTS ? 'over' : highest.cents > SMALL_SUPPLIER_APPROACHING_CENTS ? 'approaching' : 'under';
  return { quarters, latest, highest, quarterOver, status };
}
