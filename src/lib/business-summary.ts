import { businessOf } from './business';
import type { HstRows } from './hst';
import type { Account, Business, Category, Currency, T2125Line, Transaction } from './types';

/**
 * A business's year, cash basis: money counted on the day it moved, as a sole proprietor reports it until
 * invoices are synced. Amounts include any GST/HST collected or paid, unless the HST is passed (hstRows,
 * while the user is registered): then each row from the day registration took effect is counted without it.
 */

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
 */
export function summarizeBusiness(
  transactions: Transaction[],
  categories: Category[],
  accountsById: Map<string, Pick<Account, 'businessId' | 'currency'>>,
  businesses: Pick<Business, 'id'>[],
  businessId: string,
  year: string,
  options: { hst?: HstRows } = {}
): BusinessSummary {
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
  };

  for (const t of transactions) {
    if (t.date.slice(0, 4) !== year || owner(t) !== businessId) continue;
    const currency = accountsById.get(t.accountId)?.currency ?? 'CAD';
    if (currency !== 'CAD') {
      const total = otherCurrencies.get(currency) ?? { currency, count: 0, inCents: 0, outCents: 0 };
      total.count++;
      if (t.amountCents > 0) total.inCents += t.amountCents;
      else total.outCents -= t.amountCents;
      otherCurrencies.set(currency, total);
      continue;
    }
    const category = t.categoryId ? categoriesById.get(t.categoryId) : undefined;
    if (t.transferId || category?.group === 'transfer') {
      // Linked: the other side says whose it is. Unlinked: a card payment stays inside the business; other
      // transfers are the owner's, as the business's money only moves between its own accounts or to them.
      // Linked with the other side not here (its date edited beyond MAX_TRANSFER_DAYS): counted as inside
      // the business. Draws and contributions aren't income or expenses, so leaving one out changes no tax
      // line, while guessing "the owner's" would show a transfer between its own accounts as a draw.
      const other = t.transferId ? byId.get(t.transferId) : undefined;
      const internal = t.transferId ? !other || owner(other) === businessId : category?.id === 'cc-payment';
      if (internal) continue;
      if (t.amountCents > 0) s.contributionsCents += t.amountCents;
      else s.drawsCents -= t.amountCents;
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
    const total = lines.get(line.line) ?? { line: line.line, kind: line.kind, names: [], amountCents: 0, deductibleCents: 0, count: 0 };
    if (!total.names.includes(category.name)) total.names.push(category.name);
    total.amountCents += amount;
    total.deductibleCents += deductible;
    total.count++;
    lines.set(line.line, total);

    const month = months.get(t.date.slice(0, 7)) ?? { month: t.date.slice(0, 7), revenueCents: 0, deductibleCents: 0 };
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
    months.set(month.month, month);
  }

  s.netIncomeCents = s.revenueCents - s.deductibleCents;
  s.lines = [...lines.values()].sort((a, b) => a.line.localeCompare(b.line));
  s.months = [...months.values()].sort((a, b) => a.month.localeCompare(b.month));
  s.uncategorized.months.sort();
  s.otherCurrencies = [...otherCurrencies.values()].sort((a, b) => a.currency.localeCompare(b.currency));
  return s;
}
