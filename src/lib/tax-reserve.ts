import { hstPeriods, hstReturn, type HstPeriod, type HstRows } from './hst';
import type { Business, HstRegistration } from './types';

/**
 * What to keep aside for tax on the businesses' money, the person's across all of them (a sole
 * proprietor's business income is on their own return, and one GST/HST registration covers every
 * business). Two parts:
 *
 * - The GST/HST still to pay: the net tax of the return under way (see hstReturnDue). Nothing is taken
 *   as remitted for it, as the app doesn't record payments to the CRA yet; a refund sets nothing aside.
 * - Income tax and CPP: a flat share of the combined net business income, at a rate the user sets. It's
 *   a rough reserve, not a tax calculation: the real figure depends on the rest of the person's income,
 *   their brackets and credits, the CPP's floor and ceiling, RRSP deductions and CCA, none of which is
 *   modelled. A loss in one business does offset the other's income, as both are on the one return.
 */

/** The share of net business income set aside for income tax and CPP unless the user picked one. */
export const DEFAULT_TAX_SET_ASIDE_PERCENT = 25;

/** The rate on the profile, if it's a usable one (0 to 100), else the default. */
export function setAsidePercent(stored: number | null | undefined): number {
  return stored != null && Number.isFinite(stored) && stored >= 0 && stored <= 100 ? stored : DEFAULT_TAX_SET_ASIDE_PERCENT;
}

/**
 * The GST/HST period whose net tax is still to pay, `today` in mind: a yearly filer's year so far (or the
 * whole year, once it's over); a quarterly filer's quarter under way, or the year's last once it's over.
 * A quarterly filer's earlier quarters are taken as filed and paid: their returns are due a month after
 * each quarter ends. Null for a year that hasn't started.
 */
export function hstPeriodDue(registration: Pick<HstRegistration, 'period'> | undefined, year: string, today: string): HstPeriod | null {
  const periods = hstPeriods(registration, year);
  if (today < periods[0].from) return null;
  const period = periods.find((p) => today >= p.from && today <= p.to) ?? periods[periods.length - 1];
  return { ...period, to: today < period.to ? today : period.to };
}

export interface TaxReserve {
  /** While registered: the period still to pay, and its net tax (line 109; negative: a refund due). */
  hst: { period: HstPeriod; netTaxCents: number; owingCents: number } | null;
  /** All the businesses' net income for the year (T2125, without the HST when registered). */
  netIncomeCents: number;
  percent: number;
  /** percent of the net income (none on a loss), rounded to the cent. */
  incomeTaxCents: number;
  /** The GST/HST owing plus the income tax and CPP reserve. */
  totalCents: number;
  /** With a tax savings account: its balance and how far it is over (positive) or short of (negative) the total. */
  savings: { balanceCents: number; differenceCents: number } | null;
}

/**
 * The set-aside for `year`, as of `today`. `netIncomeCents` is each business's summarizeBusiness net
 * income for the year, `hst` the year's hstRows (null when not registered), and `savingsCents` the tax
 * savings account's balance now (null without one).
 */
export function taxReserve(input: {
  netIncomeCents: number[];
  hst: HstRows | null;
  registration: HstRegistration | undefined;
  businesses: Pick<Business, 'id'>[];
  year: string;
  today: string;
  percent: number | null | undefined;
  savingsCents: number | null;
}): TaxReserve {
  const { registration, year, today } = input;
  const period = input.hst && registration?.registered ? hstPeriodDue(registration, year, today) : null;
  const netTax = period && input.hst ? hstReturn(input.hst, registration, period, input.businesses).line109Cents : 0;
  const hst = period ? { period, netTaxCents: netTax, owingCents: Math.max(netTax, 0) } : null;
  const netIncomeCents = input.netIncomeCents.reduce((s, c) => s + c, 0);
  const percent = setAsidePercent(input.percent);
  const incomeTaxCents = Math.max(Math.round((netIncomeCents * percent) / 100), 0);
  const totalCents = (hst?.owingCents ?? 0) + incomeTaxCents;
  return {
    hst,
    netIncomeCents,
    percent,
    incomeTaxCents,
    totalCents,
    savings: input.savingsCents == null ? null : { balanceCents: input.savingsCents, differenceCents: input.savingsCents - totalCents },
  };
}
