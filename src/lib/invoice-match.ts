import { businessOf } from './business';
import { eTransferName, normalizePattern } from './categorize';
import { addDays } from './dates';
import { totalsByCurrency, type CurrencyTotals } from './money';
import { isSplit } from './splits';
import type { Account, AccountType, Business, Category, CreditNote, Currency, Invoice, InvoicePayment, PaymentMethod, Transaction } from './types';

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
/**
 * How far past each end of a period the rows read by possibleInvoicePayments (through withUnconfirmedPayments)
 * must reach. A payment in the period counts as matched only if the deposit that confirms it (invoicePaymentIds)
 * is among the rows; otherwise it's pending, and another deposit of its amount in the period is held out of revenue
 * as its likely payment. That deposit is within the payment's window, up to CHEQUE_DAYS_AFTER or OTHER_DAYS_AFTER
 * after it or ETRANSFER_DAYS or OTHER_DAYS_BEFORE before, or later still for a cheque deposited late, which the user
 * can confirm all the same: so several times the widest window. It's also more than MAX_TRANSFER_DAYS, so the same
 * margin finds the other side of a transfer.
 */
export const MATCH_MARGIN_DAYS = 60;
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
  /** What its issued credit notes take off it, tax included. */
  creditedCents: number;
  /** What's still owed, its total less what's paid and credited: none on a paid or void invoice. */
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
  /** The credit notes on them: what they take off an invoice isn't owed, so no deposit pays it. */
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

/**
 * Each invoice with what's been paid on it, what's been credited (its issued credit notes) and what's owed, newest
 * first. A payment or credit note is on its own business's invoice.
 */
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
  const credited = new Map<string, number>();
  for (const c of creditNotes) {
    if (c.status === 'void') continue;
    const k = key(c.businessId, c.invoiceId);
    credited.set(k, (credited.get(k) ?? 0) + c.totalCents);
  }
  return invoices
    .map((invoice) => {
      const paid = byInvoice.get(key(invoice.businessId, invoice.id)) ?? [];
      const paidCents = paid.reduce((s, p) => s + p.amountCents, 0);
      const creditedCents = credited.get(key(invoice.businessId, invoice.id)) ?? 0;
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
  return nameMatchesWords(printed, clientWords(clientName));
}

/** The words of a client's name nameMatchesClient compares with, company words left out. */
function clientWords(clientName: string): string[] {
  return normalizePattern(clientName).split(' ').filter((w) => w && !COMPANY_WORDS.has(w));
}

function nameMatchesWords(printed: string[], words: string[]): boolean {
  const left = [...words];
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

/** Day numbers of "YYYY-MM-DD" dates, for differences between days (as daysBetween counts them). */
function dayCounter(): (date: string) => number {
  const days = new Map<string, number>();
  return (date) => {
    let n = days.get(date);
    if (n === undefined) {
      n = Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
      days.set(date, n);
    }
    return n;
  };
}

/** Puts each item in the list for its key, keeping the items' order. */
function groupBy<K, T>(items: T[], key: (item: T) => K): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = map.get(k);
    if (list) list.push(item);
    else map.set(k, [item]);
  }
  return map;
}

