import { daysInMonth, monthKey } from './dates';
import { randomId } from './hash';
import { MAX_NAME_LENGTH } from './types';

/**
 * Shared groups: money a few people (and businesses) spend together and split, like a household's rent and groceries
 * or a business's start-up costs its founders paid from their own pockets. Everyone in a group can add to it.
 *
 * Firestore: groups/{groupId}, open to the uids in its memberUids, with expenses, settlements (one party paying
 * another back), bills (monthly recurring costs) and joinLinks (an invitation for one party) under it. A group is
 * nobody's space: nothing in it is a bank row, and nothing in it changes a member's budget by itself.
 *
 * A party is someone money is split between: a person (an app user once they join, a name until then) or a business.
 * Amounts are whole cents, CAD.
 */

export type PartyId = string;

export interface Party {
  name: string;
  kind: 'person' | 'business';
  /** The app user who is this person, once they've joined the group; null until then, and for a business. */
  uid: string | null;
  /** For a business: the member who acts for it (its owner), who records what it pays and is paid. */
  actingUid?: string | null;
  /** For a business: its ID in the acting member's app, so their Business tab can find what it owes. */
  businessId?: string | null;
  /** No longer part of new costs (moved out, left): kept so the history and balances still read. */
  inactive?: boolean;
  /** "YYYY-MM-DD": the last day they lived there (moved out). A bill for that month counts only their days. */
  until?: string | null;
  /**
   * When they last joined through a link (epoch ms; the joinGroup function sets it). A record only: their share of
   * every cost counts in their budget, from before they joined too (myShareParts). None for the group's maker, and
   * for anyone who joined before it was recorded.
   */
  joinedAt?: number;
}

/**
 * A group cost or payment as a member's own bank row: which row, and how it was filed before it was linked, to put
 * back when it's unlinked. Keyed by the member's uid: each member's rows are theirs alone.
 */
export interface BankLink {
  txId: string;
  before: { categoryId: string | null; businessId: string | null; noOtherSide: boolean };
}

/** A receipt's file for a group cost, in Storage at groups/{g}/receipts/{expenseId}. */
export interface GroupReceipt {
  contentType: string;
  addedBy: string;
  addedAt: number;
}

/**
 * How a cost is shared. `parts` by party: 'equal', 1 for each party in it; 'percent', basis points (100 = 1%) adding
 * up to 10,000; 'shares', whole numbers of shares (a bigger room: 3, a smaller: 2); 'exact', cents adding up to the cost.
 */
export type SplitMode = 'equal' | 'percent' | 'shares' | 'exact';
export interface SplitRule {
  mode: SplitMode;
  parts: Record<PartyId, number>;
}

export interface Group {
  id: string;
  name: string;
  /** Who made it: they may remove members, and delete it. */
  createdBy: string;
  createdAt: number;
  /** The app users in it (firestore.rules reads this). */
  memberUids: string[];
  parties: Record<PartyId, Party>;
  /** How a new cost is split, unless it says otherwise. */
  defaultSplit: SplitRule;
  archived?: boolean;
  /**
   * Who has left or been taken out, by uid: the party they were. Written as they go (removeMember; firestore.rules
   * make sure, and that it's never changed): someone who left can come back only as who they were (joinGroup).
   */
  formerMembers?: Record<string, PartyId>;
}

export interface GroupExpense {
  id: string;
  /** "YYYY-MM-DD" */
  date: string;
  cents: number;
  description: string;
  /** A label (Rent, Groceries), the group's own; '' for none. */
  category: string;
  /** Who paid, and how much each: adds up to `cents`. */
  paidBy: Record<PartyId, number>;
  split: SplitRule;
  /** Paid as this month's bill (Bill), if it was. */
  billId?: string | null;
  /** "YYYY-MM": the month of the bill it pays. */
  billMonth?: string | null;
  /** The bank row a member paid it with, by their uid. */
  bankLinks?: Record<string, BankLink>;
  /** A photo or PDF of its receipt. */
  receipt?: GroupReceipt | null;
  createdBy: string;
  createdAt: number;
  updatedBy?: string;
  updatedAt?: number;
}

