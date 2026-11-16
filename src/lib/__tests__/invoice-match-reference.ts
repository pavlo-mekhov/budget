import { businessOf } from '../business';
import { eTransferName, normalizePattern } from '../categorize';
import { addDays, daysBetween } from '../dates';
import { totalsByCurrency, type CurrencyTotals } from '../money';
import { isSplit } from '../splits';
import type { Account, AccountType, Business, Category, CreditNote, Currency, Invoice, InvoicePayment, PaymentMethod, Transaction } from '../types';

/**
 * Invoices and the payments recorded on them in the user's invoicing platform, checked against the bank's
 * deposits. A payment by e-Transfer matches a deposit of the same amount from the client (by the sender's
 * name, or a sender the user confirmed for that client before), a few days either side, or with the client's
 * other payments when one e-Transfer paid several invoices; a cheque matches a deposit of the same amount, or
 * with others deposited together, in the days after. A card payment matches a payout of the same amount, or
 * one of several card payments together, in the days after. A payment with no method recorded ('other') may
 * be any of them, so it matches either way, in the widest window. Cash isn't expected in the bank. Matches
 * are only suggested: the user confirms them (Transaction.invoicePaymentIds).
 *
 * Only e-Transfers and cheques are flagged when no deposit is found: a card processor usually pays out net of
 * its fees, so no deposit is the amount, and a payment with no method may have been cash.
 *
 * A business on the 'invoices' revenue basis counts its revenue from these invoices, by issue date, and its
 * deposits confirmed here as payments aren't counted again (revenue-basis.ts); on the cash basis, the
 * default, the Business tab counts deposits.
 */

/** An e-Transfer lands within minutes, but the payment can be recorded by hand a few days off either way. */
export const ETRANSFER_DAYS = 7;
/** A cheque is deposited after it's recorded as received (or, recorded on the deposit day, a little before). */
export const CHEQUE_DAYS_BEFORE = 3;
export const CHEQUE_DAYS_AFTER = 14;
/** A card processor pays out a few business days after the charge. */
export const CARD_DAYS_AFTER = 7;
/** No method recorded: the widest of the windows, either side. */
export const OTHER_DAYS_BEFORE = 7;
export const OTHER_DAYS_AFTER = 14;
/** Cheques deposited together, or payments one e-Transfer made: recorded at most this many days apart. */
export const GROUP_DAYS = 5;
/** Payments tried together for one deposit, closest first: every combination of 12 is 4,096 sums. */
const MAX_GROUP_CANDIDATES = 12;
/** Deposits offered for a payment with no deposit found. */
const MAX_CANDIDATES = 3;

/** firestore.rules caps these transaction fields. */
export const MAX_INVOICE_PAYMENT_IDS = 20;
export const MAX_NOT_INVOICE_MATCH = 100;

export interface InvoiceBalance {
  invoice: Invoice;
  payments: InvoicePayment[];
  /** What the payments recorded on it add up to. */
  paidCents: number;
  /** What its issued credit notes take off it. */
  creditedCents: number;
  /** What's still owed, less what's paid and credited: none on a paid or void invoice. */
  balanceCents: number;
}

/**
 * 'amount': a payment with no method, by amount alone. 'payout': card payments a processor paid out, one or
 * several. 'payments': several payments in one deposit, not all cheques (some with no method).
 */
export type MatchReason = 'confirmed-invoice' | 'learned-name' | 'name' | 'cheque' | 'payout' | 'amount' | 'cheques' | 'payments' | 'etransfers';

/** How many payments, and what they add up to in each currency. */
export interface PaymentTotals {
  count: number;
  cents: CurrencyTotals;
}

export interface MatchSuggestion {
  deposit: Transaction;
  /** One payment, several cheques deposited together, a card payout, or several of a client's payments one e-Transfer made. */
  payments: InvoicePayment[];
  reason: MatchReason;
  /** The most days between the deposit and a payment. */
  days: number;
}