/**
 * The matching that reviewInvoices and possibleInvoicePayments share: the confirmed matches, the deposits
 * still open, the payments still pending, the suggestions (one payment to one deposit, then several to
 * one), and the open invoices a deposit could pay in full.
 *
 * Runs on every change to the business's rows, with thousands of payments and deposits after a few years, so
 * nothing here compares every payment with every deposit: deposits are looked up by amount, a deposit's payments
 * by date (pending payments sorted, a binary search for the days its windows can reach), open invoices by
 * balance, and each payment's window, each deposit's sender and each client's name are worked out once.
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
  const dayOf = dayCounter();
  const daysApart = (a: string, b: string) => Math.abs(dayOf(b) - dayOf(a));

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

  // Each deposit's e-Transfer sender, read once.
  const printedOf = new Map<Transaction, string[] | null>();
  const printedFor = (t: Transaction) => {
    let printed = printedOf.get(t);
    if (printed === undefined) {
      printed = eTransferName(t.description);
      printedOf.set(t, printed);
    }
    return printed;
  };

  // Senders learned from the confirmed e-Transfers: each sender's name, for the clients of the invoices it paid.
  // Worked out from the matches rather than stored, so a sender who pays for two clients is learned for both,
  // and unmatching a mistaken confirm takes back what it taught.
  const learned = new Map<string, Set<string>>();
  for (const m of matched) {
    const printed = printedFor(m.deposit);
    if (!printed) continue;
    const name = printed.join(' ');
    for (const p of m.payments) {
      const clientId = invoicesById.get(p.invoiceId)?.client.id;
      if (clientId) learned.set(name, (learned.get(name) ?? new Set()).add(clientId));
    }
  }

  const windows = new Map<InvoicePayment, { from: string; to: string }>();
  const windowOf = (p: InvoicePayment) => {
    let w = windows.get(p);
    if (!w) {
      w = depositWindow(p);
      windows.set(p, w);
    }
    return w;
  };

  const open = owned.filter((t) => !t.invoicePaymentIds?.length && isBusinessDeposit(t, businessId, accountsById, businesses, categoriesById));
  const pending = payments.filter((p) => !matchedIds.has(p.id) && p.method !== 'cash');
  const cash = payments.filter((p) => p.method === 'cash' && !matchedIds.has(p.id));
  const sameMoney = (t: Transaction, p: InvoicePayment) =>
    t.amountCents === p.amountCents && currencyOf(t) === currencyOfPayment(p) && !t.notInvoiceMatch?.includes(`payment:${p.id}`);
  const inWindow = (t: Transaction, p: InvoicePayment) => {
    const { from, to } = windowOf(p);
    return t.date >= from && t.date <= to;
  };
  const openByAmount = groupBy(open, (t) => t.amountCents);

  // Client names' words, and who each sender is, worked out once.
  const wordsOf = new Map<string, string[]>();
  const senders = new Map<string, 'learned-name' | 'name' | null>();

  /**
   * Is the e-Transfer's sender the client of the payment's invoice? By a sender confirmed for them before, or
   * their name. A sender confirmed only for other clients may still be this one's (a parent paying for two).
   */
  function sender(printed: string[], p: InvoicePayment): 'learned-name' | 'name' | null {
    const invoice = invoicesById.get(p.invoiceId);
    if (!invoice) return null;
    const name = printed.join(' ');
    const key = `${name}\n${invoice.id}`;
    const known = senders.get(key);
    if (known !== undefined) return known;
    let words = wordsOf.get(invoice.client.name);
    if (!words) {
      words = clientWords(invoice.client.name);
      wordsOf.set(invoice.client.name, words);
    }
    const found = learned.get(name)?.has(invoice.client.id) ? 'learned-name' : nameMatchesWords(printed, words) ? 'name' : null;
    senders.set(key, found);
    return found;
  }

  function reason(t: Transaction, p: InvoicePayment): MatchReason | null {
    if (t.invoiceIds?.includes(p.invoiceId)) return 'confirmed-invoice';
    if (!inWindow(t, p)) return null;
    const printed = printedFor(t);
    if (printed) return BY_SENDER.has(p.method) ? sender(printed, p) : null;
    return p.method === 'cheque' ? 'cheque' : p.method === 'card' ? 'payout' : p.method === 'other' ? 'amount' : null;
  }

  // One payment to one deposit: the surest reason first, then the closest dates. Only deposits of its amount.
  const candidates: MatchSuggestion[] = [];
  for (const p of pending) {
    for (const t of openByAmount.get(p.amountCents) ?? []) {
      const why = sameMoney(t, p) ? reason(t, p) : null;
      if (why) candidates.push({ deposit: t, payments: [p], reason: why, days: daysApart(p.date, t.date) });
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
  // A deposit's payments are those whose windows hold its day: recorded at most `reachBefore` days before it, or
  // `reachAfter` after, so only the pending payments dated in between (by binary search) are looked at.
  const order = new Map(pending.map((p, i) => [p, i]));
  const byPaymentDate = [...pending].sort((a, b) => dayOf(a.date) - dayOf(b.date));
  const paymentDays = byPaymentDate.map((p) => dayOf(p.date));
  let reachBefore = 0;
  let reachAfter = 0;
  for (const p of pending) {
    const { from, to } = windowOf(p);
    reachBefore = Math.max(reachBefore, dayOf(to) - dayOf(p.date));
    reachAfter = Math.max(reachAfter, dayOf(p.date) - dayOf(from));
  }
  const firstOnOrAfter = (day: number) => {
    let lo = 0;
    let hi = paymentDays.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (paymentDays[mid] < day) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  for (const t of [...open].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))) {
    if (usedDeposits.has(t.id)) continue;
    const printed = printedFor(t);
    const kind = (p: InvoicePayment) => (printed ? BY_SENDER.has(p.method) && sender(printed, p) !== null : p.method !== 'etransfer');
    const day = dayOf(t.date);
    const near: InvoicePayment[] = [];
    for (let i = firstOnOrAfter(day - reachBefore); i < byPaymentDate.length && paymentDays[i] <= day + reachAfter; i++) near.push(byPaymentDate[i]);
    const fitting = near
      .filter(
        (p) =>
          !usedPayments.has(p.id) &&
          p.amountCents < t.amountCents &&
          currencyOf(t) === currencyOfPayment(p) &&
          inWindow(t, p) &&
          !t.notInvoiceMatch?.includes(`payment:${p.id}`) &&
          kind(p)
      )
      // In the payments' own order first, so equal ones come out as they always have.
      .sort((a, b) => order.get(a)! - order.get(b)!)
      .sort((a, b) => daysApart(a.date, t.date) - daysApart(b.date, t.date) || a.id.localeCompare(b.id))
      .slice(0, MAX_GROUP_CANDIDATES);
    const group = paymentGroup(fitting, t, dayOf);
    if (group) take({ deposit: t, payments: group, reason: printed ? 'etransfers' : groupReason(group), days: Math.max(...group.map((p) => daysApart(p.date, t.date))) });
  }

  // Open invoices a deposit no payment matches could pay: not marked paid yet, so still owing, and not tied
  // by the user to another deposit already. By balance, so a deposit looks only at those of its amount.
  const claimed = new Set(open.flatMap((t) => (usedDeposits.has(t.id) ? [] : (t.invoiceIds ?? []))));
  const unpaid = balances.filter((b) => (b.invoice.status === 'sent' || b.invoice.status === 'partial') && b.balanceCents > 0 && !claimed.has(b.invoice.id));
  const unpaidByBalance = groupBy(unpaid, (b) => b.balanceCents);
  /** The open invoices whose balance is the deposit, in its currency, dated on or before it, and not one the user said it isn't for. */
  const fits = (t: Transaction) =>
    (unpaidByBalance.get(t.amountCents) ?? []).filter(
      (b) => b.invoice.currency === currencyOf(t) && t.date >= b.invoice.issueDate && !t.notInvoiceMatch?.includes(`invoice:${b.invoice.id}`)
    );

  return { invoices, invoicesById, balances, owned, currencyOfPayment, byDate, matched, open, openByAmount, pending, cash, sameMoney, inWindow, windowOf, suggestions, usedDeposits, usedPayments, fits };
}