/** One party paying another back (or a business repaying a loan). */
export interface Settlement {
  id: string;
  date: string;
  cents: number;
  from: PartyId;
  to: PartyId;
  note: string;
  /** The bank row it went out of or came into, by the member's uid. */
  bankLinks?: Record<string, BankLink>;
  /**
   * A business's repayment (RepayForm): the payments a lender recorded already that it took in as part of it, by ID,
   * so a later repayment doesn't take them in again (recordedRepayments).
   */
  covers?: string[];
  createdBy: string;
  createdAt: number;
  updatedBy?: string;
  updatedAt?: number;
}

/** A cost that comes every month (rent, internet): who covers it, how it's split, and from which month. */
export interface Bill {
  id: string;
  name: string;
  /** What it usually is; each month's can differ (a utility bill). */
  cents: number;
  /** The day of the month it's due (1–31; a short month's last day for 29–31). */
  day: number;
  /** Who pays it to the landlord or the company. */
  payer: PartyId;
  /** Null: the group's default. */
  split: SplitRule | null;
  category: string;
  /** "YYYY-MM": its first month. */
  from: string;
  /** "YYYY-MM": its last month; null while it goes on. */
  until: string | null;
  createdBy: string;
  createdAt: number;
}

/** An invitation for one person-party: whoever opens the link and signs in becomes that person. */
export interface JoinLink {
  /** The link's secret token, its document's ID. */
  id: string;
  partyId: PartyId;
  groupName: string;
  partyName: string;
  invitedByName: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  status: 'open' | 'used' | 'revoked';
  usedBy?: string;
}

export type GroupDocs = { expenses: GroupExpense; settlements: Settlement; bills: Bill };
export type GroupKind = keyof GroupDocs;

/* -------------------------------------------------------------------- limits */

export const MAX_GROUP_NAME = MAX_NAME_LENGTH;
export const MAX_PARTIES = 12;
export const MAX_GROUP_TEXT = 500;
export const MAX_GROUP_CATEGORY = 60;
export const MAX_GROUP_CENTS = 100_000_000 - 1;
export const BASIS_POINTS = 10_000;
export const MAX_SHARES = 1000;
/** Recorded payments one repayment can take in (Settlement.covers). */
export const MAX_COVERS = 50;
/** How long a join link works. */
export const JOIN_LINK_DAYS = 14;

export const newGroupDocId = () => randomId();
/** A party's ID within its group: short, so the group document stays small. */
export const newPartyId = () => randomId().slice(0, 12);

const PARTY_ID = /^[A-Za-z0-9_-]{1,40}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;
const isCents = (v: unknown, min = 1) => Number.isInteger(v) && (v as number) >= min && (v as number) <= MAX_GROUP_CENTS;
const isText = (v: unknown, max: number) => typeof v === 'string' && v.length <= max;

/* ------------------------------------------------------------------- splits */

/** Every party splitting equally. */
export function equalSplit(partyIds: PartyId[]): SplitRule {
  return { mode: 'equal', parts: Object.fromEntries(partyIds.map((id) => [id, 1])) };
}

/** The parties a split counts (a part above 0), in a stable order. */
export function splitParties(rule: SplitRule): PartyId[] {
  return Object.keys(rule.parts)
    .filter((id) => rule.parts[id] > 0)
    .sort();
}

/**
 * Whole-cent amounts in proportion to `weights` that add up to exactly `cents` (largest remainder: each gets its
 * proportion rounded down, then the cents left over go one each to the largest fractions, ties by ID). Empty when
 * every weight is 0.
 */
export function allocate(cents: number, weights: Record<PartyId, number>): Record<PartyId, number> {
  const ids = Object.keys(weights)
    .filter((id) => weights[id] > 0)
    .sort();
  const total = ids.reduce((s, id) => s + weights[id], 0);
  if (!total) return {};
  const out: Record<PartyId, number> = {};
  const rest: { id: PartyId; frac: number }[] = [];
  let given = 0;
  for (const id of ids) {
    const exact = (cents * weights[id]) / total;
    out[id] = Math.floor(exact);
    given += out[id];
    rest.push({ id, frac: exact - out[id] });
  }
  rest.sort((a, b) => b.frac - a.frac || (a.id < b.id ? -1 : 1));
  for (let i = 0; i < cents - given; i++) out[rest[i % rest.length].id] += 1;
  return out;
}

