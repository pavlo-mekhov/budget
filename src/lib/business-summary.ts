import { businessOf } from './business';
import type { HstRows } from './hst';
import { rowCurrency } from './mirrors';
import {
  creditNoteRowId,
  creditNotesIn,
  INVOICE_SALES_LINE,
  invoiceBasis,
  invoiceBasisIds,
  invoiceRowId,
  invoicesIn,
  isInvoicePayment,
  isUnconfirmedPayment,
  withUnconfirmedPayments,
} from './revenue-basis';
import { rowIdOf } from './splits';
import type { Account, Business, Category, CreditNote, Currency, Invoice, InvoicePayment, RevenueBasis, T2125Line, Transaction } from './types';

/**
 * A business's year on its revenue basis (revenue-basis.ts). Cash: money counted on the day it moved.
 * Invoices: its sales are its invoices, on their issue dates, and the deposits that pay them aren't counted
 * again; everything else (expenses, other income) is still counted on the day it moved. Amounts include any
 * GST/HST collected or paid, unless the HST is passed (hstRows, while the user is registered): then each row
 * and invoice from the day registration took effect is counted without it.
 */

/**
 * Business expenses on these T2125 lines (office expenses, supplies, other expenses) of this much or more are
 * listed as "Capital or expense?": a purchase that lasts more than a year (a computer, furniture, a tool) is
 * capital, claimed as CCA over the years, not an expense. Imports on a business account file Shopping on
 * Office expenses (PERSONAL_TO_BUSINESS), so a laptop lands there. $500 is our own line, not the CRA's: as
 * we understand it there's no dollar threshold, only whether it lasts. Check with an accountant.
 */
export const CAPITAL_CHECK_LINES: readonly string[] = ['8810', '8811', '9270'];
export const CAPITAL_CHECK_FROM_CENTS = 50000;

export interface LineTotal {
  line: string;
  kind: T2125Line['kind'];
  /** The categories filed on this line, by name. */
  names: string[];
  /** Money on the line: income in, or expenses out (refunds subtract). */
  amountCents: number;
  /** The part that's deductible (meals: 50%). Same as amountCents for income and capital. */
  deductibleCents: number;
  count: number;
}

