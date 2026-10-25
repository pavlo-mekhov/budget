import { todayISO } from './dates';
import type { Business, Currency, Invoice, InvoicePayment, RevenueBasis, Transaction } from './types';

/**
 * How a business's revenue is counted (Business.revenueBasis). 'cash', the default: its deposits, on the day
 * they land. 'invoices': its synced invoices, on their issue date, and the deposits matched to them are
 * payments on those invoices, not new revenue, so nothing is counted twice. Its other deposits on income
 * categories (interest, other income, a sale never invoiced) still count as they land. 'invoices' applies
 * from the fiscal year in Business.revenueBasisFrom on (invoiceBasisFrom): earlier years, filed on the cash
 * basis, stay on it, and a deposit paying an invoice issued before the switch is still revenue when it
 * lands, as that invoice never was.
 *
 * As we understand the CRA's T4002 guide, a sole proprietor generally reports business income on the
 * accrual basis (income when earned, so on the invoice date), and the cash method is generally limited to
 * farmers and fishers: check with an accountant. The settings screen says so too.
 *
 * GST/HST has its own timing rules, separate from income tax. As we understand them (ETA s. 152 and 168),
 * tax becomes collectible on the earlier of the day the customer pays and the day the payment is due, which
 * is generally the invoice date. So an 'invoices' business's HST collected is each invoice's own tax, in the
 * period of its issue date. Not modelled: a payment received before its invoice (a deposit or retainer),
 * whose tax we believe is collectible when it's paid; an invoice issued late, after "undue delay"; and
 * credit notes. We're not sure of all of this: check with an accountant.
 */

/** The T2125 line invoiced sales go on: sales, commissions and fees, where Sales, fees & commissions is. */
export const INVOICE_SALES_LINE = '8000';

/** The business's basis setting: unset (or a value from a newer version) is cash. */
export function revenueBasisOf(business: Pick<Business, 'revenueBasis'> | undefined): RevenueBasis {
  return business?.revenueBasis === 'invoices' ? 'invoices' : 'cash';
}

type BasisFields = Pick<Business, 'revenueBasis' | 'revenueBasisFrom'>;

/**
 * The day the 'invoices' basis starts, "YYYY-01-01": the first day of the fiscal year in revenueBasisFrom,
 * else of `today`'s year (a business switched before the year was stored). Null on the cash basis. A
 * switch applies from a fiscal year's start, so each year is wholly on one basis or the other.
 */
export function invoiceBasisFrom(business: BasisFields | undefined, today = todayISO()): string | null {
  if (revenueBasisOf(business) !== 'invoices') return null;
  const from = business?.revenueBasisFrom;
  return `${(typeof from === 'string' && /^\d{4}-/.test(from) ? from : today).slice(0, 4)}-01-01`;
}

/** The business's basis in `year`: 'invoices' only from the year it starts (invoiceBasisFrom). */
export function revenueBasisIn(business: BasisFields | undefined, year: string, today?: string): RevenueBasis {
  const from = invoiceBasisFrom(business, today);
  return from && from <= `${year}-12-31` ? 'invoices' : 'cash';
}

/**
 * What isInvoicePayment needs: when each 'invoices' business's basis starts, and the issue date of each
 * invoice its deposits can be tied to (directly, or through a payment recorded on it).
 */
export interface InvoiceBasis {
  /** By business ID, the businesses on the 'invoices' basis: the day it starts (invoiceBasisFrom). */
  from: Map<string, string>;
  /** Issue dates, by "<businessId>:<invoice ID>". */
  issued: Map<string, string>;
  /** The invoice each payment is on, by "<businessId>:<payment ID>". */
  paymentInvoice: Map<string, string>;
}