/**
 * What each party's share of `cents` is under `rule`; null where the rule can't split it (an exact split that doesn't
 * add up to it, percentages that don't make 100%, no one in it).
 */
export function sharesOf(rule: SplitRule, cents: number): Record<PartyId, number> | null {
  const ids = splitParties(rule);
  if (!ids.length) return null;
  const sum = ids.reduce((s, id) => s + rule.parts[id], 0);
  if (rule.mode === 'exact') return sum === cents ? Object.fromEntries(ids.map((id) => [id, rule.parts[id]])) : null;
  if (rule.mode === 'percent' && sum !== BASIS_POINTS) return null;
  const weights = rule.mode === 'equal' ? Object.fromEntries(ids.map((id) => [id, 1])) : Object.fromEntries(ids.map((id) => [id, rule.parts[id]]));
  return allocate(cents, weights);
}

/** Why a split can't be saved, as a sentence; null when it can. */
export function splitProblem(rule: SplitRule, cents: number, parties: Record<PartyId, Party>): string | null {
  const ids = splitParties(rule);
  if (!ids.length) return 'Pick who shares it.';
  if (ids.some((id) => !parties[id])) return 'Someone in the split isn’t in the group any more.';
  const sum = ids.reduce((s, id) => s + rule.parts[id], 0);
  if (rule.mode === 'percent' && sum !== BASIS_POINTS) return `The percentages add up to ${trimNumber(sum / 100)}%, not 100%.`;
  if (rule.mode === 'exact' && sum !== cents) return `The amounts add up to ${(sum / 100).toFixed(2)}, not ${(cents / 100).toFixed(2)}.`;
  return null;
}

/**
 * `rule` as a split editor showing only `shown` changes it (a group's usual split, without anyone moved out).
 * Percentages and exact amounts must add up among those it shows, so a hidden party's part is dropped. Equal and
 * shares keep theirs: weights the shown ones' don't depend on, that still charge them for the days of the month they
 * moved out (proratedSplit) and that new costs leave out (splitOn).
 */
export function shownSplit(rule: SplitRule, shown: PartyId[]): SplitRule {
  if (rule.mode === 'equal' || rule.mode === 'shares' || Object.keys(rule.parts).every((id) => shown.includes(id))) return rule;
  return { mode: rule.mode, parts: Object.fromEntries(Object.entries(rule.parts).filter(([id]) => shown.includes(id))) };
}

const trimNumber = (n: number) => String(Math.round(n * 100) / 100);

/** A split in words, for a list: "Equally", "60% / 40%", "3 : 2 shares", "Exact amounts". */
export function splitLabel(rule: SplitRule, parties: Record<PartyId, Party>): string {
  const ids = splitParties(rule);
  const name = (id: PartyId) => parties[id]?.name ?? 'Someone';
  if (ids.length === 1) return `All ${name(ids[0])}’s`;
  if (rule.mode === 'equal') return ids.length === Object.values(parties).filter((p) => !p.inactive).length ? 'Equally' : `Equally: ${ids.map(name).join(', ')}`;
  if (rule.mode === 'percent') return ids.map((id) => `${name(id)} ${trimNumber(rule.parts[id] / 100)}%`).join(' · ');
  if (rule.mode === 'shares') return ids.map((id) => `${name(id)} ${rule.parts[id]}`).join(' : ') + ' shares';
  return 'Exact amounts';
}

/* ----------------------------------------------------------------- balances */

/**
 * Each party's balance: what they've paid (for costs, and to others in settlements) less what they owe (their shares,
 * and what others paid them back). Above 0: the others owe them; below: they owe. The balances add up to 0. A cost
 * whose split no longer adds up (sharesOf null) counts nothing for anyone, as if it weren't there.
 */
export function balances(parties: Record<PartyId, Party>, expenses: GroupExpense[], settlements: Settlement[]): Record<PartyId, number> {
  const net: Record<PartyId, number> = Object.fromEntries(Object.keys(parties).map((id) => [id, 0]));
  const add = (id: PartyId, cents: number) => (net[id] = (net[id] ?? 0) + cents);
  for (const e of expenses) {
    const shares = sharesOf(e.split, e.cents);
    if (!shares || !paidAddsUp(e)) continue;
    for (const [id, cents] of Object.entries(e.paidBy)) add(id, cents);
    for (const [id, cents] of Object.entries(shares)) add(id, -cents);
  }
  for (const s of settlements) {
    add(s.from, s.cents);
    add(s.to, -s.cents);
  }
  return net;
}