export interface PaidNoDeposit {
  payment: InvoicePayment;
  invoice: Invoice | undefined;
  /** Deposits of the same amount in its days that weren't suggested (an e-Transfer from another name): the user can pick one. */
  candidates: Transaction[];
}

export interface DepositUnpaid {
  deposit: Transaction;
  /** Open invoices whose balance is the deposit's amount. */
  invoices: InvoiceBalance[];
}

export interface InvoiceReview {
  /** The business's invoices, newest first. */
  invoices: InvoiceBalance[];
  /** Deposits the user confirmed, with their payments. */
  matched: { deposit: Transaction; payments: InvoicePayment[] }[];
  suggestions: MatchSuggestion[];
  /** Marked paid (a payment recorded) but no deposit found, after its days have passed and statements cover them. */
  paidNoDeposit: PaidNoDeposit[];
  /** Payments whose deposit may still come: their days aren't over, or no statement covers them yet. */
  waiting: InvoicePayment[];
  /** A deposit no payment matches, of an open invoice's balance: the invoice may not be marked paid yet. */
  depositUnpaid: DepositUnpaid[];
  /** Deposits the user said pay an invoice whose payment isn't recorded yet. */
  awaitingRecord: { deposit: Transaction; invoices: Invoice[] }[];
  /** The business's other deposits since its first invoice: none of the above. */
  unmatchedDeposits: Transaction[];
  /** Cash payments, which aren't expected in the bank. */
  cash: PaymentTotals;
  /** Card payments and ones with no method that nothing matched: they aren't flagged (see the top of this file). */
  unflagged: { card: PaymentTotals; other: PaymentTotals };
}

/** What matching deposits to payments and invoices needs (possibleInvoicePayments); reviewInvoices needs more. */
export interface InvoiceMatchInput {
  businessId: string;
  invoices: Invoice[];
  payments: InvoicePayment[];
  creditNotes?: CreditNote[];
  /** Whole rows (not split parts), covering the payments' days. */
  transactions: Transaction[];
  /** An account's type says which statements cover a payment's days (reviewInvoices): unset, none it holds do. */
  accountsById: Map<string, Pick<Account, 'businessId' | 'currency'> & { type?: AccountType }>;
  businesses: Pick<Business, 'id'>[];
  categories: Pick<Category, 'id' | 'group' | 't2125'>[];
}

export interface InvoiceReviewInput extends InvoiceMatchInput {
  /** Payments the user said need no deposit, by paymentCheckKey (Profile.dismissedPaymentChecks). */
  dismissedPayments?: string[];
  today: string;
}

/** Each invoice with what's been paid on it and what's owed, newest first. A payment is on its own business's invoice. */
export function invoiceBalances(invoices: Invoice[], payments: InvoicePayment[], creditNotes: CreditNote[] = []): InvoiceBalance[] {
  // IDs are the platform's, so two businesses can share one: joined on both (neither has a newline).
  const key = (businessId: string, id: string) => `${businessId}\n${id}`;
  const byInvoice = new Map<string, InvoicePayment[]>();
  for (const p of payments) {
    const k = key(p.businessId, p.invoiceId);
    const list = byInvoice.get(k);
    if (list) list.push(p);
    else byInvoice.set(k, [p]);
  }
  return invoices
    .map((invoice) => {
      const paid = byInvoice.get(key(invoice.businessId, invoice.id)) ?? [];
      const paidCents = paid.reduce((s, p) => s + p.amountCents, 0);
      const creditedCents = creditNotes
        .filter((c) => c.status !== 'void' && c.businessId === invoice.businessId && c.invoiceId === invoice.id)
        .reduce((s, c) => s + c.totalCents, 0);
      const closed = invoice.status === 'paid' || invoice.status === 'void';
      return { invoice, payments: paid, paidCents, creditedCents, balanceCents: closed ? 0 : Math.max(0, invoice.totalCents - paidCents - creditedCents) };
    })
    .sort((a, b) => b.invoice.issueDate.localeCompare(a.invoice.issueDate) || b.invoice.number.localeCompare(a.invoice.number, undefined, { numeric: true }));
}

