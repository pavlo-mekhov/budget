import { addDays, daysBetween, formatMonth, monthKey, monthRange, todayISO } from './dates';
import {
  allocate,
  balances,
  billDate,
  billsFor,
  myParty,
  pairwiseDebts,
  partiesOf,
  sharesOf,
  type BankLink,
  type Bill,
  type Debt,
  type Group,
  type GroupExpense,
  type PartyId,
  type Settlement,
} from './groups';
import { formatMoney } from './money';
import type { Category, Split, Transaction } from './types';

/**
 * A shared group's money in the member's own books: the bank row they paid a group cost with, or a payment between
 * them and someone in the group, filed so their budget counts only their own share.
 *
 * A cost counts when it's recorded: one they paid counts their share when it's paid, the rest is money owed to them
 * ("Others' share of shared costs", a transfer: neither spending nor income). Their share of a cost someone else
 * paid counts on its day (myShareParts: in the budget only, not a bank row), from the day they joined the group. Money between them and someone in the
 * group, either way, is settling up what's owed (the same transfer category): debts that cancel out need no money
 * to move, and each share still counts once. What it settles of costs from before they joined counts when it's paid
 * (settledFromBefore), as those shares didn't count when they were recorded.
 */

export const SHARED_OTHERS_ID = 'shared-others';
export const SHARED_MINE_ID = 'shared-mine';

/** The personal categories shared costs are filed with, added once the user is in a group (or links a row). */
export const SHARED_CATEGORIES: Omit<Category, 'order' | 'monthlyLimitCents'>[] = [
  { id: SHARED_OTHERS_ID, name: 'Others’ share of shared costs', group: 'transfer' },
  { id: SHARED_MINE_ID, name: 'Your share of shared costs', group: 'needs' },
];

/** The shared categories not among `categories` yet, ready to save after them. */
export function missingSharedCategories(categories: Pick<Category, 'id' | 'order'>[]): Category[] {
  const have = new Set(categories.map((c) => c.id));
  const next = categories.reduce((max, c) => Math.max(max, c.order), -1) + 1;
  return SHARED_CATEGORIES.filter((c) => !have.has(c.id)).map((c, i) => ({ ...c, monthlyLimitCents: null, order: next + i }));
}

/** How a row is filed: what a link changes, and puts back. */
export interface RowFiling {
  categoryId: string | null;
  businessId: string | null;
  splits: Split[] | null;
  noOtherSide: boolean;
}

/** How the row is filed now, to put back when it's unlinked. */
export function linkOf(t: Pick<Transaction, 'id' | 'categoryId' | 'businessId' | 'noOtherSide'>): BankLink {
  return { txId: t.id, before: { categoryId: t.categoryId ?? null, businessId: t.businessId ?? null, noOtherSide: !!t.noOtherSide } };
}

/** The filing a link put back takes the row to: as it was before. */
export function unlinkedFiling(link: BankLink): RowFiling {
  return { categoryId: link.before.categoryId, businessId: link.before.businessId, splits: null, noOtherSide: link.before.noOtherSide };
}

/**
 * One of the user's categories for a group's label ("Groceries" → their Groceries), by name: the same, then one
 * starting with it, then one containing it. Null when none fits. Only needs and wants: a shared cost is spending.
 */
export function guessCategory(label: string, categories: Pick<Category, 'id' | 'name' | 'group'>[]): string | null {
  const l = label.trim().toLowerCase();
  if (!l) return null;
  const spending = categories.filter((c) => c.group === 'needs' || c.group === 'wants');
  const name = (c: { name: string }) => c.name.toLowerCase();
  return (spending.find((c) => name(c) === l) ?? spending.find((c) => name(c).startsWith(l)) ?? spending.find((c) => name(c).includes(l) || l.includes(name(c))))?.id ?? null;
}

/** The category the user's share of a linked cost goes under: the row's own if it's spending, else one for the label. */
export function myCategoryFor(row: Pick<Transaction, 'categoryId'>, link: BankLink | undefined, label: string, categories: Pick<Category, 'id' | 'name' | 'group'>[]): string | null {
  const base = link ? link.before.categoryId : (row.categoryId ?? null);
  const spending = (id: string | null) => !!id && categories.some((c) => c.id === id && (c.group === 'needs' || c.group === 'wants'));
  return spending(base) ? base : (guessCategory(label, categories) ?? (base === SHARED_OTHERS_ID ? null : base));
}