/** Do the amounts paid add up to the cost? */
export function paidAddsUp(e: Pick<GroupExpense, 'paidBy' | 'cents'>): boolean {
  const paid = Object.values(e.paidBy);
  return paid.length > 0 && paid.every((c) => Number.isInteger(c) && c > 0) && paid.reduce((s, c) => s + c, 0) === e.cents;
}

export interface Debt {
  from: PartyId;
  to: PartyId;
  cents: number;
}

/**
 * The fewest payments that settle everyone up (near enough: the biggest debtor pays the biggest creditor, again and
 * again), from the balances. Each party pays or is paid, never both.
 */
export function settleUp(net: Record<PartyId, number>): Debt[] {
  const owes = Object.entries(net)
    .filter(([, c]) => c < 0)
    .map(([id, c]) => ({ id, c: -c }));
  const owed = Object.entries(net)
    .filter(([, c]) => c > 0)
    .map(([id, c]) => ({ id, c }));
  const byAmount = (a: { id: string; c: number }, b: { id: string; c: number }) => b.c - a.c || (a.id < b.id ? -1 : 1);
  const out: Debt[] = [];
  while (owes.length && owed.length) {
    owes.sort(byAmount);
    owed.sort(byAmount);
    const d = owes[0];
    const o = owed[0];
    const cents = Math.min(d.c, o.c);
    out.push({ from: d.id, to: o.id, cents });
    d.c -= cents;
    o.c -= cents;
    if (!d.c) owes.shift();
    if (!o.c) owed.shift();
  }
  return out;
}

/**
 * Who owes whom, pair by pair, from each cost as it was split: each party's share is owed to whoever paid it (in
 * proportion, if several did), less what the pair has paid each other back. Unlike settleUp, it doesn't re-route
 * anything: a business that owes two founders shows each one's part, which is what it repays (repaymentPlan).
 * Only pairs where something is owed, each once (from → to).
 */
export function pairwiseDebts(expenses: GroupExpense[], settlements: Settlement[]): Debt[] {
  const owed = new Map<string, number>();
  const key = (from: PartyId, to: PartyId) => `${from}\u0000${to}`;
  const add = (from: PartyId, to: PartyId, cents: number) => {
    if (from === to || !cents) return;
    owed.set(key(from, to), (owed.get(key(from, to)) ?? 0) + cents);
  };
  for (const e of expenses) {
    const shares = sharesOf(e.split, e.cents);
    if (!shares || !paidAddsUp(e)) continue;
    for (const [debtor, share] of Object.entries(shares)) {
      for (const [payer, cents] of Object.entries(allocate(share, e.paidBy))) add(debtor, payer, cents);
    }
  }
  // Paying someone back takes off what you owe them; past that, they owe you.
  for (const s of settlements) add(s.to, s.from, s.cents);
  const out: Debt[] = [];
  const seen = new Set<string>();
  for (const k of owed.keys()) {
    const [a, b] = k.split('\u0000');
    const pair = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (seen.has(pair)) continue;
    seen.add(pair);
    const net = (owed.get(key(a, b)) ?? 0) - (owed.get(key(b, a)) ?? 0);
    if (net > 0) out.push({ from: a, to: b, cents: net });
    else if (net < 0) out.push({ from: b, to: a, cents: -net });
  }
  return out.sort((x, y) => y.cents - x.cents || (x.from + x.to < y.from + y.to ? -1 : 1));
}

/**
 * The payments "To settle up" suggests, from the balances (`net`) and who owes whom pair by pair (`pairs`, from
 * pairwiseDebts on the same costs and payments). A business pays or is paid exactly what it owes or is owed each
 * party, never someone else's debt: its loans are read pair by pair, and a payment routed through it would leave them
 * showing debts nobody has once everyone's settled. What's left between people is the fewest payments (settleUp).
 */