export interface BusinessSummary {
  revenueCents: number;
  /** Expenses paid, in full. */
  expensesCents: number;
  /** Expenses as deducted: meals and entertainment at 50%. */
  deductibleCents: number;
  /** Revenue less deductible expenses. Capital purchases aren't deducted: they're claimed as CCA. */
  netIncomeCents: number;
  /** Equipment and vehicles bought (line 9936 starts from these). */
  capitalCents: number;
  /** By T2125 line number. */
  lines: LineTotal[];
  /** Owner's money put into the business, and taken out (draws). Neither is income or an expense. */
  contributionsCents: number;
  drawsCents: number;
  /** `months` ("YYYY-MM", sorted) holds the ones with any, so the Transactions tab can open on the first. */
  uncategorized: { count: number; inCents: number; outCents: number; months: string[] };
  /** Rows on a business category with no T2125 line (one the user made): not counted, as there's no line to file them on. */
  noLine: { names: string[]; count: number; inCents: number; outCents: number };
  /** The business's rows in non-CAD accounts, by currency: not counted, as there's no FX conversion yet. */
  otherCurrencies: { currency: Currency; count: number; inCents: number; outCents: number }[];
  /** The business's rows still on personal categories (from before its account was the business's): to re-file. */
  onPersonalCategories: Transaction[];
  /** Revenue and deductible expenses by month, "YYYY-MM". */
  months: { month: string; revenueCents: number; deductibleCents: number }[];
  /** With `hst`: what came off revenue (the HST collected, or the Quick Method's remittance) and off costs (the ITCs). */
  hstOffRevenueCents: number;
  hstOffCostsCents: number;
  basis: RevenueBasis;
  /**
   * 'invoices' basis: the year's invoices counted as revenue (not void, in CAD), on line 8000 as "Invoices":
   * what they add to revenue (without the HST when registered), their tax and their totals. The void ones and
   * those in other currencies aren't counted. Null on the cash basis.
   */
  invoices: {
    list: Invoice[];
    revenueCents: number;
    taxCents: number;
    totalCents: number;
    voidCount: number;
    otherCurrencies: { currency: Currency; count: number; totalCents: number }[];
    /**
     * The year's credit notes that come off revenue (creditNotesIn), on line 8000 as "Credit notes", each on its own
     * date whatever its invoice's: what they take off revenue (their subtotal when registered on both days, else
     * their total, as their invoice was counted), their tax and their totals, all positive.
     */
    credits: { list: CreditNote[]; revenueCents: number; taxCents: number; totalCents: number };
  } | null;
  /** 'invoices' basis: the deposits in CAD accounts that pay invoices (isInvoicePayment), left out as their invoices are the revenue. */
  invoicePayments: { count: number; cents: number };
  /**
   * 'invoices' basis: deposits on the sales line (8000) not tied to an invoice and fitting none that's open
   * (not `unconfirmed`), which are counted as revenue as they land: sales not invoiced, or a payment the
   * Invoices screen can't match (a part payment not recorded yet), which would then be counted twice. Not the
   * ones the user said aren't invoice payments. A year before the switch is on the cash basis, so has none.
   */
  unmatchedSales: { count: number; cents: number };
  /**
   * 'invoices' basis: deposits on the sales line that may pay invoices, not confirmed yet
   * (withUnconfirmedPayments): left out of revenue, as their invoices count, until the user confirms or turns
   * them down on the Invoices screen. `list` is the rows, in date order.
   */
  unconfirmed: { count: number; cents: number; list: Transaction[] };
  /**
   * 'invoices' basis, once the business has credit notes: money out on the sales line (8000), counted as it goes
   * out, as before. If one is money back for a credit note, the note has already taken it off revenue, so it's
   * counted twice: listed to check. `list` is the rows, in date order.
   */
  salesRefunds: { count: number; cents: number; list: Transaction[] };
  /**
   * Expenses that may be capital (CAPITAL_CHECK_LINES, from CAPITAL_CHECK_FROM_CENTS), not dismissed: still
   * counted as expenses until the user moves them to a capital category. A split row's parts each on its own.
   */
  capitalChecks: Transaction[];
}

/**
 * What a business's row is, if it's a transfer (linked, or on a transfer category): money between the business and
 * its owner, put in ('contribution', money in) or taken out ('draw', money out), or 'internal', between the
 * business's own accounts (paying its card). Null when it isn't a transfer. Neither kind is income or an expense.
 * summarizeBusiness and ownerMoneyAllTime (owner-money.ts) both ask this, so a year's figures and the all-time
 * ones agree. `byId` holds the rows loaded, where the other side of a linked transfer is looked up (all time has
 * every row, so it also finds a side dated further away than a year's margin, which the year counts as inside the
 * business, below); `owner` says whose a row is (businessOf).
 *
 * Linked: the other side says whose it is. Unlinked: a card payment stays inside the business; other transfers are
 * the owner's, as the business's money only moves between its own accounts or to them. Linked with the other side
 * not here (its date edited beyond MAX_TRANSFER_DAYS): counted as inside the business. Draws and contributions
 * aren't income or expenses, so leaving one out changes no tax line, while guessing "the owner's" would show a
 * transfer between its own accounts as a draw. With the other side not here, a side that says whose it is
 * (transferOwner: shared businesses, where a member may not see the owner's side) is taken at its word. The other
 * side itself, when here, wins: changing whose a row is ("Belongs to") doesn't update its partner's transferOwner.
 */
export function ownerTransfer(
  t: Transaction,
  category: Pick<Category, 'id' | 'group'> | undefined,
  byId: Map<string, Transaction>,
  owner: (t: Transaction) => string | null,
  businessId: string
): 'contribution' | 'draw' | 'internal' | null {
  if (!t.transferId && category?.group !== 'transfer') return null;
  const other = t.transferId ? byId.get(t.transferId) : undefined;
  const internal = t.transferId
    ? other
      ? owner(other) === businessId
      : t.transferOwner === undefined || t.transferOwner === businessId
    : category?.id === 'cc-payment';
  if (internal) return 'internal';
  return t.amountCents > 0 ? 'contribution' : 'draw';
}