/**
 * How the bank row the user paid a group cost with is filed: their own share on `myCategoryId` (the row's category,
 * or one guessed from the cost's label), a business's share they own filed to that business (its owner's expense,
 * which the app mirrors there), and everyone else's as money owed to them (SHARED_OTHERS_ID). One part: the whole
 * row so; several: a split row. Null when the row isn't this cost (another amount) or the split doesn't add up.
 */
export function costFiling(
  row: Pick<Transaction, 'amountCents' | 'noOtherSide'>,
  expense: Pick<GroupExpense, 'cents' | 'split'>,
  me: PartyId,
  group: Pick<Group, 'parties'>,
  myCategoryId: string | null,
  ownedBusinesses: ReadonlySet<string>
): RowFiling | null {
  if (row.amountCents !== -expense.cents) return null;
  const shares = sharesOf(expense.split, expense.cents);
  if (!shares) return null;
  const parts = new Map<string, { cents: number; categoryId: string | null; businessId: string | null }>();
  const add = (key: string, cents: number, categoryId: string | null, businessId: string | null) => {
    if (!cents) return;
    const p = parts.get(key);
    if (p) p.cents += cents;
    else parts.set(key, { cents, categoryId, businessId });
  };
  for (const [id, cents] of Object.entries(shares)) {
    const party = group.parties[id];
    if (id === me) add('mine', cents, myCategoryId, null);
    else if (party?.kind === 'business' && party.businessId && ownedBusinesses.has(party.businessId)) add(`biz:${party.businessId}`, cents, null, party.businessId);
    else add('others', cents, SHARED_OTHERS_ID, null);
  }
  // Mine first, then businesses', then everyone else's: the order the editor lists them in.
  const rank = (key: string) => (key === 'mine' ? 0 : key === 'others' ? 2 : 1);
  const list = [...parts.entries()].sort(([a], [b]) => rank(a) - rank(b) || (a < b ? -1 : 1)).map(([, p]) => p);
  if (!list.length) return null;
  // All of it owed to them: money out that isn't theirs to count, with no other side here to look for (as a payback).
  if (list.length === 1) return { categoryId: list[0].categoryId, businessId: list[0].businessId, splits: null, noOtherSide: list[0].categoryId === SHARED_OTHERS_ID || !!row.noOtherSide };
  return {
    categoryId: myCategoryId,
    businessId: null,
    splits: list.map((p) => ({ amountCents: -p.cents, categoryId: p.categoryId, ...(p.businessId ? { businessId: p.businessId } : {}) })),
    noOtherSide: !!row.noOtherSide,
  };
}

/**
 * How a payment between the user and someone in a group is filed: either way it settles what's owed, whose shares
 * counted when the costs were recorded, so it's neither spending nor income (SHARED_OTHERS_ID, with no other side to
 * look for: it's someone else's account). What it settles of costs before sharesFrom, whose shares didn't, the
 * budget counts on its day (myShareParts). Null for a payment the user isn't in.
 */
export function paymentFiling(s: Pick<Settlement, 'from' | 'to'>, me: PartyId): RowFiling | null {
  if (s.to === me || s.from === me) return { categoryId: SHARED_OTHERS_ID, businessId: null, splits: null, noOtherSide: true };
  return null;
}

/** What a share part's ID starts with: a '/', which no stored row's ID has (Firestore's can't), nor a split part's. */
const SHARE_PART_PREFIX = 'group-share/';

/** Whether an ID is a share part's (myShareParts): budget figures only, never a row to write. */
export const isSharePartId = (id: string) => id.startsWith(SHARE_PART_PREFIX);

/**
 * The day ("YYYY-MM-DD", on this device's clock) the user's shares of the group's costs count from: the day they last
 * joined it, or for its maker (and anyone who joined before that was recorded) the day it was made.
 */
export function sharesFrom(group: Pick<Group, 'parties' | 'createdAt'>, me: PartyId): string {
  return todayISO(new Date(group.parties[me]?.joinedAt ?? group.createdAt));
}

