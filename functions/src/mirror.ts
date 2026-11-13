/**
 * Mirrors (shared businesses, README "Mirrors"): a business expense paid from someone's own account (a personal
 * card) is that person's row, under users/{uid}, which the business's other members can't see. So the business gets
 * a read-only copy of the business's portion only, businesses/{b}/transactions/m-{uid}-{txId}, kept in step by the
 * mirrorPersonalTransaction trigger (mirror-sync.ts). The person's own row stays the one that's edited; the app
 * leaves out a viewer's own mirrors, as it counts their row itself.
 *
 * Pure: what the copies are, and which to write or delete. No Firebase here, so the unit tests run in plain Node.
 */

export type Currency = 'CAD' | 'USD';
type Data = Record<string, unknown>;

/** The ID of the mirror of user `uid`'s row `txId`, in any business it's mirrored to. */
export const mirrorId = (uid: string, txId: string) => `m-${uid}-${txId}`;

/**
 * The account a mirror is on: no real account, but one the app makes up for each member and currency ("Paid
 * personally by Sam"), so every screen sees the business's money on a business account in the right currency. The
 * currency is in the ID because a person's USD card and CAD card are two such accounts, and each row's currency is
 * its account's (business-summary.ts, hst.ts).
 */
export const paidByAccountId = (businessId: string, uid: string, currency: Currency) => `paid-by:${businessId}:${uid}:${currency}`;

/** What's in a mirror document: the business's portion of the row, and nothing personal (no notes, no other parts). */
export interface MirrorData {
  accountId: string;
  date: string;
  description: string;
  amountCents: number;
  /** The row's category; null when the business's portion is parts (`splits`). */
  categoryId: string | null;
  notes: '';
  source: 'mirror';
  mirrorOf: { uid: string; transactionId: string };
  currency: Currency;
  businessId: string;
  /** The business's parts of a split row, each with its category; their amounts add up to amountCents. */
  splits?: { amountCents: number; categoryId: string | null }[];
  /** The row's receipt (shared with the business once read: shareReceipt). A split purchase shares its whole receipt. */
  receiptId?: string;
  invoicePaymentIds?: string[];
  invoiceIds?: string[];
  notInvoicePayment?: boolean;
  createdAt: number;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** firestore.rules' limits on a row (isValidTransaction), checked again: a mirror is written past the rules. */
const MAX_DESCRIPTION = 500;
const MAX_SPLITS = 20;
const MAX_IDS = 20;

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const idOrNull = (v: unknown): string | null => (typeof v === 'string' && ID.test(v) ? v : null);
const ids = (v: unknown): string[] | undefined => (Array.isArray(v) && v.length && v.length <= MAX_IDS && v.every((x) => typeof x === 'string' && x.length <= 200) ? (v as string[]) : undefined);

/**
 * Whose money a row says it is, or a part of it: a business's ID, null (personal), or undefined (not said: the
 * row's, and a row's, its account's). The same reading as businessOf and expandSplits in the app.
 */
const tagOf = (v: unknown): string | null | undefined => (v === undefined ? undefined : typeof v === 'string' && ID.test(v) ? v : null);

/** The row's parts, as the app counts them (isSplit): a linked transfer's parts are ignored. */
function partsOf(row: Data): Data[] | null {
  const splits = row.splits;
  return Array.isArray(splits) && splits.length && !row.transferId ? (splits.filter((s) => s && typeof s === 'object') as Data[]) : null;
}

/**
 * Every business a row, or any part of it, is tagged to, whether or not it's mirrored now: where a mirror may
 * have to be written, or deleted. Empty for most personal rows, so the trigger stops at once for them.
 */
export function taggedBusinesses(row: Data | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!row) return out;
  const own = tagOf(row.businessId);
  if (own) out.add(own);
  if (Array.isArray(row.splits)) {
    for (const s of row.splits) {
      const tag = s && typeof s === 'object' ? tagOf((s as Data).businessId) : undefined;
      if (tag) out.add(tag);
    }
  }
  return out;
}

/**
 * The mirrors of user `uid`'s row (`tx`, with its ID), by business: a row tagged to a business whole is mirrored
 * whole; a split row's parts that are a business's are mirrored as that business's parts (still parts, so the
 * GST/HST return estimates their tax as it does the payer's: a receipt's tax is the whole purchase's, never a
 * part's). `currency` is the row's account's. Call it only for a row on a personal account: a business account's
 * rows are in the business already. A linked transfer (a draw or a contribution) isn't mirrored: the business's
 * side of it is a row of its own. Nor is a row whose fields can't be a transaction's.
 */