export function invoiceBasis(
  businesses: (Pick<Business, 'id'> & BasisFields)[],
  invoices: Pick<Invoice, 'businessId' | 'id' | 'issueDate'>[] = [],
  payments: Pick<InvoicePayment, 'businessId' | 'id' | 'invoiceId'>[] = [],
  today?: string
): InvoiceBasis {
  const from = new Map<string, string>();
  for (const b of businesses) {
    const day = invoiceBasisFrom(b, today);
    if (day) from.set(b.id, day);
  }
  return {
    from,
    issued: new Map(invoices.map((i) => [`${i.businessId}:${i.id}`, i.issueDate])),
    paymentInvoice: new Map(payments.map((p) => [`${p.businessId}:${p.id}`, p.invoiceId])),
  };
}

/** The IDs of the businesses on the 'invoices' basis in `year`. */
export function invoiceBasisIds(basis: InvoiceBasis, year: string): Set<string> {
  return new Set([...basis.from].filter(([, from]) => from <= `${year}-12-31`).map(([id]) => id));
}

/**
 * Is this deposit of the business's money for its invoices, so not revenue (the invoices are)? It must be
 * tied to them, confirmed as the payments recorded on them (invoicePaymentIds) or said by the user to pay
 * them before the payment was recorded (invoiceIds), and land once the business's 'invoices' basis has
 * started. A deposit paying an invoice issued before that (counted on the cash basis, so never as revenue
 * itself) is revenue when it lands, as it was before the switch. One paying invoices from both sides of
 * the switch counts in full, the later invoice's part twice: rare, and over rather than under. An invoice
 * or payment not found (not loaded) is taken to be from after the switch. A split row's parts carry its
 * fields, so they're all left out together, as the payments add up to the whole deposit.
 */
export function isInvoicePayment(
  basis: InvoiceBasis,
  t: Pick<Transaction, 'date' | 'amountCents' | 'invoicePaymentIds' | 'invoiceIds'>,
  businessId: string
): boolean {
  const from = basis.from.get(businessId);
  if (!from || t.date < from || t.amountCents <= 0 || !(t.invoicePaymentIds?.length || t.invoiceIds?.length)) return false;
  const invoiceIds = [
    ...(t.invoicePaymentIds ?? []).map((id) => basis.paymentInvoice.get(`${businessId}:${id}`)),
    ...(t.invoiceIds ?? []),
  ];
  return !invoiceIds.some((id) => {
    const issued = id === undefined ? undefined : basis.issued.get(`${businessId}:${id}`);
    return issued !== undefined && issued < from;
  });
}

/** An invoice's ID among hstRows' rows: never a transaction's, as theirs have no colon. */
export const invoiceRowId = (i: Pick<Invoice, 'businessId' | 'id'>) => `invoice:${i.businessId}:${i.id}`;

export interface InvoicesInPeriod {
  /** In CAD and not void: these are the revenue, by issue date then number. */
  counted: Invoice[];
  /** Void: never revenue. */
  void: Invoice[];
  /** Not void, in another currency: left out, as there's no FX conversion yet. */
  otherCurrencies: { currency: Currency; count: number; totalCents: number }[];
}

/** The business's invoices issued from `from` to `to` (inclusive), sorted into what counts and what doesn't. */
export function invoicesIn(invoices: Invoice[], businessId: string, from: string, to: string): InvoicesInPeriod {
  const own = invoices
    .filter((i) => i.businessId === businessId && i.issueDate >= from && i.issueDate <= to)
    .sort((a, b) => a.issueDate.localeCompare(b.issueDate) || a.number.localeCompare(b.number, undefined, { numeric: true }) || a.id.localeCompare(b.id));
  const other = new Map<Currency, InvoicesInPeriod['otherCurrencies'][number]>();
  const result: InvoicesInPeriod = { counted: [], void: [], otherCurrencies: [] };
  for (const i of own) {
    if (i.status === 'void') result.void.push(i);
    else if (i.currency === 'CAD') result.counted.push(i);
    else {
      const total = other.get(i.currency) ?? { currency: i.currency, count: 0, totalCents: 0 };
      total.count++;
      total.totalCents += i.totalCents;
      other.set(i.currency, total);
    }
  }
  result.otherCurrencies = [...other.values()].sort((a, b) => a.currency.localeCompare(b.currency));
  return result;
}