/**
 * The user's share of each cost someone else paid, as parts for the household budget's category totals: money out on
 * the cost's day, on their own category for its label (else SHARED_MINE_ID). Not bank rows: no account, never in a
 * list to change, nor in anything that looks at charges or balances. A cost they paid any of is left out, as their
 * own bank row counts it; so are groups' businesses (only a person's share is theirs) and costs not loaded yet.
 * Only from the day the user joined (sharesFrom): what they paid toward the group's costs before then, an e-Transfer
 * to whoever paid, is in their bank as spending already. What a payment they linked settles of those costs counts
 * too (settledFromBefore), as it isn't in their bank as spending once it's filed as settling up.
 */
export function myShareParts(
  groups: readonly { group: Group; expenses: GroupExpense[] | null; settlements: Settlement[] | null }[],
  uid: string,
  categories: Pick<Category, 'id' | 'name' | 'group'>[]
): Transaction[] {
  return groups.flatMap(({ group, expenses, settlements }) => {
    const me = myParty(group, uid);
    if (!me || !expenses) return [];
    const from = sharesFrom(group, me);
    const settled = settlements ? settledFromBefore(group, expenses, settlements, me, uid, from) : [];
    return [...expenses.flatMap((e): Transaction[] => {
      if (e.date < from || (e.paidBy[me] ?? 0) > 0) return [];
      const share = sharesOf(e.split, e.cents)?.[me] ?? 0;
      if (share <= 0) return [];
      return [
        {
          id: `${SHARE_PART_PREFIX}${group.id}/${e.id}`,
          accountId: '',
          date: e.date,
          amountCents: -share,
          description: e.description || e.category || group.name,
          categoryId: guessCategory(e.category, categories) ?? SHARED_MINE_ID,
          notes: '',
          source: 'manual',
          createdAt: e.createdAt,
        },
      ];
    }), ...settled];
  });
}

/**
 * The costs before sharesFrom count through the user's bank: an e-Transfer to whoever paid is spending, and a row
 * they paid a cost with counts whole, the others' shares too, until they're paid back. A payment of theirs they've
 * linked is settling up (paymentFiling), in neither, so what it settles of those costs is counted here, as parts like
 * myShareParts' (on "Your share of shared costs", on the payment's day): money out as spending, money in taken off it.
 * What's left of those costs: the user's balance from the costs before then they haven't linked a row to, and the
 * payments before then they haven't linked. Each other payment of theirs, oldest first, settles it as far as it goes
 * in its direction; one they haven't linked is in their bank as it was, so it settles it without counting here.
 */
function settledFromBefore(group: Group, expenses: GroupExpense[], settlements: Settlement[], me: PartyId, uid: string, from: string): Transaction[] {
  const early = (d: GroupExpense | Settlement) => d.date < from && !d.bankLinks?.[uid];
  const mine = settlements.filter((s) => s.from === me || s.to === me);
  // Above 0: owed to the user; below: they owe.
  let left = balances(group.parties, expenses.filter(early), mine.filter(early))[me] ?? 0;
  const later = mine.filter((s) => !early(s)).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.createdAt - b.createdAt));
  const out: Transaction[] = [];
  for (const s of later) {
    const paying = s.from === me;
    const settles = Math.min(s.cents, Math.max(paying ? -left : left, 0));
    if (!settles) continue;
    left += paying ? settles : -settles;
    if (!s.bankLinks?.[uid]) continue;
    out.push({
      id: `${SHARE_PART_PREFIX}${group.id}/${s.id}/before`,
      accountId: '',
      date: s.date,
      amountCents: paying ? -settles : settles,
      description: s.note || group.name,
      categoryId: SHARED_MINE_ID,
      notes: '',
      source: 'manual',
      createdAt: s.createdAt,
    });
  }
  return out;
}

/** Every bank row the user has linked to any group cost or payment, by its ID. */
export function linkedRowIds(docs: { bankLinks?: Record<string, BankLink> }[], uid: string): Set<string> {
  return new Set(docs.flatMap((d) => (d.bankLinks?.[uid] ? [d.bankLinks[uid].txId] : [])));
}

/** The members still in the group, other than the user, who linked a cost or payment to their bank. */
export function otherLinkers(links: Record<string, BankLink> | undefined, uid: string | null, group: Pick<Group, 'memberUids'>): string[] {
  return Object.keys(links ?? {}).filter((u) => u !== uid && group.memberUids.includes(u));
}