/**
 * Sum the business's transactions dated in `year`, in CAD accounts (the rest are listed in otherCurrencies).
 * A transfer between the business and the owner is a contribution or a draw; one between two of the
 * business's own accounts (paying its card) is neither. A linked row is a transfer whatever its category (a
 * side outside a savings account keeps its savings one). `transactions` should cover the year and
 * MAX_TRANSFER_DAYS either side of it: the other side of a linked transfer is looked up among them.
 *
 * With `hst` (hstRows for the year: every business's rows while the user is registered), the business's
 * amounts leave out the GST/HST: regular method, a sale less the HST in it and a purchase less the ITC claimed (meals: the half of their
 * tax that isn't claimed stays in their cost, and half of that is deducted). Quick Method, as best we read
 * the CRA's T4002 guide (check with an accountant): sales are reported with their HST, less what's remitted
 * on them, which leaves the 1% credit and the flat rate's margin in income; expenses keep their HST, as no
 * ITC is claimed on them, and a capital purchase is counted less its ITC (its capital cost for CCA).
 *
 * On the 'invoices' basis (the business's revenueBasis, from the year in its revenueBasisFrom on), `invoices`
 * are the synced ones (any business's; the business's own are picked out): see BusinessSummary.invoices.
 * `payments` are the ones recorded on them, which say which invoice a matched deposit pays (isInvoicePayment).
 * A sales deposit that may pay one and isn't confirmed yet is held out too, and listed in `unconfirmed`
 * (withUnconfirmedPayments). Without `hst`, or issued before
 * registration took effect, an invoice counts at its total, as no HST was charged; with it, at its subtotal
 * (Quick Method: its total less what's remitted on it, as for a deposit). `creditNotes` are the synced ones: an
 * issued one against a counted invoice comes off revenue on its own date, the same way (see
 * BusinessSummary.invoices.credits). On the cash basis they change nothing: no money moves with one.
 */