/** Check a business's invoices and payments against its deposits. See InvoiceReview for what comes out. */
export function reviewInvoices(input: InvoiceReviewInput): InvoiceReview {
  const { businessId, accountsById, today } = input;
  const { invoices, invoicesById, balances, owned, currencyOfPayment, byDate, matched, open, openByAmount, pending, cash, sameMoney, inWindow, windowOf, suggestions, usedDeposits, usedPayments, fits } =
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
    const { to } = windowOf(p);
    if (!(to < today && to <= coveredTo)) {
      waiting.push(p);
      continue;
    }
    const found = (openByAmount.get(p.amountCents) ?? []).filter((t) => !usedDeposits.has(t.id) && sameMoney(t, p) && inWindow(t, p)).sort(byDate).slice(0, MAX_CANDIDATES);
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
 * that do, then the closest to the deposit's day, then (as when every combination was tried in turn) the one
 * whose bits as a number, payment i being bit i, are lowest. Never cheques with card payments: a processor's
 * payout is card payments only. Null if none do.
 *
 * Searched size by size, smallest first, and a branch is dropped as soon as it can't fit: past the deposit's
 * amount, unable to reach it with what's left (amounts aren't negative), cheques with cards, or too many days
 * apart. So the up to 4,096 combinations of MAX_GROUP_CANDIDATES are mostly never built.
 */
function paymentGroup(payments: InvoicePayment[], deposit: Transaction, dayOf: (date: string) => number): InvoicePayment[] | null {
  const n = payments.length;
  if (n < 2) return null;
  const target = deposit.amountCents;
  const depositDay = dayOf(deposit.date);
  const amounts = payments.map((p) => p.amountCents);
  const days = payments.map((p) => dayOf(p.date));
  const away = days.map((d) => Math.abs(d - depositDay));
  // Pruning on the sum holds only while nothing is negative; a negative amount turns it off.
  const prune = amounts.every((a) => a >= 0);
  // What the payments from i on add up to, so a branch that can't reach the deposit stops.
  const rest = new Array<number>(n + 1).fill(0);
  for (let i = n - 1; i >= 0; i--) rest[i] = rest[i + 1] + amounts[i];

  for (let size = 2; size <= n; size++) {
    let best: { mask: number; days: number } | null = null;
    const search = (start: number, count: number, sum: number, mask: number, first: number, last: number, card: boolean, cheque: boolean, total: number) => {
      if (count === size) {
        if (sum === target && (!best || total < best.days || (total === best.days && mask < best.mask))) best = { mask, days: total };
        return;
      }
      if (prune && sum + rest[start] < target) return;
      for (let i = start; n - i >= size - count; i++) {
        const next = sum + amounts[i];
        if (prune && next > target) continue;
        const isCard = card || payments[i].method === 'card';
        const isCheque = cheque || payments[i].method === 'cheque';
        if (isCard && isCheque) continue;
        const lo = Math.min(first, days[i]);
        const hi = Math.max(last, days[i]);
        if (hi - lo > GROUP_DAYS) continue;
        search(i + 1, count + 1, next, mask | (1 << i), lo, hi, isCard, isCheque, total + away[i]);
      }
    };
    search(0, 0, 0, 0, Infinity, -Infinity, false, false, 0);
    const found = best as { mask: number; days: number } | null;
    if (found) {
      return payments.filter((_, i) => found.mask & (1 << i)).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
    }
  }
  return null;
}