export function settleUpPlan(parties: Record<PartyId, Party>, net: Record<PartyId, number>, pairs: Debt[]): Debt[] {
  const isBusiness = (id: PartyId) => parties[id]?.kind === 'business';
  const direct = pairs.filter((d) => isBusiness(d.from) || isBusiness(d.to));
  const rest = { ...net };
  for (const d of direct) {
    rest[d.from] = (rest[d.from] ?? 0) + d.cents;
    rest[d.to] = (rest[d.to] ?? 0) - d.cents;
  }
  // A cost several paid for can leave a business a cent off its pairs (rounding): settleUp clears that too.
  const out = new Map<string, Debt>();
  for (const d of [...direct, ...settleUp(rest)]) {
    const k = `${d.from}\u0000${d.to}`;
    out.set(k, { ...d, cents: (out.get(k)?.cents ?? 0) + d.cents });
  }
  return [...out.values()];
}

/**
 * How to share `available` cents between what a party owes each lender (pairwiseDebts from it), in proportion to
 * each one's part, never more than they're owed: a business paying back its founders' loans from its first income.
 */
export function repaymentPlan(available: number, owed: Debt[]): Debt[] {
  const total = owed.reduce((s, d) => s + d.cents, 0);
  if (available <= 0 || !total) return [];
  if (available >= total) return owed.map((d) => ({ ...d }));
  const parts = allocate(available, Object.fromEntries(owed.map((d) => [d.to, d.cents])));
  return owed.map((d) => ({ ...d, cents: parts[d.to] ?? 0 })).filter((d) => d.cents > 0);
}

/* -------------------------------------------------------------------- bills */

/** The day a bill falls on in `month`: its day, or the month's last for a shorter month. */
export function billDate(bill: Pick<Bill, 'day'>, month: string): string {
  return `${month}-${String(Math.min(bill.day, daysInMonth(month))).padStart(2, '0')}`;
}

/** Does the bill come in `month`? */
export function billInMonth(bill: Pick<Bill, 'from' | 'until'>, month: string): boolean {
  return bill.from <= month && (!bill.until || month <= bill.until);
}

export type BillState = 'paid' | 'due' | 'late';
export interface BillStatus {
  bill: Bill;
  month: string;
  date: string;
  state: BillState;
  /** The cost recorded as this month's, once it's paid. */
  expense: GroupExpense | null;
}

/** This month's bills: paid (a cost recorded for it), due (its day hasn't passed) or late. By day. */
export function billsFor(month: string, bills: Bill[], expenses: GroupExpense[], today: string): BillStatus[] {
  const paid = new Map(expenses.filter((e) => e.billId && e.billMonth).map((e) => [`${e.billId}|${e.billMonth}`, e]));
  return bills
    .filter((b) => billInMonth(b, month))
    .map((bill) => {
      const date = billDate(bill, month);
      const expense = paid.get(`${bill.id}|${month}`) ?? null;
      return { bill, month, date, expense, state: (expense ? 'paid' : date < today ? 'late' : 'due') as BillState };
    })
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.bill.name.localeCompare(b.bill.name)));
}

/** What's still to pay of `statuses`: the bills not paid, at their usual amounts. */
export function leftToPay(statuses: BillStatus[]): number {
  return statuses.filter((s) => s.state !== 'paid').reduce((sum, s) => sum + s.bill.cents, 0);
}

/**
 * The days of `month` a party lived there: all of them, or up to the day they moved out (0 if before it). None for
 * one left out with no last day (a business left out, a move-out with no date), as new costs leave them out (splitOn).
 */
export function daysPresent(party: Pick<Party, 'until' | 'inactive'> | undefined, month: string): number {
  const days = daysInMonth(month);
  const until = party?.until;
  if (!until) return party?.inactive ? 0 : days;
  if (until >= `${month}-${String(days).padStart(2, '0')}`) return days;
  if (until < `${month}-01`) return 0;
  return Number(until.slice(8, 10));
}

/**
 * A bill's split for `month`, for those who lived there only part of it (moved out: Party.until): each one's part
 * weighted by the days they were there, as exact amounts of `cents`. Exact amounts are scaled the same way to a month
 * that came to more or less than the bill's usual amount. Unchanged when everyone was there all month (and exact
 * amounts add up to `cents`). Someone gone the whole month is left out; when no one in the split was there, it's
 * shared as if everyone was (as splitOn keeps the usual split when it would leave everyone out). Null when the rule
 * can't split it.
 */
