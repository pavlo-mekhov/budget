import { summarizeBusiness } from './business-summary';
import { hstPeriods, hstReturn, hstRows, type HstPeriod, type HstRows, type ReceiptTaxes } from './hst';
import type { Account, Business, Category, CreditNote, HstRegistration, Invoice, InvoicePayment, Transaction } from './types';

/**
 * What to keep aside for tax on the businesses' money as of today, the person's across all of them (a sole
 * proprietor's business income is on their own return, and one GST/HST registration covers every
 * business). It's everything whose payment isn't due yet, whatever year the Business tab shows, as the tax
 * savings account it's compared with holds today's money for all of it. Each amount counts until its due
 * date (TAX_DUE) and is taken as paid after: the app doesn't record payments to the CRA yet, so one made
 * early, before its due date, still counts until that date passes (and a yearly filer's GST/HST instalments
 * aren't taken off). Two kinds of amount:
 *
 * - GST/HST: each period's net tax, from the day registration took effect. A refund sets nothing aside.
 * - Income tax and CPP: a flat share of the year's combined net business income, at a rate the user sets.
 *   It's a rough reserve, not a tax calculation: the real figure depends on the rest of the person's
 *   income, their brackets and credits, the CPP's floor and ceiling, RRSP deductions and CCA, none of which
 *   is modelled. A loss in one business does offset the other's income, as both are on the one return.
 *
 * A period still under way counts as it accrues, to today. A business counting revenue from invoices may
 * have sales deposits that likely pay its invoices but aren't confirmed yet: they're left out of both
 * amounts, as their invoices count (withUnconfirmedPayments), and listed to confirm.
 */

/** The share of net business income set aside for income tax and CPP unless the user picked one. */
export const DEFAULT_TAX_SET_ASIDE_PERCENT = 25;

/** The rate on the profile, if it's a usable one (0 to 100), else the default. */
export function setAsidePercent(stored: number | null | undefined): number {
  return stored != null && Number.isFinite(stored) && stored >= 0 && stored <= 100 ? stored : DEFAULT_TAX_SET_ASIDE_PERCENT;
}

/** A payment date: the month and day, in the period's year or the next. */
interface Due {
  monthDay: string;
  nextYear: boolean;
}

/**
 * When a sole proprietor pays each amount, as we understand the CRA's dates (a December 31 year end):
 * - Income tax and CPP: April 30 of the next year. The return is due June 15, but the balance April 30.
 * - GST/HST, yearly filer: April 30 of the next year too. The return is due June 15, the payment April 30.
 * - GST/HST, quarterly filer: a month after the quarter ends. We're not fully sure Q4's is January 31 for a
 *   sole proprietor rather than April 30, as for a yearly filer; January 31 is used, so from February 1 a
 *   Q4 that's still unpaid is no longer counted. Check with the CRA or an accountant.
 */
export const TAX_DUE: { incomeTax: Due; hstYearly: Due; hstQuarterly: readonly [Due, Due, Due, Due] } = {
  incomeTax: { monthDay: '04-30', nextYear: true },
  hstYearly: { monthDay: '04-30', nextYear: true },
  hstQuarterly: [
    { monthDay: '04-30', nextYear: false },
    { monthDay: '07-31', nextYear: false },
    { monthDay: '10-31', nextYear: false },
    { monthDay: '01-31', nextYear: true },
  ],
};

const dueIn = (due: Due, year: string) => `${due.nextYear ? Number(year) + 1 : year}-${due.monthDay}`;

/**
 * The years with tax that may still be due on `today`, earliest first: the year before until the last of
 * its due dates, and today's. Pass each one's net income and hstRows to taxReserve.
 */
export function taxYears(today: string): string[] {
  const year = today.slice(0, 4);
  const before = String(Number(year) - 1);
  const last = [TAX_DUE.incomeTax, TAX_DUE.hstYearly, ...TAX_DUE.hstQuarterly].map((d) => dueIn(d, before)).sort().pop()!;
  return today <= last ? [before, year] : [year];
}

export interface TaxReserveItem {
  kind: 'income' | 'hst';
  /** The year for income tax and CPP, the GST/HST period for HST: "2026", or "Q3 2026". To today while it's under way. */
  period: HstPeriod;
  /** Still under way on `today`, so it's still growing. */
  open: boolean;
  /** "YYYY-MM-DD": the day it's due (TAX_DUE). */
  dueDate: string;
  /** Income tax and CPP: all the businesses' net income for the year (T2125, without the HST when registered). */
  netIncomeCents?: number;
  /** GST/HST: the period's net tax (line 109; negative: a refund due). */
  netTaxCents?: number;
  /** What to keep aside for it: percent of the net income, rounded to the cent (none on a loss), or the net tax owing (none on a refund). */
  cents: number;
}

export interface TaxReserve {
  /** Each amount not yet due, the earliest due first. */
  items: TaxReserveItem[];
  percent: number;
  totalCents: number;
  /** With a tax savings account: its balance and how far it is over (positive) or short of (negative) the total. */
  savings: { balanceCents: number; differenceCents: number } | null;
  /** The years' sales deposits that may pay invoices, not confirmed yet: left out above (BusinessSummary.unconfirmed). */
  unconfirmed: { count: number; cents: number };
}

