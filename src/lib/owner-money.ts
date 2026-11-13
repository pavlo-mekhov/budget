import { businessOf } from './business';
import { ownerTransfer } from './business-summary';
import { CASH_TYPES, forecastAccounts, startingBalance } from './forecast';
import { isMirror, rowCurrency } from './mirrors';
import { formatMoney } from './money';
import { invoiceBasis, isInvoicePayment } from './revenue-basis';
import type { TaxReserve } from './tax-reserve';
import type { Account, Business, BusinessAccess, Category, Currency, Invoice, InvoicePayment, Transaction } from './types';

/**
 * The owner's money in a business, all time, and what they can take out of it now. A sole proprietor and their
 * business are one person for tax, so there are no loans between them: money they move into the business is a
 * contribution, and money they take out is a draw. Neither is income or an expense, and a draw is never taxed: the
 * tax is on the business's net income, whether it's taken out or left in. So "how much can I take out tax free" is
 * all of it; what's worth knowing is how much the business can spare once the tax it owes is kept back.
 */

export interface OwnerMoneyRows {
  /** Money put in from the owner, all time, in CAD accounts. */
  contributionsCents: number;
  /** Money taken out by the owner (draws), all time, in CAD accounts. */
  drawsCents: number;
  /** The business's costs the owner paid with their own money, in CAD (PaidPersonally.paidCents). */
  paidPersonallyCents: number;
  /** The business's money that landed in the owner's own accounts, in CAD (PaidPersonally.receivedCents). */
  receivedPersonallyCents: number;
  /** The same in accounts in other currencies, by currency: not counted above, as there's no FX conversion yet. */
  otherCurrencies: { currency: Currency; inCents: number; outCents: number }[];
}

/** Whose money a business is: its owner, and whether the person looking is them. */
export interface OwnerOf {
  ownerUid: string;
  viewerIsOwner: boolean;
}

/** OwnerOf for a business as the user sees it. */
export const ownerOf = (business: Pick<BusinessAccess, 'ownerUid' | 'role'>): OwnerOf => ({ ownerUid: business.ownerUid, viewerIsOwner: business.role === 'owner' });

export interface PaidPersonally {
  /**
   * The owner's money that went into the business without a transfer, in CAD: put in, as if they'd moved it over
   * first. The business's costs paid from the owner's own accounts, and the owner's money landing in the business's.
   */
  paidCents: number;
  /**
   * The business's money that went to the owner without a transfer, in CAD: taken out. A refund or a client's payment
   * landing in the owner's own accounts, and a personal purchase on the business's card or account, filed as personal.
   */
  receivedCents: number;
  /** The same in other currencies, by currency, not counted above. */
  otherCurrencies: { currency: Currency; inCents: number; outCents: number }[];
}

/**
 * Whether a row filed to the business moved the owner's own money rather than the business's: a row on one of the
 * owner's personal accounts filed to the business (only the owner sees those: a member sees their copies, the
 * mirrors), or a mirror of one of the owner's rows. A mirror of another member's row is that member's money, owed
 * back to them, not the owner's; a member's own personal row filed to the business is theirs too.
 */
function onOwnersMoney(t: Transaction, accountsById: Map<string, Pick<Account, 'businessId'>>, who: OwnerOf): boolean {
  if (isMirror(t)) return t.mirrorOf?.uid === who.ownerUid;
  const account = accountsById.get(t.accountId);
  return who.viewerIsOwner && !!account && account.businessId == null;
}

/**
 * Whether a row moved money between the owner and the business without a transfer: 'in' for the owner's money going
 * into the business, 'out' for the business's going to the owner. Two kinds, each the other's mirror image:
 * - filed to the business, on the owner's own money (onOwnersMoney): a cost paid from it is 'in', the business's
 *   money paid into it (a refund, a client paying them) is 'out';
 * - on one of the business's own accounts, filed as personal: a personal purchase on its card is 'out', the owner's
 *   money landing in it is 'in'.
 * Null for any other row. A transfer isn't one: a transfer between the owner and the business is counted on the
 * business's side (ownerTransfer).
 */