export function proratedSplit(rule: SplitRule, cents: number, parties: Record<PartyId, Party>, month: string): SplitRule | null {
  const ids = splitParties(rule);
  const full = daysInMonth(month);
  const days = Object.fromEntries(ids.map((id) => [id, daysPresent(parties[id], month)]));
  if (!ids.some((id) => days[id])) for (const id of ids) days[id] = full;
  if (ids.every((id) => days[id] === full) && (rule.mode !== 'exact' || ids.reduce((s, id) => s + rule.parts[id], 0) === cents)) return rule;
  // Exact amounts are weights as they are: they add up to the bill's usual amount, not to this.
  const base = rule.mode === 'exact' ? rule.parts : sharesOf(rule, BASIS_POINTS * full);
  if (!base) return null;
  const weights = Object.fromEntries(ids.map((id) => [id, (base[id] ?? 0) * days[id]]));
  const parts = allocate(cents, weights);
  return Object.keys(parts).length ? { mode: 'exact', parts } : null;
}

/**
 * The cost a bill's month comes to, ready to save: its payer, its split (prorated for anyone who moved out that
 * month, and exact amounts scaled to the month's: proratedSplit), its amount (or the one given).
 */
export function billExpense(bill: Bill, month: string, group: Pick<Group, 'defaultSplit'> & Partial<Pick<Group, 'parties'>>, by: string, now: number, cents = bill.cents): GroupExpense {
  const rule = bill.split ?? group.defaultSplit;
  return {
    id: billExpenseId(bill.id, month),
    date: billDate(bill, month),
    cents,
    description: bill.name,
    category: bill.category,
    paidBy: { [bill.payer]: cents },
    split: proratedSplit(rule, cents, group.parties ?? {}, month) || rule,
    billId: bill.id,
    billMonth: month,
    createdBy: by,
    createdAt: now,
  };
}

/** One ID per bill and month, so two members marking it paid at once make one cost, not two. */
export const billExpenseId = (billId: string, month: string) => `bill-${billId}-${month}`;

/* ------------------------------------------------------------------ helpers */

/**
 * The split a new cost on `date` starts from: the group's usual one, without anyone left out of new costs (moved out
 * before then, or set inactive): their part shared among the rest (percentages rescaled to 100%). The usual one when
 * no one's left out, or when everyone would be.
 */
export function splitOn(group: Pick<Group, 'defaultSplit' | 'parties'>, date: string): SplitRule {
  const rule = group.defaultSplit;
  const kept = splitParties(rule).filter((id) => presentOn(group.parties[id], date));
  if (!kept.length || kept.length === splitParties(rule).length) return rule;
  if (rule.mode === 'equal') return equalSplit(kept);
  if (rule.mode === 'percent') return { mode: 'percent', parts: allocate(BASIS_POINTS, Object.fromEntries(kept.map((id) => [id, rule.parts[id]]))) };
  return { mode: rule.mode, parts: Object.fromEntries(kept.map((id) => [id, rule.parts[id]])) };
}

/**
 * Was the party still there on `date`, for a cost or payment that day: not left out, or moved out that day or later
 * (Party.until). One left out with no last day (a business left out) wasn't.
 */
export function presentOn(party: Pick<Party, 'inactive' | 'until'> | undefined, date: string): boolean {
  return !party?.inactive || (!!party.until && party.until >= date);
}

/** The parties a cost or payment on `date` can name: those still there then (presentOn), and any `keep` (already on it). */
export function partiesOn(group: Pick<Group, 'parties'>, date: string, keep: PartyId[] = []): (Party & { id: PartyId })[] {
  return partiesOf(group).filter((p) => presentOn(p, date) || keep.includes(p.id));
}

/** The parties in display order: people, then businesses, each by name; inactive ones last. */
export function partiesOf(group: Pick<Group, 'parties'>): (Party & { id: PartyId })[] {
  return Object.entries(group.parties)
    .map(([id, p]) => ({ ...p, id }))
    .sort((a, b) => Number(!!a.inactive) - Number(!!b.inactive) || (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'person' ? -1 : 1));
}

