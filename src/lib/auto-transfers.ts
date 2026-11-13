import { matchesPattern } from './categorize';
import { daysBetween } from './dates';
import { accountEditable, moneyHolder } from './members';
import { isMirror } from './mirrors';
import { isSplit } from './splits';
import { MAX_TRANSFER_DAYS, type TransferPair } from './transfers';
import { MAX_AUTO_TRANSFERS, type Account, type AutoTransfer, type Role, type Transaction } from './types';

/**
 * Transfers whose other side is added by itself. A TFSA with a monthly deposit from chequing has no statement
 * worth importing each month: once the user says "Do this every time" on that deposit's "Add the other side", each
 * chequing import adds the deposit's TFSA side and links the two, as the button would. The setting lives on the
 * account the matching rows are on (Account.autoTransfers), and rows match it as they match a learned rule.
 */

/** A shorter pattern than this matches too much: the same floor as a learned rule's. */
export const MIN_AUTO_PATTERN_LENGTH = 3;

/** Which way a row's money goes, as a setting says it. */
export const directionOf = (t: Pick<Transaction, 'amountCents'>): AutoTransfer['direction'] => (t.amountCents < 0 ? 'out' : 'in');

/** One setting per pattern and direction on an account: one transfer can't land in two accounts. */
const sameRule = (a: AutoTransfer, b: Pick<AutoTransfer, 'pattern' | 'direction'>) => a.pattern === b.pattern && a.direction === b.direction;

/**
 * The account's settings with `setting` added, replacing one for the same pattern and direction (another target
 * chosen since). Null when it would make more than MAX_AUTO_TRANSFERS, which firestore.rules refuses: the user
 * removes one first, rather than an older one quietly stopping.
 */
export function withAutoTransfer(list: AutoTransfer[] | undefined, setting: AutoTransfer): AutoTransfer[] | null {
  const next = [...(list ?? []).filter((s) => !sameRule(s, setting)), setting];
  return next.length > MAX_AUTO_TRANSFERS ? null : next;
}

/** The account's settings without this one (same pattern, direction and target). */
export function withoutAutoTransfer(list: AutoTransfer[] | undefined, setting: AutoTransfer): AutoTransfer[] {
  return (list ?? []).filter((s) => !(sameRule(s, setting) && s.toAccountId === setting.toAccountId));
}

/**
 * The setting a row falls under: one going its way whose pattern its description contains, as a learned rule
 * matches (matchesPattern); the longest pattern wins, as among rules. Null when none does.
 */
export function autoTransferFor(t: Pick<Transaction, 'description' | 'amountCents'>, settings: AutoTransfer[] | undefined): AutoTransfer | null {
  const direction = directionOf(t);
  let best: AutoTransfer | null = null;
  for (const s of settings ?? []) {
    if (s.direction !== direction || s.pattern.length <= (best?.pattern.length ?? 0)) continue;
    if (matchesPattern(t.description, s.pattern)) best = s;
  }
  return best;
}

/**
 * Whether a row still needs its other side: a transfer never linked, not one the user said isn't a transfer or
 * has no other side here, not split into spending, and not itself an added side or a business's mirror.
 *
 * Never linked: transferId unset. Every unlink writes null there (freedSide, undoLinkPairs), so a row the user
 * unlinked, now or before auto-transfers existed, isn't linked again behind their back; the user can still link it
 * by hand. That null is also left when the other side was deleted (its account, or an undone import): such a row
 * waits for the review too, rather than getting a new side made up for one the user just took away.
 */
export function awaitsOtherSide(t: Transaction): boolean {
  return (
    t.amountCents !== 0 && t.transferId === undefined && !t.notTransfer && !t.noOtherSide && !isSplit(t) && t.source !== 'transfer' && !isMirror(t)
  );
}

/**
 * Whether `target` may hold the other side of a transfer from `source`, as the Transfers review offers it: another
 * account of the same person's money (moneyHolder) that the user may change. A setting whose target was deleted,
 * or has since moved to another person's money (a business handed on), fails this and is skipped.
 */
export function canTargetAccount(source: Account, target: Account | undefined, roleOf: (businessId: string) => Role | null): target is Account {
  return !!target && target.id !== source.id && accountEditable(target, roleOf) && moneyHolder(target, roleOf) === moneyHolder(source, roleOf);
}