/** The days a payment's deposit can be on, inclusive. */
export function depositWindow(p: Pick<InvoicePayment, 'date' | 'method'>): { from: string; to: string } {
  switch (p.method) {
    case 'etransfer':
      return { from: addDays(p.date, -ETRANSFER_DAYS), to: addDays(p.date, ETRANSFER_DAYS) };
    case 'card':
      return { from: p.date, to: addDays(p.date, CARD_DAYS_AFTER) };
    case 'other':
      return { from: addDays(p.date, -OTHER_DAYS_BEFORE), to: addDays(p.date, OTHER_DAYS_AFTER) };
    default:
      return { from: addDays(p.date, -CHEQUE_DAYS_BEFORE), to: addDays(p.date, CHEQUE_DAYS_AFTER) };
  }
}

/** Methods whose payment can be an e-Transfer, matched by its sender. */
const BY_SENDER = new Set<PaymentMethod>(['etransfer', 'other']);
/** Methods flagged when no deposit is found (see the top of this file). */
const FLAGGED = new Set<PaymentMethod>(['etransfer', 'cheque']);

/** Words a company name may have or leave out: "ACME INC" is Acme. */
const COMPANY_WORDS = new Set(['INC', 'LTD', 'LTEE', 'LIMITED', 'CORP', 'CORPORATION', 'CO', 'LLC', 'LLP', 'THE']);

/**
 * Is the e-Transfer sender's name (as eTransferName reads it) the client's? Every word the bank printed must
 * start a word of the client's name, in any order ("ACME CORP" is Acme Corporation; "R SMITH" is Ryan
 * Smith), with one full word at least, so an initial alone isn't a match.
 */
export function nameMatchesClient(printed: string[], clientName: string): boolean {
  const left = normalizePattern(clientName).split(' ').filter((w) => w && !COMPANY_WORDS.has(w));
  let full = 0;
  for (const word of printed) {
    if (COMPANY_WORDS.has(word)) continue;
    const i = left.findIndex((w) => w.startsWith(word));
    if (i < 0) return false;
    left.splice(i, 1);
    if (word.length > 1) full++;
  }
  return full > 0;
}

/**
 * How a dismissed payment check is stored (Profile.dismissedPaymentChecks): `<businessId>:<id>`, as the payment's
 * document ID is, since two businesses can use the same payment ID. An entry without the business never matches.
 */
export function paymentCheckKey(p: Pick<InvoicePayment, 'businessId' | 'id'>): string {
  return `${p.businessId}:${p.id}`;
}

/** Accounts deposits go into: not a card, a loan or an investment account. */
const DEPOSIT_ACCOUNT_TYPES = new Set<AccountType>(['chequing', 'savings', 'cash']);

/** A row from a statement file, not one added by hand (which can be dated today, before its statement is in). */
const isImported = (t: Transaction) => t.source === 'csv' || t.source === 'ofx' || t.source === 'pdf';

/**
 * Is this row one of the business's deposits that could be an invoice payment? Money in, the business's
 * (by account, or set on the row), not a linked transfer, a split, or on a transfer or business expense
 * category (a refund), and not dismissed by the user.
 */
export function isBusinessDeposit(
  t: Transaction,
  businessId: string,
  accountsById: InvoiceReviewInput['accountsById'],
  businesses: Pick<Business, 'id'>[],
  categoriesById: Map<string, Pick<Category, 'group' | 't2125'>>
): boolean {
  if (t.amountCents <= 0 || t.transferId || isSplit(t) || t.notInvoicePayment) return false;
  if (businessOf(t, accountsById, businesses) !== businessId || !accountsById.get(t.accountId)) return false;
  const category = t.categoryId ? categoriesById.get(t.categoryId) : undefined;
  return !category || (category.group !== 'transfer' && !(category.group === 'business' && category.t2125?.kind !== 'income'));
}