/** The party the user is in this group; null if they're in it as nobody (shouldn't happen) or not in it. */
export function myParty(group: Pick<Group, 'parties'>, uid: string): PartyId | null {
  return Object.entries(group.parties).find(([, p]) => p.kind === 'person' && p.uid === uid)?.[0] ?? null;
}

/** The parties the user speaks for: themselves, and the businesses they act for. */
export function partiesActedFor(group: Pick<Group, 'parties'>, uid: string): PartyId[] {
  return Object.entries(group.parties)
    .filter(([, p]) => (p.kind === 'person' ? p.uid === uid : p.actingUid === uid))
    .map(([id]) => id);
}

/** The user's own balance across `groups`: what they're owed (above 0) or owe, as themselves. */
export function myTotal(groups: { group: Group; net: Record<PartyId, number> }[], uid: string): number {
  return groups.reduce((sum, { group, net }) => {
    const me = myParty(group, uid);
    return sum + (me ? (net[me] ?? 0) : 0);
  }, 0);
}

/** "This month" by the clock. */
export const thisMonth = (now = new Date()) => monthKey(now);

/* --------------------------------------------------------------- validation */

function isValidSplitRule(v: unknown, parties?: Record<PartyId, unknown>): v is SplitRule {
  if (!v || typeof v !== 'object') return false;
  const r = v as SplitRule;
  if (!['equal', 'percent', 'shares', 'exact'].includes(r.mode) || !r.parts || typeof r.parts !== 'object') return false;
  const entries = Object.entries(r.parts);
  return (
    entries.length >= 1 &&
    entries.length <= MAX_PARTIES &&
    entries.every(([id, n]) => PARTY_ID.test(id) && Number.isInteger(n) && n >= 0 && n <= MAX_GROUP_CENTS && (!parties || id in parties))
  );
}

function isValidParty(v: unknown): v is Party {
  if (!v || typeof v !== 'object') return false;
  const p = v as Party;
  return (
    typeof p.name === 'string' &&
    p.name.trim().length >= 1 &&
    p.name.length <= MAX_GROUP_NAME &&
    (p.kind === 'person' || p.kind === 'business') &&
    (p.uid === null || (typeof p.uid === 'string' && p.uid.length <= 128)) &&
    (p.actingUid == null || typeof p.actingUid === 'string') &&
    (p.businessId == null || typeof p.businessId === 'string') &&
    (p.inactive == null || typeof p.inactive === 'boolean') &&
    (p.until == null || (typeof p.until === 'string' && DATE.test(p.until))) &&
    (p.joinedAt == null || Number.isInteger(p.joinedAt))
  );
}

function isValidBankLinks(v: unknown): boolean {
  if (v == null) return true;
  if (typeof v !== 'object') return false;
  const entries = Object.entries(v as Record<string, BankLink>);
  return (
    entries.length <= MAX_PARTIES &&
    entries.every(
      ([uid, l]) =>
        uid.length <= 128 &&
        !!l &&
        typeof l.txId === 'string' &&
        l.txId.length >= 1 &&
        l.txId.length <= 128 &&
        !!l.before &&
        (l.before.categoryId === null || typeof l.before.categoryId === 'string') &&
        (l.before.businessId === null || typeof l.before.businessId === 'string') &&
        typeof l.before.noOtherSide === 'boolean'
    )
  );
}

const RECEIPT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
function isValidReceipt(v: unknown): boolean {
  if (v == null) return true;
  const r = v as GroupReceipt;
  return typeof r === 'object' && RECEIPT_TYPES.includes(r.contentType) && typeof r.addedBy === 'string' && Number.isInteger(r.addedAt);
}

export function isValidGroup(g: Omit<Group, 'id'>): boolean {
  const parties = Object.entries(g.parties ?? {});
  return (
    typeof g.name === 'string' &&
    g.name.trim().length >= 1 &&
    g.name.length <= MAX_GROUP_NAME &&
    typeof g.createdBy === 'string' &&
    Number.isInteger(g.createdAt) &&
    Array.isArray(g.memberUids) &&
    g.memberUids.length >= 1 &&
    g.memberUids.length <= MAX_PARTIES &&
    parties.length >= 1 &&
    parties.length <= MAX_PARTIES &&
    parties.every(([id, p]) => PARTY_ID.test(id) && isValidParty(p)) &&
    isValidSplitRule(g.defaultSplit, g.parties) &&
    (g.archived == null || typeof g.archived === 'boolean')
  );
}