function personalFlow(
  t: Transaction,
  categoriesById: Map<string, Category>,
  accountsById: Map<string, Pick<Account, 'businessId'>>,
  businesses: Pick<Business, 'id'>[],
  businessId: string,
  who: OwnerOf
): 'in' | 'out' | null {
  // "Pay from your business" is the owner's side of a draw, counted on the business's side, whoever it's filed to.
  if (t.transferId || t.categoryId === 'owner-draw' || (t.categoryId && categoriesById.get(t.categoryId)?.group === 'transfer')) return null;
  if (t.amountCents === 0) return null;
  const owner = businessOf(t, accountsById, businesses);
  if (owner === businessId) return onOwnersMoney(t, accountsById, who) ? (t.amountCents < 0 ? 'in' : 'out') : null;
  // Filed as personal explicitly (businessId null): businessOf is null too for a row filed to a business the viewer
  // can't open, which is between two businesses, not the owner's.
  if (t.businessId === null && !isMirror(t) && accountsById.get(t.accountId)?.businessId === businessId) return t.amountCents < 0 ? 'out' : 'in';
  return null;
}

/**
 * Money that moved between the owner and `businessId` without a transfer (personalFlow): dated in `year` when given,
 * else all time. A sole proprietor paying a business cost from their own pocket has put that money in, just as if
 * they'd moved it to the business first and paid from there; a client paying them personally, or a personal purchase
 * on the business's card, is money they've taken out.
 */
export function paidPersonally(
  parts: Transaction[],
  categories: Category[],
  accountsById: Map<string, Pick<Account, 'businessId' | 'currency'>>,
  businesses: Pick<Business, 'id'>[],
  businessId: string,
  who: OwnerOf,
  year?: string
): PaidPersonally {
  const categoriesById = new Map(categories.map((c) => [c.id, c]));
  const result: PaidPersonally = { paidCents: 0, receivedCents: 0, otherCurrencies: [] };
  const other = new Map<Currency, PaidPersonally['otherCurrencies'][number]>();
  for (const t of parts) {
    if (year && t.date.slice(0, 4) !== year) continue;
    const flow = personalFlow(t, categoriesById, accountsById, businesses, businessId, who);
    if (!flow) continue;
    const cents = Math.abs(t.amountCents);
    const currency = rowCurrency(t, accountsById);
    if (currency === 'CAD') {
      if (flow === 'in') result.paidCents += cents;
      else result.receivedCents += cents;
      continue;
    }
    const total = other.get(currency) ?? { currency, inCents: 0, outCents: 0 };
    if (flow === 'in') total.inCents += cents;
    else total.outCents += cents;
    other.set(currency, total);
  }
  result.otherCurrencies = [...other.values()].sort((a, b) => a.currency.localeCompare(b.currency));
  return result;
}

/**
 * Every contribution and draw the business's rows hold, whatever their date: the rows summarizeBusiness counts as
 * the owner's for a year (ownerTransfer), so the totals of every year add up to these (but for a linked transfer whose
 * sides are dated further apart than the year's margin, which only these see as the owner's). `parts` are all the rows
 * (split rows as their parts, as summarizeBusiness takes them), so the other side of a linked transfer is there.
 *
 * As in summarizeBusiness, a deposit that pays an invoice of a business counting revenue from invoices is the
 * invoice's money, not a contribution, whatever its category. summarizeBusiness also holds out deposits that may pay
 * an invoice, not confirmed yet (withUnconfirmedPayments), but none of those is a transfer: they're on the sales
 * line and never linked (isBusinessDeposit), so they're not looked for here.
 */