/**
 * The set-aside on `today` ("YYYY-MM-DD", the user's local date). `years` is taxYears(today), each with
 * every business's summarizeBusiness net income for that year and the year's hstRows (null when not
 * registered), and the deposits held out as unconfirmed invoice payments; a year missing from it counts
 * nothing. `savingsCents` is the tax savings account's balance now (null without one).
 */
export function taxReserve(input: {
  years: { year: string; netIncomeCents: number[]; hst: HstRows | null; unconfirmed?: { count: number; cents: number } }[];
  registration: HstRegistration | undefined;
  businesses: Pick<Business, 'id'>[];
  today: string;
  percent: number | null | undefined;
  savingsCents: number | null;
}): TaxReserve {
  const { registration, today } = input;
  const percent = setAsidePercent(input.percent);
  const items: TaxReserveItem[] = [];
  // Started by today, not yet due; `to` cut to today while it's under way.
  const owing = (period: HstPeriod, dueDate: string) =>
    period.from <= today && today <= dueDate ? { period: { ...period, to: today < period.to ? today : period.to }, open: today < period.to, dueDate } : null;

  for (const { year, netIncomeCents, hst } of input.years) {
    const income = owing(hstPeriods(undefined, year)[0], dueIn(TAX_DUE.incomeTax, year));
    if (income) {
      const net = netIncomeCents.reduce((s, c) => s + c, 0);
      items.push({ kind: 'income', ...income, netIncomeCents: net, cents: Math.max(Math.round((net * percent) / 100), 0) });
    }
    if (!hst || !registration?.registered) continue;
    const quarterly = registration.period === 'quarterly';
    hstPeriods(registration, year).forEach((p, i) => {
      const period = owing(p, dueIn(quarterly ? TAX_DUE.hstQuarterly[i] : TAX_DUE.hstYearly, year));
      // A period wholly before registration took effect has no return.
      if (!period || (registration.registeredFrom && period.period.to < registration.registeredFrom)) return;
      const netTax = hstReturn(hst, registration, period.period, input.businesses).line109Cents;
      items.push({ kind: 'hst', ...period, netTaxCents: netTax, cents: Math.max(netTax, 0) });
    });
  }

  items.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.period.from.localeCompare(b.period.from) || (a.kind === b.kind ? 0 : a.kind === 'hst' ? -1 : 1));
  const totalCents = items.reduce((s, i) => s + i.cents, 0);
  const unconfirmed = { count: 0, cents: 0 };
  for (const y of input.years) {
    unconfirmed.count += y.unconfirmed?.count ?? 0;
    unconfirmed.cents += y.unconfirmed?.cents ?? 0;
  }
  return {
    items,
    percent,
    totalCents,
    unconfirmed,
    savings: input.savingsCents == null ? null : { balanceCents: input.savingsCents, differenceCents: input.savingsCents - totalCents },
  };
}

/**
 * taxReserve's `years`, from the transactions (split rows as their parts): each year's net income for every
 * business and, while registered, the year's hstRows. `known` is one year's hstRows worked out already (the
 * year the Business tab shows), so they aren't worked out twice. `invoices` are the synced ones, for a
 * business on the 'invoices' basis: its revenue and HST collected come from them, and `payments` say which
 * invoice a deposit pays, and `creditNotes` come off them on their own dates. Each year also has the deposits held out as unconfirmed invoice payments, all
 * businesses together.
 */
export function taxReserveYears(input: {
  years: string[];
  parts: Transaction[];
  categories: Category[];
  accountsById: Map<string, Pick<Account, 'businessId' | 'currency'>>;
  businesses: Pick<Business, 'id' | 'revenueBasis' | 'revenueBasisFrom'>[];
  registration: HstRegistration | undefined;
  receipts: ReceiptTaxes;
  invoices?: Invoice[];
  payments?: InvoicePayment[];
  creditNotes?: CreditNote[];
  known?: { year: string; hst: HstRows } | null;
}): { year: string; netIncomeCents: number[]; hst: HstRows | null; unconfirmed: { count: number; cents: number } }[] {
  const { parts, categories, accountsById, businesses, registration, receipts, known } = input;
  const invoices = input.invoices ?? [];
  const payments = input.payments ?? [];
  const creditNotes = input.creditNotes ?? [];
  return input.years.map((year) => {
    const hst = !registration?.registered
      ? null
      : known?.year === year
        ? known.hst
        : hstRows(parts, categories, accountsById, businesses, registration, year, receipts, invoices, payments, creditNotes);
    const summaries = businesses.map((b) =>
      summarizeBusiness(parts, categories, accountsById, businesses, b.id, year, { hst: hst ?? undefined, invoices, payments, creditNotes })
    );
    const unconfirmed = summaries.reduce((u, s) => ({ count: u.count + s.unconfirmed.count, cents: u.cents + s.unconfirmed.cents }), { count: 0, cents: 0 });
    return { year, netIncomeCents: summaries.map((s) => s.netIncomeCents), hst, unconfirmed };
  });
}