const RANK: Record<MatchReason, number> = { 'confirmed-invoice': 0, 'learned-name': 1, name: 2, cheque: 3, payout: 4, amount: 5, cheques: 6, payments: 7, etransfers: 8 };

/**
 * The matching that reviewInvoices and possibleInvoicePayments share: the confirmed matches, the deposits
 * still open, the payments still pending, the suggestions (one payment to one deposit, then several to
 * one), and the open invoices a deposit could pay in full.
 */
function matchDeposits(input: InvoiceMatchInput) {
  const { businessId, accountsById, businesses } = input;
  const categoriesById = new Map(input.categories.map((c) => [c.id, c]));
  const invoices = input.invoices.filter((i) => i.businessId === businessId);
  const invoicesById = new Map(invoices.map((i) => [i.id, i]));
  const payments = input.payments.filter((p) => p.businessId === businessId);
  const paymentsById = new Map(payments.map((p) => [p.id, p]));
  const balances = invoiceBalances(invoices, payments, input.creditNotes);
  const owned = input.transactions.filter((t) => businessOf(t, accountsById, businesses) === businessId);
  const currencyOf = (t: Transaction): Currency | undefined => accountsById.get(t.accountId)?.currency;
  // A payment is in its invoice's currency; one whose invoice hasn't arrived yet is taken to be in CAD.
  const currencyOfPayment = (p: InvoicePayment): Currency => invoicesById.get(p.invoiceId)?.currency ?? 'CAD';
  const byDate = (a: Transaction, b: Transaction) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id);

  // Confirmed: whatever the row is now, its payments are matched.
  const matchedIds = new Set<string>();
  const matched = owned
    .filter((t) => t.invoicePaymentIds?.length)
    .sort(byDate)
    .map((deposit) => {
      const found = (deposit.invoicePaymentIds ?? []).flatMap((id) => paymentsById.get(id) ?? []);
      found.forEach((p) => matchedIds.add(p.id));
      return { deposit, payments: found };
    });

  // Senders learned from the confirmed e-Transfers: each sender's name, for the clients of the invoices it paid.
  // Worked out from the matches rather than stored, so a sender who pays for two clients is learned for both,
  // and unmatching a mistaken confirm takes back what it taught.
  const learned = new Map<string, Set<string>>();
  for (const m of matched) {
    const printed = eTransferName(m.deposit.description);
    if (!printed) continue;
    const name = printed.join(' ');
    for (const p of m.payments) {
      const clientId = invoicesById.get(p.invoiceId)?.client.id;
      if (clientId) learned.set(name, (learned.get(name) ?? new Set()).add(clientId));
    }
  }

  const open = owned.filter((t) => !t.invoicePaymentIds?.length && isBusinessDeposit(t, businessId, accountsById, businesses, categoriesById));
  const pending = payments.filter((p) => !matchedIds.has(p.id) && p.method !== 'cash');
  const cash = payments.filter((p) => p.method === 'cash' && !matchedIds.has(p.id));
  const sameMoney = (t: Transaction, p: InvoicePayment) =>
    t.amountCents === p.amountCents && currencyOf(t) === currencyOfPayment(p) && !t.notInvoiceMatch?.includes(`payment:${p.id}`);
  const inWindow = (t: Transaction, p: InvoicePayment) => {
    const { from, to } = depositWindow(p);
    return t.date >= from && t.date <= to;
  };

  /**
   * Is the e-Transfer's sender the client of the payment's invoice? By a sender confirmed for them before, or
   * their name. A sender confirmed only for other clients may still be this one's (a parent paying for two).
   */
  function sender(printed: string[], p: InvoicePayment): 'learned-name' | 'name' | null {
    const invoice = invoicesById.get(p.invoiceId);
    if (!invoice) return null;
    if (learned.get(printed.join(' '))?.has(invoice.client.id)) return 'learned-name';
    return nameMatchesClient(printed, invoice.client.name) ? 'name' : null;
  }

  function reason(t: Transaction, p: InvoicePayment): MatchReason | null {
    if (t.invoiceIds?.includes(p.invoiceId)) return 'confirmed-invoice';
    if (!inWindow(t, p)) return null;
    const printed = eTransferName(t.description);
    if (printed) return BY_SENDER.has(p.method) ? sender(printed, p) : null;
    return p.method === 'cheque' ? 'cheque' : p.method === 'card' ? 'payout' : p.method === 'other' ? 'amount' : null;
  }

  // One payment to one deposit: the surest reason first, then the closest dates.
  const candidates: MatchSuggestion[] = [];
  for (const p of pending) {
    for (const t of open) {
      const why = sameMoney(t, p) ? reason(t, p) : null;
      if (why) candidates.push({ deposit: t, payments: [p], reason: why, days: Math.abs(daysBetween(p.date, t.date)) });
    }
  }
  candidates.sort(
    (a, b) => RANK[a.reason] - RANK[b.reason] || a.days - b.days || a.deposit.date.localeCompare(b.deposit.date) || a.deposit.id.localeCompare(b.deposit.id) || a.payments[0].id.localeCompare(b.payments[0].id)
  );
  const usedDeposits = new Set<string>();
  const usedPayments = new Set<string>();
  const suggestions: MatchSuggestion[] = [];
  const take = (s: MatchSuggestion) => {
    suggestions.push(s);
    usedDeposits.add(s.deposit.id);
    s.payments.forEach((p) => usedPayments.add(p.id));
  };
  for (const c of candidates) if (!usedDeposits.has(c.deposit.id) && !usedPayments.has(c.payments[0].id)) take(c);

  // Several payments in one deposit, from what's left: cheques deposited together, card payments paid out
  // together, or one e-Transfer that paid several of the sender's invoices (each invoice's payment is recorded
  // on its own). Payments with no method can be in any of them; a payout is card payments only.
  for (const t of [...open].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))) {
    if (usedDeposits.has(t.id)) continue;
    const printed = eTransferName(t.description);
    const kind = (p: InvoicePayment) => (printed ? BY_SENDER.has(p.method) && sender(printed, p) !== null : p.method !== 'etransfer');
    const fitting = pending
      .filter(
        (p) =>
          kind(p) &&
          !usedPayments.has(p.id) &&
          p.amountCents < t.amountCents &&
          currencyOf(t) === currencyOfPayment(p) &&
          inWindow(t, p) &&
          !t.notInvoiceMatch?.includes(`payment:${p.id}`)
      )
      .sort((a, b) => Math.abs(daysBetween(a.date, t.date)) - Math.abs(daysBetween(b.date, t.date)) || a.id.localeCompare(b.id))
      .slice(0, MAX_GROUP_CANDIDATES);
    const group = paymentGroup(fitting, t);
    if (group) take({ deposit: t, payments: group, reason: printed ? 'etransfers' : groupReason(group), days: Math.max(...group.map((p) => Math.abs(daysBetween(p.date, t.date)))) });
  }

  // Open invoices a deposit no payment matches could pay: not marked paid yet, so still owing, and not tied
  // by the user to another deposit already.
  const claimed = new Set(open.flatMap((t) => (usedDeposits.has(t.id) ? [] : (t.invoiceIds ?? []))));
  const unpaid = balances.filter((b) => (b.invoice.status === 'sent' || b.invoice.status === 'partial') && b.balanceCents > 0 && !claimed.has(b.invoice.id));
  /** The open invoices whose balance is the deposit, in its currency, dated on or before it, and not one the user said it isn't for. */
  const fits = (t: Transaction) =>
    unpaid.filter(
      (b) => b.balanceCents === t.amountCents && b.invoice.currency === currencyOf(t) && t.date >= b.invoice.issueDate && !t.notInvoiceMatch?.includes(`invoice:${b.invoice.id}`)
    );

  return { invoices, invoicesById, payments, balances, owned, currencyOf, currencyOfPayment, byDate, matched, open, pending, cash, sameMoney, inWindow, suggestions, usedDeposits, usedPayments, fits };
}