/**
 * Whether an auto-transfer on `source` may fill `target`: as canTargetAccount, and from a business's account only
 * another account of that business. Its bookkeepers import into the source and undo its imports, but can't read
 * the owner's personal accounts or their other businesses: a side there would be skipped on the bookkeeper's
 * imports, and left behind, linked to a deleted row, when they undo the owner's. A personal account may fill one of
 * a business the user owns: only they import into it or undo those imports, and their undo reaches all their spaces
 * (merged-store's undoImport). A one-off "Add the other side" may still go across: whoever adds it can see both
 * accounts, and the side isn't an import's to undo.
 */
export function canAutoTransferTo(source: Account, target: Account | undefined, roleOf: (businessId: string) => Role | null): target is Account {
  return canTargetAccount(source, target, roleOf) && (!source.businessId || target.businessId === source.businessId);
}

/** What applying the settings does: link to a side that's there already, or add one. */
export interface AutoTransferPlan {
  /** Rows whose other side is in the target account already (its statement was imported first): linked to it. */
  pairs: TransferPair[];
  /** Rows with no other side anywhere yet: one is added to the target and linked. */
  add: { t: Transaction; target: Account }[];
}

/** Could `other` be the other side of `t`, as findTransferPairs pairs them? */
function couldPair(t: Transaction, other: Transaction): boolean {
  return (
    other.accountId !== t.accountId &&
    other.amountCents === -t.amountCents &&
    !other.transferId &&
    !other.notTransfer &&
    !isSplit(other) &&
    !isMirror(other) &&
    Math.abs(daysBetween(t.date, other.date)) <= MAX_TRANSFER_DAYS &&
    !t.notTransferWith?.includes(other.id) &&
    !other.notTransferWith?.includes(t.id)
  );
}

/**
 * What the settings do to `rows`, read fresh from the server: each row that awaits its other side and falls under
 * a setting of its account with a target it may still use. `nearby` are the rows on the days around them in every
 * account, so a side that's there already isn't added twice:
 * - one in the target that could pair with the row (equal and opposite, at most MAX_TRANSFER_DAYS apart, neither
 *   linked) is linked to it, the closest first, each used once: the TFSA's statement was imported before chequing's;
 * - with none there but one in another of the person's accounts, the row is left for the Transfers review, which
 *   suggests that pair: a pattern as broad as "INTERNET TRANSFER" also matches money moved elsewhere;
 * - with none anywhere, a side is added to the target.
 * A row linked already is skipped, so applying twice (a retry, another tab) adds nothing more.
 */
export function planAutoTransfers(
  rows: Transaction[],
  nearby: Transaction[],
  accountsById: Map<string, Account>,
  roleOf: (businessId: string) => Role | null
): AutoTransferPlan {
  const plan: AutoTransferPlan = { pairs: [], add: [] };
  const used = new Set<string>();
  const seen = new Set<string>();
  const byDate = [...rows].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  for (const t of byDate) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    const source = accountsById.get(t.accountId);
    if (!source?.autoTransfers?.length || !awaitsOtherSide(t)) continue;
    // Also one whose target is no longer in the source's business (either account moved since): firestore.rules can't check it.
    const usable = source.autoTransfers.filter((s) => canAutoTransferTo(source, accountsById.get(s.toAccountId), roleOf));
    const setting = autoTransferFor(t, usable);
    const target = setting ? accountsById.get(setting.toAccountId) : undefined;
    if (!target) continue;
    const holder = moneyHolder(source, roleOf);
    const candidates = nearby.filter((o) => !used.has(o.id) && couldPair(t, o) && moneyHolder(accountsById.get(o.accountId), roleOf) === holder);
    const inTarget = candidates
      .filter((o) => o.accountId === target.id)
      .sort((a, b) => Math.abs(daysBetween(t.date, a.date)) - Math.abs(daysBetween(t.date, b.date)) || a.id.localeCompare(b.id));
    if (inTarget.length) {
      used.add(inTarget[0].id);
      plan.pairs.push(t.amountCents < 0 ? { out: t, in: inTarget[0], days: Math.abs(daysBetween(t.date, inTarget[0].date)) } : { out: inTarget[0], in: t, days: Math.abs(daysBetween(t.date, inTarget[0].date)) });
    } else if (!candidates.length) {
      plan.add.push({ t, target });
    }
  }
  return plan;
}

/** The settings that fill `accountId` from other accounts, with the account each is on: for the target's Edit sheet. */
export function autoTransfersInto(accounts: Account[], accountId: string): { source: Account; setting: AutoTransfer }[] {
  return accounts.flatMap((source) => (source.autoTransfers ?? []).filter((s) => s.toAccountId === accountId).map((setting) => ({ source, setting })));
}