const isSharedCategory = (id: string | null | undefined) => id === SHARED_OTHERS_ID || id === SHARED_MINE_ID;

/**
 * Filed the way only a link files a row: split with a part owed by others (costFiling), or whole on what others owe
 * with no other side (costFiling or paymentFiling). Not a whole row on "Your share of shared costs": that's an
 * ordinary needs category the user may pick themselves, and no link files a shared row so.
 */
const linkShaped = (t: Pick<Transaction, 'categoryId' | 'splits' | 'noOtherSide'>) =>
  t.splits?.length ? t.splits.some((s) => s.categoryId === SHARED_OTHERS_ID) : t.categoryId === SHARED_OTHERS_ID && !!t.noOtherSide;

/**
 * The user's rows still filed as a link files them (linkShaped) that no group's cost or payment links any more: left
 * so when a group was deleted, a cost or payment deleted on someone else's phone, or the user left a group. A row the
 * user filed so by hand looks the same, so the caller lets them keep it. `linked`: linkedRowIds of every group the
 * user is in, all loaded. Newest first.
 */
export function strandedRows<T extends Pick<Transaction, 'id' | 'date' | 'categoryId' | 'splits' | 'noOtherSide'>>(rows: readonly T[], linked: ReadonlySet<string>): T[] {
  return rows.filter((t) => !linked.has(t.id) && linkShaped(t)).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/**
 * How a stranded row is put back, how it was filed before it was linked being lost with its link: whole, on the
 * user's own share's category (the part that's neither shared nor a business's), or uncategorized.
 */
export function strandedFiling(t: Pick<Transaction, 'categoryId' | 'splits'>): RowFiling {
  const own = t.splits?.find((s) => !s.businessId && s.categoryId && !isSharedCategory(s.categoryId))?.categoryId;
  return { categoryId: own ?? (isSharedCategory(t.categoryId) ? null : (t.categoryId ?? null)), businessId: null, splits: null, noOtherSide: false };
}

/** How far a bank row's date may be from a cost's or payment's to be offered as the same money. */
export const LINK_DAYS = 10;

/**
 * Bank rows that may be this money: the same amount, in the right direction (out for a cost or a payment the user
 * made, in for one they got), within LINK_DAYS, closest first. `rows`: the ones the user may link (linkableRows).
 */
export function rowMatches(cents: number, date: string, direction: 'out' | 'in', rows: readonly Transaction[]): Transaction[] {
  const amount = direction === 'out' ? -cents : cents;
  return rows
    .filter((t) => t.amountCents === amount && Math.abs(daysBetween(date, t.date)) <= LINK_DAYS)
    .sort((a, b) => Math.abs(daysBetween(date, a.date)) - Math.abs(daysBetween(date, b.date)) || (a.id < b.id ? -1 : 1));
}

/**
 * The rows the user may link to a group: their own personal money (`personal`, from the caller: on a personal
 * account, filed as nobody's business, in CAD, theirs to change), not a linked transfer, not already split, not
 * linked to a group already. Newest first.
 */
export function linkableRows<T extends Pick<Transaction, 'id' | 'date' | 'transferId' | 'splits'>>(rows: readonly T[], personal: (t: T) => boolean, linked: ReadonlySet<string>): T[] {
  return rows.filter((t) => personal(t) && !t.transferId && !t.splits?.length && !linked.has(t.id)).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

export interface CostLinkSuggestion {
  expense: GroupExpense;
  /** The bank row that may be what the user paid it with. */
  row: Transaction;
}

/**
 * Costs the user paid all of, since they joined (sharesFrom), with no bank row of theirs linked yet, each with the
 * closest row that may be it (rowMatches): until it's linked, that row counts whole in their budget, others' shares
 * too. Not a cost that's all theirs (linking changes nothing). Each row for one cost at most; newest first. `rows`:
 * linkableRows.
 */
export function costLinkSuggestions(expenses: readonly GroupExpense[], group: Pick<Group, 'parties' | 'createdAt'>, me: PartyId, uid: string, rows: readonly Transaction[]): CostLinkSuggestion[] {
  const from = sharesFrom(group, me);
  const taken = new Set<string>();
  const out: CostLinkSuggestion[] = [];
  for (const expense of [...expenses].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))) {
    const payers = Object.keys(expense.paidBy);
    if (expense.date < from || expense.bankLinks?.[uid] || payers.length !== 1 || payers[0] !== me) continue;
    const shares = sharesOf(expense.split, expense.cents);
    if (!shares || (shares[me] ?? 0) >= expense.cents) continue;
    const row = rowMatches(expense.cents, expense.date, 'out', rows).find((t) => !taken.has(t.id));
    if (!row) continue;
    taken.add(row.id);
    out.push({ expense, row });
  }
  return out;
}