/** Check a business's invoices and payments against its deposits. See InvoiceReview for what comes out. */
export function reviewInvoices(input: InvoiceReviewInput): InvoiceReview {
  const { businessId, accountsById, today } = input;
  const { invoices, invoicesById, balances, owned, currencyOfPayment, byDate, matched, open, pending, cash, sameMoney, inWindow, suggestions, usedDeposits, usedPayments, fits } =
    matchDeposits(input);

  // The rest of the payments: flagged once their days are over and statements cover them. Covered: up to the
  // last imported row of each account a deposit can go into, the earliest of them, since the deposit can be in
  // any (a card's statement, or a row added by hand, says nothing about chequing). The business's own accounts;
  // with none imported, the ones its deposits are in (a personal account, set on each row).
  const lastImported = new Map<string, string>();
  for (const t of input.transactions) {
    const type = accountsById.get(t.accountId)?.type;
    if (type && DEPOSIT_ACCOUNT_TYPES.has(type) && isImported(t) && t.date > (lastImported.get(t.accountId) ?? '')) lastImported.set(t.accountId, t.date);
  }
  const ownAccounts = [...lastImported].filter(([id]) => accountsById.get(id)?.businessId === businessId);
  const depositAccounts = new Set(owned.filter((t) => t.amountCents > 0).map((t) => t.accountId));
  const covering = ownAccounts.length ? ownAccounts : [...lastImported].filter(([id]) => depositAccounts.has(id));
  // No statement imported: nothing is covered, so every payment waits.
  const coveredTo = covering.reduce((min, [, date]) => (!min || date < min ? date : min), '');
  const dismissed = new Set(input.dismissedPayments ?? []);
  const offered = new Set<string>();
  const paidNoDeposit: PaidNoDeposit[] = [];
  const waiting: InvoicePayment[] = [];
  const unflagged: InvoicePayment[] = [];
  for (const p of pending) {
    if (usedPayments.has(p.id) || dismissed.has(paymentCheckKey(p))) continue;
    if (!FLAGGED.has(p.method)) {
      unflagged.push(p);
      continue;
    }
    const { to } = depositWindow(p);
    if (!(to < today && to <= coveredTo)) {
      waiting.push(p);
      continue;
    }
    const found = open.filter((t) => !usedDeposits.has(t.id) && sameMoney(t, p) && inWindow(t, p)).sort(byDate).slice(0, MAX_CANDIDATES);
    found.forEach((t) => offered.add(t.id));
    paidNoDeposit.push({ payment: p, invoice: invoicesById.get(p.invoiceId), candidates: found });
  }

  // The deposits left: one for an invoice not marked paid yet, one the user tied to an invoice, or another.
  const firstIssue = invoices.reduce((min, i) => (!min || i.issueDate < min ? i.issueDate : min), '');
  const depositUnpaid: DepositUnpaid[] = [];
  const awaitingRecord: InvoiceReview['awaitingRecord'] = [];
  const unmatchedDeposits: Transaction[] = [];
  for (const t of [...open].sort(byDate)) {
    if (usedDeposits.has(t.id) || offered.has(t.id)) continue;
    if (t.invoiceIds?.length) {
      awaitingRecord.push({ deposit: t, invoices: t.invoiceIds.flatMap((id) => invoicesById.get(id) ?? []) });
      continue;
    }
    const owing = fits(t);
    if (owing.length) depositUnpaid.push({ deposit: t, invoices: owing });
    else if (firstIssue && t.date >= firstIssue) unmatchedDeposits.push(t);
  }

  return {
    invoices: balances,
    matched,
    suggestions: suggestions.sort((a, b) => byDate(a.deposit, b.deposit)),
    paidNoDeposit: paidNoDeposit.sort((a, b) => b.payment.date.localeCompare(a.payment.date) || a.payment.id.localeCompare(b.payment.id)),
    waiting,
    depositUnpaid,
    awaitingRecord,
    unmatchedDeposits,
    cash: totals(cash),
    unflagged: { card: totals(unflagged.filter((p) => p.method === 'card')), other: totals(unflagged.filter((p) => p.method === 'other')) },
  };

  function totals(list: InvoicePayment[]): PaymentTotals {
    return { count: list.length, cents: totalsByCurrency(list, currencyOfPayment, (p) => p.amountCents) };
  }
}