export function ownerMoneyAllTime(
  parts: Transaction[],
  categories: Category[],
  accountsById: Map<string, Pick<Account, 'businessId' | 'currency'>>,
  businesses: Pick<Business, 'id' | 'revenueBasis' | 'revenueBasisFrom'>[],
  businessId: string,
  who: OwnerOf,
  options: { invoices?: Invoice[]; payments?: InvoicePayment[] } = {}
): OwnerMoneyRows {
  const basis = invoiceBasis(businesses, options.invoices, options.payments);
  const categoriesById = new Map(categories.map((c) => [c.id, c]));
  const byId = new Map(parts.map((t) => [t.id, t]));
  const owner = (t: Transaction) => businessOf(t, accountsById, businesses);
  const personal = paidPersonally(parts, categories, accountsById, businesses, businessId, who);
  const result: OwnerMoneyRows = {
    contributionsCents: 0,
    drawsCents: 0,
    paidPersonallyCents: personal.paidCents,
    receivedPersonallyCents: personal.receivedCents,
    otherCurrencies: [],
  };
  const other = new Map<Currency, OwnerMoneyRows['otherCurrencies'][number]>(personal.otherCurrencies.map((c) => [c.currency, { ...c }]));
  for (const t of parts) {
    if (owner(t) !== businessId || isInvoicePayment(basis, t, businessId)) continue;
    const transfer = ownerTransfer(t, t.categoryId ? categoriesById.get(t.categoryId) : undefined, byId, owner, businessId);
    if (transfer !== 'contribution' && transfer !== 'draw') continue;
    const currency = rowCurrency(t, accountsById);
    if (currency === 'CAD') {
      if (transfer === 'contribution') result.contributionsCents += t.amountCents;
      else result.drawsCents -= t.amountCents;
      continue;
    }
    const total = other.get(currency) ?? { currency, inCents: 0, outCents: 0 };
    if (transfer === 'contribution') total.inCents += t.amountCents;
    else total.outCents -= t.amountCents;
    other.set(currency, total);
  }
  result.otherCurrencies = [...other.values()].sort((a, b) => a.currency.localeCompare(b.currency));
  return result;
}

export interface OwnerMoney {
  /** Put in, all time: before the app and since. */
  putInCents: number;
  /** Taken out, all time: before the app and since. */
  takenOutCents: number;
  /** Put in less taken out: negative once more has been taken out than put in (profit taken out). */
  netCents: number;
  /** What the owner said they put in and took out before the app's records start (Business.putInBeforeCents). */
  before: { putInCents: number; takenOutCents: number };
  /** What the app's rows hold (ownerMoneyAllTime). */
  rows: OwnerMoneyRows;
}

/**
 * The all-time totals: the rows' contributions and draws, and the business's costs paid with the owner's own money
 * (and its money paid to them), with the amounts from before the app added.
 */
export function ownerMoney(rows: OwnerMoneyRows, business: Pick<Business, 'putInBeforeCents' | 'takenOutBeforeCents'>): OwnerMoney {
  const before = { putInCents: business.putInBeforeCents ?? 0, takenOutCents: business.takenOutBeforeCents ?? 0 };
  const putInCents = before.putInCents + rows.contributionsCents + rows.paidPersonallyCents;
  const takenOutCents = before.takenOutCents + rows.drawsCents + rows.receivedPersonallyCents;
  return { putInCents, takenOutCents, netCents: putInCents - takenOutCents, before, rows };
}

/**
 * What the net figure means, in a sentence: `own` for the owner's own business ("you"), else about its owner, by
 * name, for a bookkeeper or accountant. Taking more out than was put in is taking out profit, which is taxed as the
 * business's income on the owner's return whether it's taken out or not, so taking it out adds no tax.
 */
export function netNote(netCents: number, who: { own: boolean; ownerName: string }): string {
  const amount = formatMoney(Math.abs(netCents));
  const you = who.own;
  const subject = you ? 'You’ve' : `${who.ownerName} has`;
  if (netCents > 0) {
    return `${subject} put in ${amount} more than ${you ? 'you’ve' : 'they’ve'} taken out. Taking it back out is a draw like any other: not taxed.`;
  }
  if (netCents < 0) {
    return (
      `${subject} taken out ${amount} more than ${you ? 'you' : 'they'} put in: that’s the business’s profit, taken out. ` +
      `It adds no tax: profit is taxed as income on ${you ? 'your' : 'their'} return whether ${you ? 'you take' : 'they take'} it out or leave it in.`
    );
  }
  return `${subject} taken out exactly what ${you ? 'you' : 'they'} put in.`;
}

