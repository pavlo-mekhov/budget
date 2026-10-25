import type { Business, Currency, Invoice, RevenueBasis, Transaction } from './types';

/**
 * How a business's revenue is counted (Business.revenueBasis). 'cash', the default: its deposits, on the day
 * they land. 'invoices': its synced invoices, on their issue date, and the deposits matched to them are
 * payments on those invoices, not new revenue, so nothing is counted twice. Its other deposits on income
 * categories (interest, other income, a sale never invoiced) still count as they land.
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

/** The business's basis: unset (or a value from a newer version) is cash. */
export function revenueBasisOf(business: Pick<Business, 'revenueBasis'> | undefined): RevenueBasis {
  return business?.revenueBasis === 'invoices' ? 'invoices' : 'cash';
}

/** The IDs of the businesses on the 'invoices' basis. */
export function invoiceBasisIds(businesses: Pick<Business, 'id' | 'revenueBasis'>[]): Set<string> {
  return new Set(businesses.filter((b) => revenueBasisOf(b) === 'invoices').map((b) => b.id));
}

/**
 * Is this deposit money for invoices: confirmed as the payments recorded on them (invoicePaymentIds), or
 * said by the user to pay them before the payment was recorded (invoiceIds)? On the 'invoices' basis it's
 * not revenue: the invoices are. A split row's parts carry its fields, so they're all left out together,
 * as the payments add up to the whole deposit.
 */
export function isInvoicePayment(t: Pick<Transaction, 'amountCents' | 'invoicePaymentIds' | 'invoiceIds'>): boolean {
  return t.amountCents > 0 && !!(t.invoicePaymentIds?.length || t.invoiceIds?.length);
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