/**
 * The deposits the Invoices screen offers as payments on the business's invoices and the user hasn't
 * confirmed yet, each with the invoices it would pay: one suggested for recorded payments (one, or several
 * together), or one of an open invoice's balance (reviewInvoices' depositUnpaid). An open invoice goes to one
 * deposit only, the earliest that fits: when three deposits fit two open invoices of one amount, the third
 * is taken to be a sale of its own. Not the candidates offered for a payment flagged with no deposit: those
 * depend on today and on which statements are imported, and the Invoices screen lists them only once the
 * payment's days are over. Nor a deposit the user tied to invoices (invoiceIds): it's theirs already.
 */
export function possibleInvoicePayments(input: InvoiceMatchInput): Map<string, string[]> {
  const { open, suggestions, fits } = matchDeposits(input);
  const result = new Map<string, string[]>();
  for (const s of suggestions) result.set(s.deposit.id, [...new Set(s.payments.map((p) => p.invoiceId))]);
  const taken = new Set<string>();
  for (const t of [...open].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))) {
    if (result.has(t.id) || t.invoiceIds?.length) continue;
    // The earliest invoice first, as the earliest deposit is.
    const invoice = fits(t)
      .filter((b) => !taken.has(b.invoice.id))
      .sort((a, b) => a.invoice.issueDate.localeCompare(b.invoice.issueDate) || a.invoice.id.localeCompare(b.invoice.id))[0];
    if (!invoice) continue;
    taken.add(invoice.invoice.id);
    result.set(t.id, [invoice.invoice.id]);
  }
  return result;
}