/* -------------------------------------------------------------- paybacks */

/** An e-Transfer (or the like) as banks word it: what a payment between people looks like. */
const PERSON_PAYMENT = /e-?\s?transfer|interac|\betfr\b|\bemt\b|send money|money request/i;

export interface PaybackSuggestion {
  row: Transaction;
  /** The payment it would be recorded as. */
  from: PartyId;
  to: PartyId;
}

/**
 * Bank rows that look like a payment between the user and someone in the group: an e-Transfer from the last
 * `days` whose description names them (a word of their name, three letters or more), money in from them or out to
 * them. Most recent first; each row once, for the first person it names. `rows`: linkableRows.
 */
export function paybackSuggestions(rows: readonly Transaction[], group: Pick<Group, 'parties'>, me: PartyId, today: string, days = 45): PaybackSuggestion[] {
  const from = addDays(today, -days);
  const people = partiesOf(group)
    .filter((p) => p.kind === 'person' && p.id !== me)
    .map((p) => ({ id: p.id, words: p.name.toLowerCase().split(/[^a-zÀ-ɏ]+/).filter((w) => w.length >= 3) }))
    .filter((p) => p.words.length);
  const out: PaybackSuggestion[] = [];
  for (const row of rows) {
    if (row.date < from || row.date > today || !row.amountCents || !PERSON_PAYMENT.test(row.description)) continue;
    const words = new Set(row.description.toLowerCase().split(/[^a-zÀ-ɏ]+/));
    const person = people.find((p) => p.words.some((w) => words.has(w)));
    if (!person) continue;
    out.push(row.amountCents > 0 ? { row, from: person.id, to: me } : { row, from: me, to: person.id });
  }
  return out.sort((a, b) => (a.row.date < b.row.date ? 1 : a.row.date > b.row.date ? -1 : 0));
}

/* ------------------------------------------------------------- reminders */

export interface BillReminder {
  group: Group;
  bill: Bill;
  date: string;
  /** Its day has passed and it isn't paid. */
  late: boolean;
}

/**
 * The bills the user pays (as themselves) that aren't paid yet this month and fall within `soonDays`, or are late:
 * what the Overview reminds them of. Soonest first.
 */