export interface SafeToTakeOut {
  /**
   * The businesses' cash now: their CAD chequing, savings and cash accounts, less what their CAD credit cards owe
   * (forecastAccounts and startingBalance, as the Plan tab's forecast counts money). Loans and investment accounts
   * aren't cash, and aren't counted.
   */
  cashCents: number;
  /** cashCents by business, in the order the businesses were given. */
  byBusiness: { businessId: string; cents: number }[];
  /** The tax set-aside's GST/HST not yet due (TaxReserve items of kind 'hst'). */
  hstCents: number;
  /** The tax set-aside's income tax and CPP not yet due (TaxReserve items of kind 'income'). */
  incomeTaxCents: number;
  /**
   * What's already in the tax savings account, when it isn't one of the accounts counted as cash, up to the tax:
   * that tax is kept aside already, so it isn't kept back from the business's cash again. When the tax savings
   * account is one of the business's own, its money is in cashCents already, and this is 0.
   */
  savedCents: number;
  /** cashCents − hstCents − incomeTaxCents + savedCents, when that's positive; else 0. */
  availableCents: number;
  /** How far the cash falls short of the tax when it does; else 0. */
  shortCents: number;
  /** The businesses' cash accounts and cards in other currencies, by currency: not counted, as there's no FX conversion yet. */
  otherCurrencies: { currency: Currency; cents: number; count: number }[];
}

/**
 * What the owner can take out of their businesses now without leaving them short of the tax they owe: the cash in
 * the businesses' accounts, less the GST/HST and the income tax and CPP the tax set-aside keeps for them (taxReserve,
 * the same figures as the Business and Plan tabs show), except what the tax savings account already holds toward them.
 *
 * Together for `businessIds`, every business the person owns: the tax set-aside is the person's, across all of them
 * (one return, and one GST/HST registration covers every business), so splitting it between businesses would be a
 * guess, and a share that looks spare in one business may be needed to cover another's tax. `accounts` are the
 * person's own (ownAccounts); `now` is each one's balance now (computedBalance), else its stored balance is used.
 * The draw itself is never taxed: this only says what the businesses can spare.
 */
export function safeToTakeOut(input: {
  accounts: Pick<Account, 'id' | 'type' | 'currency' | 'balanceCents' | 'businessId'>[];
  businessIds: string[];
  now: Map<string, number>;
  reserve: Pick<TaxReserve, 'items' | 'savings'>;
  savingsAccountId: string | null | undefined;
}): SafeToTakeOut {
  const { reserve, now } = input;
  const ids = new Set(input.businessIds);
  const theirs = input.accounts.filter((a) => a.businessId != null && ids.has(a.businessId));
  const cash = forecastAccounts(theirs);
  const byBusiness = input.businessIds.map((businessId) => ({ businessId, cents: startingBalance(cash.filter((a) => a.businessId === businessId), now).cents }));
  const cashCents = byBusiness.reduce((s, b) => s + b.cents, 0);

  const sum = (kind: 'hst' | 'income') => reserve.items.filter((i) => i.kind === kind).reduce((s, i) => s + i.cents, 0);
  const hstCents = sum('hst');
  const incomeTaxCents = sum('income');
  const inCash = !!input.savingsAccountId && cash.some((a) => a.id === input.savingsAccountId);
  const savedCents = reserve.savings && !inCash ? Math.min(Math.max(reserve.savings.balanceCents, 0), hstCents + incomeTaxCents) : 0;
  const left = cashCents - hstCents - incomeTaxCents + savedCents;

  const other = new Map<Currency, SafeToTakeOut['otherCurrencies'][number]>();
  for (const a of theirs) {
    if (a.currency === 'CAD' || !(CASH_TYPES.has(a.type) || a.type === 'credit')) continue;
    const total = other.get(a.currency) ?? { currency: a.currency, cents: 0, count: 0 };
    total.cents += startingBalance([a], now).cents;
    total.count++;
    other.set(a.currency, total);
  }

  return {
    cashCents,
    byBusiness,
    hstCents,
    incomeTaxCents,
    savedCents,
    availableCents: Math.max(left, 0),
    shortCents: Math.max(-left, 0),
    otherCurrencies: [...other.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
  };
}