/** Why several payments with no e-Transfer sender are one deposit: cheques, a card payout, or a mix. */
function groupReason(group: InvoicePayment[]): MatchReason {
  if (group.every((p) => p.method === 'cheque')) return 'cheques';
  if (group.every((p) => p.method === 'card')) return 'payout';
  return 'payments';
}

/**
 * The payments (two or more) that add up to the deposit, recorded within GROUP_DAYS of each other: the fewest
 * that do, then the closest to the deposit's day. Never cheques with card payments: a processor's payout is
 * card payments only. Null if none do.
 */
function paymentGroup(payments: InvoicePayment[], deposit: Transaction): InvoicePayment[] | null {
  let best: { group: InvoicePayment[]; days: number } | null = null;
  for (let mask = 1; mask < 1 << payments.length; mask++) {
    const group = payments.filter((_, i) => mask & (1 << i));
    if (group.length < 2 || group.reduce((s, p) => s + p.amountCents, 0) !== deposit.amountCents) continue;
    if (group.some((p) => p.method === 'card') && group.some((p) => p.method === 'cheque')) continue;
    const dates = group.map((p) => p.date).sort();
    if (daysBetween(dates[0], dates[dates.length - 1]) > GROUP_DAYS) continue;
    const days = group.reduce((s, p) => s + Math.abs(daysBetween(p.date, deposit.date)), 0);
    if (!best || group.length < best.group.length || (group.length === best.group.length && days < best.days)) best = { group, days };
  }
  return best ? [...best.group].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)) : null;
}