export function billReminders(groups: { group: Group; bills: Bill[] | null; expenses: GroupExpense[] | null }[], uid: string, today: string, soonDays = 5): BillReminder[] {
  const month = monthKey(today);
  const soon = addDays(today, soonDays);
  const out: BillReminder[] = [];
  for (const { group, bills, expenses } of groups) {
    if (group.archived || !bills || !expenses) continue;
    for (const s of billsFor(month, bills, expenses, today)) {
      if (s.state === 'paid' || group.parties[s.bill.payer]?.uid !== uid) continue;
      if (s.state === 'late' || s.date <= soon) out.push({ group, bill: s.bill, date: billDate(s.bill, month), late: s.state === 'late' });
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/* ------------------------------------------------------------ statements */

class NumberCell {
  constructor(readonly text: string) {}
}
type Cell = string | NumberCell;
/** Text that starts like a formula gets a leading apostrophe, so it's shown, not run. */
const cell = (v: Cell) => {
  const safe = v instanceof NumberCell ? v.text : /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const money = (cents: number) => new NumberCell((cents / 100).toFixed(2));
const csv = (lines: Cell[][]) => lines.map((l) => l.map(cell).join(',')).join('\r\n') + '\r\n';

/** A file name from a group's name and what's in it. */
export function statementFileName(group: Pick<Group, 'name'>, what: string): string {
  const slug = group.name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'group';
  return `${slug}_${what}.csv`;
}

/**
 * A month of a group, to send to everyone in it: each cost (who paid, each one's share), each payment, then what each
 * paid and owed that month, and everyone's balance at its end (all time up to then).
 */
export function monthStatementCsv(group: Group, expenses: GroupExpense[], settlements: Settlement[], month: string): string {
  const { from, to } = monthRange(month);
  const parties = partiesOf(group);
  const name = (id: PartyId) => group.parties[id]?.name ?? 'Someone';
  const inMonth = (d: string) => d >= from && d <= to;
  const costs = expenses.filter((e) => inMonth(e.date)).sort((a, b) => (a.date < b.date ? -1 : 1));
  const payments = settlements.filter((s) => inMonth(s.date)).sort((a, b) => (a.date < b.date ? -1 : 1));
  const lines: Cell[][] = [[`${group.name}: ${formatMonth(month)}`], []];
  lines.push(['Costs'], ['Date', 'What', 'Category', 'Amount', 'Paid by', ...parties.map((p) => `${p.name}'s share`)]);
  const paid = new Map<PartyId, number>();
  const owed = new Map<PartyId, number>();
  for (const e of costs) {
    const shares = sharesOf(e.split, e.cents) ?? {};
    for (const [id, c] of Object.entries(e.paidBy)) paid.set(id, (paid.get(id) ?? 0) + c);
    for (const [id, c] of Object.entries(shares)) owed.set(id, (owed.get(id) ?? 0) + c);
    lines.push([e.date, e.description || e.category || 'Cost', e.category, money(e.cents), Object.keys(e.paidBy).map(name).join(' and '), ...parties.map((p) => (shares[p.id] ? money(shares[p.id]) : ''))]);
  }
  lines.push([], ['Payments'], ['Date', 'From', 'To', 'Amount', 'Note']);
  for (const s of payments) lines.push([s.date, name(s.from), name(s.to), money(s.cents), s.note]);
  const net = balances(group.parties, expenses.filter((e) => e.date <= to), settlements.filter((s) => s.date <= to));
  lines.push([], ['Totals'], ['Who', 'Paid this month', 'Share this month', 'Balance at month end (owed to them)']);
  for (const p of parties) lines.push([p.name, money(paid.get(p.id) ?? 0), money(owed.get(p.id) ?? 0), money(net[p.id] ?? 0)]);
  return csv(lines);
}

/**
 * What a business owes each person who paid its costs from their own pocket, to keep with its records and show its
 * accountant: each loan (a cost split to it and paid by someone), each repayment, and what's left, by lender.
 */
export function loanStatementCsv(group: Group, business: PartyId, expenses: GroupExpense[], settlements: Settlement[]): string {
  const name = (id: PartyId) => group.parties[id]?.name ?? 'Someone';
  const lines: Cell[][] = [[`Loans to ${name(business)} (${group.name})`], [], ['Date', 'Lender', 'What', 'Lent', 'Repaid']];
  type Row = { date: string; lender: PartyId; what: string; lent: number; repaid: number };
  const rows: Row[] = [];
  for (const e of expenses) {
    const share = sharesOf(e.split, e.cents)?.[business];
    if (!share) continue;
    for (const [lender, cents] of Object.entries(allocate(share, e.paidBy))) {
      if (lender !== business) rows.push({ date: e.date, lender, what: e.description || e.category || 'Cost', lent: cents, repaid: 0 });
    }
  }
  for (const s of settlements) if (s.from === business) rows.push({ date: s.date, lender: s.to, what: s.note || 'Repayment', lent: 0, repaid: s.cents });
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  for (const r of rows) lines.push([r.date, name(r.lender), r.what, r.lent ? money(r.lent) : '', r.repaid ? money(r.repaid) : '']);
  const owed: Debt[] = pairwiseDebts(expenses, settlements).filter((d) => d.from === business);
  lines.push([], ['Still owed'], ['Lender', 'Amount']);
  for (const d of owed) lines.push([name(d.to), money(d.cents)]);
  lines.push(['Total', money(owed.reduce((s, d) => s + d.cents, 0))]);
  return csv(lines);
}

/** "$1,234.00 owed to Pavlo, $800.00 to Sam" for a business's loans. */
export function loansText(owed: Debt[], name: (id: PartyId) => string): string {
  return owed.map((d, i) => `${formatMoney(d.cents)} ${i === 0 ? 'owed to ' : 'to '}${name(d.to)}`).join(', ');
}