/**
 * A group as read, without any party out of shape (firestore.rules refuse one; one written before they did is left
 * out): every screen reads every party, so one bad one would break the app for everyone in it.
 */
export function readableGroup<G extends Pick<Group, 'parties'>>(g: G): G {
  const parties = g.parties && typeof g.parties === 'object' ? g.parties : {};
  return { ...g, parties: Object.fromEntries(Object.entries(parties).filter(([id, p]) => PARTY_ID.test(id) && isValidParty(p))) };
}

export function isValidExpense(e: Omit<GroupExpense, 'id'>): boolean {
  return (
    DATE.test(e.date) &&
    isCents(e.cents) &&
    isText(e.description, MAX_GROUP_TEXT) &&
    isText(e.category, MAX_GROUP_CATEGORY) &&
    !!e.paidBy &&
    Object.keys(e.paidBy).length >= 1 &&
    Object.keys(e.paidBy).length <= MAX_PARTIES &&
    paidAddsUp(e) &&
    isValidSplitRule(e.split) &&
    sharesOf(e.split, e.cents) !== null &&
    (e.billId == null || typeof e.billId === 'string') &&
    (e.billMonth == null || MONTH.test(e.billMonth)) &&
    isValidBankLinks(e.bankLinks) &&
    isValidReceipt(e.receipt) &&
    typeof e.createdBy === 'string' &&
    Number.isInteger(e.createdAt)
  );
}

export function isValidSettlement(s: Omit<Settlement, 'id'>): boolean {
  return (
    DATE.test(s.date) &&
    isCents(s.cents) &&
    PARTY_ID.test(s.from) &&
    PARTY_ID.test(s.to) &&
    s.from !== s.to &&
    isText(s.note, MAX_GROUP_TEXT) &&
    isValidBankLinks(s.bankLinks) &&
    (s.covers == null || (Array.isArray(s.covers) && s.covers.length <= MAX_COVERS && s.covers.every((id) => typeof id === 'string' && id.length >= 1 && id.length <= 128))) &&
    typeof s.createdBy === 'string' &&
    Number.isInteger(s.createdAt)
  );
}

export function isValidBill(b: Omit<Bill, 'id'>): boolean {
  return (
    typeof b.name === 'string' &&
    b.name.trim().length >= 1 &&
    b.name.length <= MAX_GROUP_NAME &&
    isCents(b.cents) &&
    Number.isInteger(b.day) &&
    b.day >= 1 &&
    b.day <= 31 &&
    PARTY_ID.test(b.payer) &&
    (b.split === null || (isValidSplitRule(b.split) && splitParties(b.split).length > 0)) &&
    isText(b.category, MAX_GROUP_CATEGORY) &&
    MONTH.test(b.from) &&
    (b.until === null || (MONTH.test(b.until) && b.until >= b.from)) &&
    typeof b.createdBy === 'string' &&
    Number.isInteger(b.createdAt)
  );
}

export const GROUP_VALIDATORS: { [K in GroupKind]: (d: Omit<GroupDocs[K], 'id'>) => boolean } = {
  expenses: isValidExpense,
  settlements: isValidSettlement,
  bills: isValidBill,
};

/** The join link's group and token (/join-group?g=…&t=…), checked; null where either is missing or malformed. */
export function joinGroupParams(g: unknown, t: unknown): { groupId: string; token: string } | null {
  const one = (v: unknown) => (Array.isArray(v) ? v[0] : v);
  const groupId = one(g);
  const token = one(t);
  return typeof groupId === 'string' && typeof token === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(groupId) && /^[A-Za-z0-9_-]{20,128}$/.test(token) ? { groupId, token } : null;
}

/** A link still usable: open, and not expired. */
export const linkOpen = (l: Pick<JoinLink, 'status' | 'expiresAt'>, now: number) => l.status === 'open' && l.expiresAt > now;