export function summarizeBusiness(
  transactions: Transaction[],
  categories: Category[],
  accountsById: Map<string, Pick<Account, 'businessId' | 'currency'>>,
  businesses: Pick<Business, 'id' | 'revenueBasis' | 'revenueBasisFrom'>[],
  businessId: string,
  year: string,
  options: {
    hst?: HstRows;
    invoices?: Invoice[];
    payments?: InvoicePayment[];
    creditNotes?: CreditNote[];
    /** Rows the user said are expenses, not capital (Profile.dismissedCapitalChecks), by stored row ID. */
    dismissedCapitalChecks?: string[];
  } = {}
): BusinessSummary {
  const basis = withUnconfirmedPayments(invoiceBasis(businesses, options.invoices, options.payments), {
    transactions,
    categories,
    accountsById,
    businesses,
    invoices: options.invoices ?? [],
    payments: options.payments ?? [],
    creditNotes: options.creditNotes,
  });
  const notCapital = new Set(options.dismissedCapitalChecks ?? []);
  const categoriesById = new Map(categories.map((c) => [c.id, c]));
  const byId = new Map(transactions.map((t) => [t.id, t]));
  const owner = (t: Transaction) => businessOf(t, accountsById, businesses);
  const lines = new Map<string, LineTotal>();
  const months = new Map<string, { month: string; revenueCents: number; deductibleCents: number }>();
  const otherCurrencies = new Map<Currency, BusinessSummary['otherCurrencies'][number]>();
  const s: BusinessSummary = {
    revenueCents: 0,
    expensesCents: 0,
    deductibleCents: 0,
    netIncomeCents: 0,
    capitalCents: 0,
    lines: [],
    contributionsCents: 0,
    drawsCents: 0,
    uncategorized: { count: 0, inCents: 0, outCents: 0, months: [] },
    noLine: { names: [], count: 0, inCents: 0, outCents: 0 },
    otherCurrencies: [],
    onPersonalCategories: [],
    months: [],
    hstOffRevenueCents: 0,
    hstOffCostsCents: 0,
    basis: invoiceBasisIds(basis, year).has(businessId) ? 'invoices' : 'cash',
    invoices: null,
    invoicePayments: { count: 0, cents: 0 },
    unmatchedSales: { count: 0, cents: 0 },
    unconfirmed: { count: 0, cents: 0, list: [] },
    salesRefunds: { count: 0, cents: 0, list: [] },
    capitalChecks: [],
  };
  const onInvoices = s.basis === 'invoices';
  const hasCredits = onInvoices && (options.creditNotes ?? []).some((c) => c.businessId === businessId && c.status !== 'void');

  const addLine = (line: T2125Line, name: string, amount: number, deductible: number) => {
    const total = lines.get(line.line) ?? { line: line.line, kind: line.kind, names: [], amountCents: 0, deductibleCents: 0, count: 0 };
    if (!total.names.includes(name)) total.names.push(name);
    total.amountCents += amount;
    total.deductibleCents += deductible;
    total.count++;
    lines.set(line.line, total);
  };
  const monthOf = (date: string) => {
    const month = months.get(date.slice(0, 7)) ?? { month: date.slice(0, 7), revenueCents: 0, deductibleCents: 0 };
    months.set(month.month, month);
    return month;
  };

  for (const t of transactions) {
    if (t.date.slice(0, 4) !== year || owner(t) !== businessId) continue;
    const currency = rowCurrency(t, accountsById);
    // Money for invoices, whatever its category: the invoices are the revenue. One in another currency is
    // left out without a word, as its invoice (in that currency too) is the one listed as not counted.
    if (isInvoicePayment(basis, t, businessId)) {
      if (currency === 'CAD') {
        s.invoicePayments.count++;
        s.invoicePayments.cents += t.amountCents;
      }
      continue;
    }
    // Maybe money for an invoice, not confirmed yet: held out, as the invoice counts (always in CAD).
    if (isUnconfirmedPayment(basis, t, businessId)) {
      s.unconfirmed.count++;
      s.unconfirmed.cents += t.amountCents;
      s.unconfirmed.list.push(t);
      continue;
    }
    if (currency !== 'CAD') {
      const total = otherCurrencies.get(currency) ?? { currency, count: 0, inCents: 0, outCents: 0 };
      total.count++;
      if (t.amountCents > 0) total.inCents += t.amountCents;
      else total.outCents -= t.amountCents;
      otherCurrencies.set(currency, total);
      continue;
    }
    const category = t.categoryId ? categoriesById.get(t.categoryId) : undefined;
    const transfer = ownerTransfer(t, category, byId, owner, businessId);
    if (transfer) {
      if (transfer === 'contribution') s.contributionsCents += t.amountCents;
      else if (transfer === 'draw') s.drawsCents -= t.amountCents;
      continue;
    }
    if (!category) {
      s.uncategorized.count++;
      if (t.amountCents > 0) s.uncategorized.inCents += t.amountCents;
      else s.uncategorized.outCents -= t.amountCents;
      if (!s.uncategorized.months.includes(t.date.slice(0, 7))) s.uncategorized.months.push(t.date.slice(0, 7));
      continue;
    }
    if (category.group !== 'business') {
      s.onPersonalCategories.push(t);
      continue;
    }
    const line = category.t2125;
    if (!line) {
      // Guessing a line would turn income on it into a negative expense, or the reverse.
      if (!s.noLine.names.includes(category.name)) s.noLine.names.push(category.name);
      s.noLine.count++;
      if (t.amountCents > 0) s.noLine.inCents += t.amountCents;
      else s.noLine.outCents -= t.amountCents;
      continue;
    }
    const off = options.hst?.byId.get(t.id)?.offT2125Cents ?? 0;
    if (line.kind === 'income') s.hstOffRevenueCents += off;
    else s.hstOffCostsCents += off;
    const amount = (line.kind === 'income' ? t.amountCents : -t.amountCents) - off;
    const deductible = line.kind === 'expense' ? Math.round((amount * (line.deductiblePercent ?? 100)) / 100) : amount;
    addLine(line, category.name, amount, deductible);
    if (line.kind === 'expense' && CAPITAL_CHECK_LINES.includes(line.line) && -t.amountCents >= CAPITAL_CHECK_FROM_CENTS && !notCapital.has(rowIdOf(t.id))) {
      s.capitalChecks.push(t);
    }
    // A deposit tied to an invoice from before the switch counts here, rightly, and isn't unmatched.
    if (onInvoices && line.line === INVOICE_SALES_LINE && t.amountCents > 0 && !t.notInvoicePayment && !t.invoicePaymentIds?.length && !t.invoiceIds?.length) {
      s.unmatchedSales.count++;
      s.unmatchedSales.cents += t.amountCents;
    }
    if (onInvoices && hasCredits && line.line === INVOICE_SALES_LINE && t.amountCents < 0) {
      s.salesRefunds.count++;
      s.salesRefunds.cents -= t.amountCents;
      s.salesRefunds.list.push(t);
    }

    const month = monthOf(t.date);
    if (line.kind === 'income') {
      s.revenueCents += amount;
      month.revenueCents += amount;
    } else if (line.kind === 'expense') {
      s.expensesCents += amount;
      s.deductibleCents += deductible;
      month.deductibleCents += deductible;
    } else {
      s.capitalCents += amount;
    }
  }

  if (onInvoices) {
    const found = invoicesIn(options.invoices ?? [], businessId, `${year}-01-01`, `${year}-12-31`);
    const invoices: NonNullable<BusinessSummary['invoices']> = {
      list: found.counted,
      revenueCents: 0,
      taxCents: 0,
      totalCents: 0,
      voidCount: found.void.length,
      otherCurrencies: found.otherCurrencies,
      credits: { list: [], revenueCents: 0, taxCents: 0, totalCents: 0 },
    };
    for (const i of found.counted) {
      // hstRows has it while registered on its date: regular method, its total less its own tax (its
      // subtotal, as the webhook checks they add up); Quick Method, less the remittance on it.
      const off = options.hst?.byId.get(invoiceRowId(i))?.offT2125Cents ?? 0;
      const amount = i.totalCents - off;
      s.hstOffRevenueCents += off;
      addLine({ line: INVOICE_SALES_LINE, kind: 'income' }, 'Invoices', amount, amount);
      s.revenueCents += amount;
      monthOf(i.issueDate).revenueCents += amount;
      invoices.revenueCents += amount;
      invoices.taxCents += i.taxCents;
      invoices.totalCents += i.totalCents;
    }
    // Credit notes, on their own dates: hstRows has one while registered on its date and its invoice's, with its own
    // tax negative, so it comes off as its invoice was counted (at its subtotal, or its total).
    const notes = creditNotesIn(options.creditNotes ?? [], options.invoices ?? [], businessId, `${year}-01-01`, `${year}-12-31`, basis.from.get(businessId)!);
    for (const { note } of notes.counted) {
      const off = options.hst?.byId.get(creditNoteRowId(note))?.offT2125Cents ?? 0;
      const amount = -note.totalCents - off;
      s.hstOffRevenueCents += off;
      addLine({ line: INVOICE_SALES_LINE, kind: 'income' }, 'Credit notes', amount, amount);
      s.revenueCents += amount;
      monthOf(note.issueDate).revenueCents += amount;
      invoices.credits.list.push(note);
      invoices.credits.revenueCents -= amount;
      invoices.credits.taxCents += note.taxCents;
      invoices.credits.totalCents += note.totalCents;
    }
    s.invoices = invoices;
  }

  s.netIncomeCents = s.revenueCents - s.deductibleCents;
  s.lines = [...lines.values()].sort((a, b) => a.line.localeCompare(b.line));
  s.months = [...months.values()].sort((a, b) => a.month.localeCompare(b.month));
  s.uncategorized.months.sort();
  s.unconfirmed.list.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  s.salesRefunds.list.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  s.capitalChecks.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  s.otherCurrencies = [...otherCurrencies.values()].sort((a, b) => a.currency.localeCompare(b.currency));
  return s;
}
