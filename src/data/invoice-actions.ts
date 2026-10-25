import { MAX_INVOICE_PAYMENT_IDS, MAX_NOT_INVOICE_MATCH, paymentCheckKey } from '@/lib/invoice-match';
import { MAX_DISMISSED_PAYMENT_CHECKS, type InvoicePayment, type Profile, type Transaction } from '@/lib/types';

import type { FinanceStore } from './store';

/**
 * What the Invoices screen writes: a confirmed match goes on the deposit (invoicePaymentIds), and so do the
 * user's "not this one"s. Invoices and payments themselves come only from the invoicing platform.
 */

/** Add to a capped list on a transaction, keeping the newest when it's full. */
const appended = (list: string[] | undefined, add: string[], max: number) => [...new Set([...(list ?? []), ...add])].slice(-max);

/**
 * The deposit is these payments' money. An e-Transfer's confirmed sender is then suggested for those clients'
 * next payments even when the bank's name for them isn't the client's (reviewInvoices learns it from the match).
 */
export async function confirmMatch(store: FinanceStore, deposit: Transaction, payments: InvoicePayment[]) {
  await store.updateTransaction(deposit.id, { invoicePaymentIds: appended(deposit.invoicePaymentIds, payments.map((p) => p.id), MAX_INVOICE_PAYMENT_IDS) });
}

/** Undo a confirmed match: the deposit and its payments are checked again, and its sender is no longer learned from it. */
export async function unmatch(store: FinanceStore, deposit: Transaction) {
  await store.updateTransaction(deposit.id, { invoicePaymentIds: [] });
}

/** The deposit isn't these payments' money: never suggest them together again. */
export async function notThesePayments(store: FinanceStore, deposit: Transaction, payments: InvoicePayment[]) {
  await store.updateTransaction(deposit.id, { notInvoiceMatch: appended(deposit.notInvoiceMatch, payments.map((p) => `payment:${p.id}`), MAX_NOT_INVOICE_MATCH) });
}

/** The deposit pays this invoice, whose payment isn't recorded yet: it's suggested for that payment once it is. */
export async function paysInvoice(store: FinanceStore, deposit: Transaction, invoiceId: string) {
  await store.updateTransaction(deposit.id, { invoiceIds: appended(deposit.invoiceIds, [invoiceId], MAX_INVOICE_PAYMENT_IDS) });
}

/** Take back paysInvoice. */
export async function forgetInvoices(store: FinanceStore, deposit: Transaction) {
  await store.updateTransaction(deposit.id, { invoiceIds: [] });
}

/** The deposit isn't for these invoices. */
export async function notTheseInvoices(store: FinanceStore, deposit: Transaction, invoiceIds: string[]) {
  await store.updateTransaction(deposit.id, { notInvoiceMatch: appended(deposit.notInvoiceMatch, invoiceIds.map((id) => `invoice:${id}`), MAX_NOT_INVOICE_MATCH) });
}

/** The deposit isn't an invoice payment at all (interest, a refund, a loan): it's no longer listed. */
export async function notAnInvoicePayment(store: FinanceStore, deposit: Transaction) {
  await store.updateTransaction(deposit.id, { notInvoicePayment: true });
}

/** A payment needs no deposit found here (paid into an account not tracked, say): stop flagging it. */
export async function dismissPaymentCheck(store: FinanceStore, profile: Pick<Profile, 'dismissedPaymentChecks'> | null, payment: Pick<InvoicePayment, 'businessId' | 'id'>) {
  await store.updateProfile({ dismissedPaymentChecks: appended(profile?.dismissedPaymentChecks, [paymentCheckKey(payment)], MAX_DISMISSED_PAYMENT_CHECKS) });
}