export function mirrorsOf(tx: Data & { id: string }, uid: string, currency: Currency = 'CAD'): Map<string, MirrorData> {
  const out = new Map<string, MirrorData>();
  if (tx.transferId || tx.source === 'mirror') return out;
  const { date, description, amountCents } = tx;
  if (typeof date !== 'string' || !DATE.test(date) || typeof description !== 'string' || !isInt(amountCents)) return out;
  const rowTag = tagOf(tx.businessId) ?? null;

  const base = (businessId: string, amount: number): MirrorData => {
    const data: MirrorData = {
      accountId: paidByAccountId(businessId, uid, currency),
      date,
      description: description.slice(0, MAX_DESCRIPTION),
      amountCents: amount,
      categoryId: null,
      notes: '',
      source: 'mirror',
      mirrorOf: { uid, transactionId: tx.id },
      currency,
      businessId,
      createdAt: isInt(tx.createdAt) ? tx.createdAt : 0,
    };
    const receiptId = idOrNull(tx.receiptId);
    if (receiptId) data.receiptId = receiptId;
    // What the Business tab and the Invoices screen count a deposit by (isInvoicePayment): the same as the payer's row.
    const paymentIds = ids(tx.invoicePaymentIds);
    if (paymentIds) data.invoicePaymentIds = paymentIds;
    const invoiceIds = ids(tx.invoiceIds);
    if (invoiceIds) data.invoiceIds = invoiceIds;
    if (tx.notInvoicePayment === true) data.notInvoicePayment = true;
    return data;
  };

  const parts = partsOf(tx);
  if (!parts) {
    if (rowTag) out.set(rowTag, { ...base(rowTag, amountCents), categoryId: idOrNull(tx.categoryId) });
    return out;
  }
  const byBusiness = new Map<string, { amountCents: number; categoryId: string | null }[]>();
  for (const part of parts.slice(0, MAX_SPLITS)) {
    const tag = tagOf(part.businessId);
    const owner = tag === undefined ? rowTag : tag;
    if (!owner || !isInt(part.amountCents)) continue;
    byBusiness.set(owner, [...(byBusiness.get(owner) ?? []), { amountCents: part.amountCents, categoryId: idOrNull(part.categoryId) }]);
  }
  for (const [businessId, own] of byBusiness) {
    out.set(businessId, { ...base(businessId, own.reduce((s, p) => s + p.amountCents, 0)), splits: own });
  }
  return out;
}

/**
 * Whether a stored document holds the same data as a mirror about to be written, so an edit of the row that
 * doesn't change the business's portion (its notes, say) writes nothing. Maps compare by key, whatever their order.
 */
export function sameData(stored: unknown, next: unknown): boolean {
  if (stored === next) return true;
  if (Array.isArray(stored) || Array.isArray(next)) {
    return Array.isArray(stored) && Array.isArray(next) && stored.length === next.length && stored.every((v, i) => sameData(v, next[i]));
  }
  if (!stored || !next || typeof stored !== 'object' || typeof next !== 'object') return false;
  const a = Object.entries(stored).filter(([, v]) => v !== undefined);
  const b = Object.entries(next).filter(([, v]) => v !== undefined);
  return a.length === b.length && a.every(([k, v]) => sameData(v, (next as Data)[k]));
}

/** A business as the mirror trigger needs it: whether it's in a space of its own, and the payer's role in it. */
export interface MirrorTarget {
  active: boolean;
  role: 'owner' | 'editor' | 'viewer' | null;
}

/**
 * Which mirrors of one row to write and which to delete. `row` is the row now (null: deleted), `account` its
 * account now (null: gone), `candidates` every business it is or was tagged to (taggedBusinesses of the row before
 * and after), and `targets` those businesses (a missing one: deleted). A business gets the mirror while it's active
 * and the payer can change its money (owner or bookkeeper), and loses it there once the row no longer wants it. A
 * business that's gone or not active loses it too. One where the payer is no longer owner or bookkeeper (removed,
 * or made a viewer) is left alone, neither written nor deleted: their mirrors stay as they were, frozen, as the
 * business may have counted them in a return already. Only a personal account's rows are mirrored: one whose
 * account says it's a business's is that business's own row, or the old copy the migration left under the user
 * (until cleanupLegacyBusinessData) of one that's in the business's space.
 */
export function mirrorWrites(input: {
  uid: string;
  txId: string;
  row: Data | null;
  account: Data | null;
  candidates: Iterable<string>;
  targets: Map<string, MirrorTarget>;
}): { set: Map<string, MirrorData>; remove: string[] } {
  const { uid, txId, row, account, targets } = input;
  const personal = !!account && typeof account.businessId !== 'string';
  const currency: Currency = account?.currency === 'USD' ? 'USD' : 'CAD';
  const wanted = row && personal ? mirrorsOf({ ...row, id: txId }, uid, currency) : new Map<string, MirrorData>();
  const set = new Map<string, MirrorData>();
  const remove: string[] = [];
  for (const b of new Set([...input.candidates, ...wanted.keys()])) {
    const target = targets.get(b);
    const mirror = wanted.get(b);
    if (!target?.active) remove.push(b);
    else if (target.role !== 'owner' && target.role !== 'editor') continue;
    else if (mirror) set.set(b, mirror);
    else remove.push(b);
  }
  return { set, remove };
}
