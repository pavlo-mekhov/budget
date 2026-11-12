import type { Bucket } from '@google-cloud/storage';
import { getFirestore, type DocumentData, type DocumentSnapshot, type Firestore, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { onDocumentWritten } from 'firebase-functions/firestore';
import { HttpsError, onCall } from 'firebase-functions/https';
import { logger } from 'firebase-functions/logger';

import { ID } from './invoice-webhook';
import { mirrorId, mirrorWrites, sameData, taggedBusinesses, type MirrorTarget } from './mirror';
import { enforceAppCheck } from './params';
import { commitAll, copyFile, deleteFile, roleIn } from './spaces';

/**
 * Keeps the mirrors (mirror.ts, README "Mirrors") in step with the rows they copy: the trigger on every write to a
 * user's row, the backfill (syncMirrors, and the migration's last step), and the receipts a mirror shares with its
 * business (shareReceipt). Everything here reads the row as it is now rather than trusting an event's copy of it, so
 * events handled late or out of order still leave each mirror as the row is.
 */

/** Next to the Firestore database (Toronto): a Firestore trigger must be in its database's region. */
const REGION = 'northamerica-northeast2';
/** Rows read per page by the backfill. */
const PAGE = 1000;
/** Rows synced at once by the backfill. */
const PARALLEL = 5;

export interface RowSync {
  /** Mirrors written (new or changed) and deleted. */
  written: number;
  removed: number;
  /** Receipts copied to a business. */
  shared: number;
}

const mirrorRef = (db: Firestore, b: string, uid: string, txId: string) => db.doc(`businesses/${b}/transactions/${mirrorId(uid, txId)}`);

/**
 * Brings the mirrors of user `uid`'s row `txId` in line with the row as it is now: written to each business it's
 * tagged to that's active and where they're owner or bookkeeper, deleted from the rest of `candidates` (businesses
 * it is or was tagged to), except one where they're no longer owner or bookkeeper, whose mirror (and its shared
 * receipt) stays as it was (mirrorWrites). In one transaction with the read of the row, so a change to the row while this runs
 * waits for it, and its own event then syncs again. A mirror that's already right isn't written. Then each mirror's
 * read receipt is shared with its business, and a shared copy no mirror points at any more is deleted.
 */
export async function syncRow(db: Firestore, bucket: Bucket, uid: string, txId: string, candidates: Iterable<string> = []): Promise<RowSync> {
  const rowRef = db.doc(`users/${uid}/transactions/${txId}`);
  const { set, removedReceipts, written, removed } = await db.runTransaction(async (t) => {
    const row = await t.get(rowRef);
    const data = row.exists ? row.data()! : null;
    const accountId = typeof data?.accountId === 'string' && ID.test(data.accountId) ? data.accountId : null;
    const businessIds = [...new Set([...candidates, ...taggedBusinesses(data)])].filter((b) => ID.test(b));
    const refs = [...(accountId ? [db.doc(`users/${uid}/accounts/${accountId}`)] : []), ...businessIds.flatMap((b) => [db.doc(`businesses/${b}`), mirrorRef(db, b, uid, txId)])];
    const snaps = refs.length ? await t.getAll(...refs) : [];
    const account = accountId ? snaps.shift()! : null;
    const businesses = new Map<string, DocumentSnapshot>();
    const existing = new Map<string, DocumentSnapshot>();
    businessIds.forEach((b, i) => {
      businesses.set(b, snaps[2 * i]);
      existing.set(b, snaps[2 * i + 1]);
    });
    const targets = new Map<string, MirrorTarget>([...businesses].map(([b, snap]) => [b, { active: snap.exists && snap.get('status') === 'active', role: roleIn(snap, uid) }]));
    const plan = mirrorWrites({ uid, txId, row: data, account: account?.exists ? account.data()! : null, candidates: businessIds, targets });

    let written = 0;
    let removed = 0;
    // Receipts the business had through this row's mirror that it no longer has: the mirror's gone, or has another now.
    const removedReceipts: { b: string; receiptId: string }[] = [];
    for (const [b, mirror] of plan.set) {
      const before = existing.get(b);
      const oldReceipt: unknown = before?.get('receiptId');
      if (typeof oldReceipt === 'string' && oldReceipt !== mirror.receiptId) removedReceipts.push({ b, receiptId: oldReceipt });
      if (before?.exists && sameData(before.data(), mirror)) continue;
      t.set(mirrorRef(db, b, uid, txId), mirror);
      written++;
    }
    for (const b of plan.remove) {
      const before = existing.get(b);
      if (!before?.exists) continue;
      const oldReceipt: unknown = before.get('receiptId');
      if (typeof oldReceipt === 'string') removedReceipts.push({ b, receiptId: oldReceipt });
      t.delete(before.ref);
      removed++;
    }
    return { set: plan.set, removedReceipts, written, removed };
  });

  let shared = 0;
  for (const [b, mirror] of set) {
    if (mirror.receiptId && (await shareReceipt(db, bucket, uid, mirror.receiptId, b, mirrorId(uid, txId)))) shared++;
  }
  for (const { b, receiptId } of removedReceipts) await unshareReceipt(db, bucket, uid, receiptId, b);
  return { written, removed, shared };
}

/**
 * Shares a read receipt of user `uid` with business `b`, for its mirror `mirrorTxId`: the document (with its result,
 * which the business's GST/HST return reads) and the file are copied to businesses/{b}/receipts/{receiptId}, the
 * file first, so a member never finds a document without one. Only a receipt that's been read: a pending or failed
 * one is shared once readReceipt has read it (it calls syncRow). A copy already up to date isn't copied again, and
 * the business's own receipt (one not shared by this user) is never overwritten. Answers whether it copied.
 */
export async function shareReceipt(db: Firestore, bucket: Bucket, uid: string, receiptId: string, b: string, mirrorTxId: string): Promise<boolean> {
  if (!ID.test(receiptId) || !ID.test(b)) return false;
  const copyRef = db.doc(`businesses/${b}/receipts/${receiptId}`);
  const [source, copy] = await db.getAll(db.doc(`users/${uid}/receipts/${receiptId}`), copyRef);
  if (!source.exists || source.get('status') !== 'read') return false;
  if (copy.exists && copy.get('sharedFrom.uid') !== uid) return false;
  if (copy.exists && copy.get('readAt') === source.get('readAt') && copy.get('transactionId') === mirrorTxId) return false;
  const from: unknown = source.get('path');
  // The path is the user's to write, so it's checked: only their own receipts' folder.
  if (typeof from !== 'string' || !from.startsWith(`users/${uid}/receipts/`)) return false;
  const path = `businesses/${b}/receipts/${receiptId}`;
  if (!(await copyFile(bucket, from, path))) return false;
  const data: DocumentData = {
    transactionId: mirrorTxId,
    path,
    contentType: source.get('contentType') ?? null,
    status: 'read',
    result: source.get('result') ?? null,
    readAt: source.get('readAt') ?? null,
    createdAt: source.get('createdAt') ?? Date.now(),
    sharedFrom: { uid, receiptId },
  };
  await copyRef.set(data);
  // The row may have been untagged, or given another receipt, while this copied: then the copy goes again.
  await unshareReceipt(db, bucket, uid, receiptId, b);
  return true;
}

/**
 * Deletes business `b`'s copy of user `uid`'s receipt (file, then document) unless the mirror it was shared for
 * still has it. Only a copy this user shared: the business's own receipts are never touched.
 */
export async function unshareReceipt(db: Firestore, bucket: Bucket, uid: string, receiptId: string, b: string): Promise<void> {
  if (!ID.test(receiptId) || !ID.test(b)) return;
  const copy = await db.doc(`businesses/${b}/receipts/${receiptId}`).get();
  if (!copy.exists || copy.get('sharedFrom.uid') !== uid) return;
  const mirrorTxId: unknown = copy.get('transactionId');
  const mirror = typeof mirrorTxId === 'string' && ID.test(mirrorTxId) ? await db.doc(`businesses/${b}/transactions/${mirrorTxId}`).get() : null;
  if (mirror?.exists && mirror.get('receiptId') === receiptId) return;
  await deleteFile(bucket, `businesses/${b}/receipts/${receiptId}`);
  await copy.ref.delete();
}

/** Every document of a collection, a page at a time by document ID. */
async function readAll(db: Firestore, path: string): Promise<QueryDocumentSnapshot[]> {
  const out: QueryDocumentSnapshot[] = [];
  let last: QueryDocumentSnapshot | undefined;
  for (;;) {
    let q = db.collection(path).orderBy('__name__').limit(PAGE);
    if (last) q = q.startAfter(last);
    const page = await q.get();
    out.push(...page.docs);
    if (page.size < PAGE) return out;
    last = page.docs[page.docs.length - 1];
  }
}

/** syncRow for each of user `uid`'s rows (by ID, with its candidates), PARALLEL at a time; the counts added up. */
async function syncRows(db: Firestore, bucket: Bucket, uid: string, rows: Map<string, Iterable<string>>): Promise<RowSync> {
  const total: RowSync = { written: 0, removed: 0, shared: 0 };
  const queue = [...rows];
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const r = await syncRow(db, bucket, uid, next[0], next[1]);
        total.written += r.written;
        total.removed += r.removed;
        total.shared += r.shared;
      }
    })
  );
  return total;
}

export interface UserSync extends RowSync {
  /** Rows looked at: the user's tagged rows, and the sources of mirrors they already have. */
  rows: number;
}

/**
 * Every mirror of user `uid`'s rows, made right (syncRow): their rows tagged to a business, and the rows behind the
 * mirrors they have in the businesses they're a member of (to delete those of rows untagged or deleted with no
 * trigger to see it: before it was deployed, or an event lost). Then each active business they own is stamped
 * `mirrorsSyncedAt`, so the app can tell its owner's personal-card expenses are all in it.
 */
export async function syncUserMirrors(db: Firestore, bucket: Bucket, uid: string): Promise<UserSync> {
  const rows = await readAll(db, `users/${uid}/transactions`);
  const candidates = new Map<string, Set<string>>();
  const add = (txId: string, b: string) => candidates.set(txId, new Set([...(candidates.get(txId) ?? []), b]));
  for (const row of rows) for (const b of taggedBusinesses(row.data())) add(row.id, b);
  const memberOf = (await db.collection('businesses').where('memberUids', 'array-contains', uid).get()).docs;
  for (const business of memberOf) {
    const mirrors = await business.ref.collection('transactions').where('mirrorOf.uid', '==', uid).get();
    for (const m of mirrors.docs) {
      const txId: unknown = m.get('mirrorOf.transactionId');
      if (typeof txId === 'string' && ID.test(txId) && m.id === mirrorId(uid, txId)) add(txId, business.id);
    }
  }

  const total: UserSync = { rows: candidates.size, ...(await syncRows(db, bucket, uid, candidates)) };

  const now = Date.now();
  const owned = memberOf.filter((d) => d.get('status') === 'active' && roleIn(d, uid) === 'owner');
  await commitAll(
    db,
    owned.map((d) => (batch) => batch.update(d.ref, { mirrorsSyncedAt: now }))
  );
  return total;
}

/**
 * A user's row written (created, changed or deleted): its mirrors follow. Most rows are tagged to no business,
 * before or after, and stop here without a read. At most 3 instances: a big re-filing queues rather than fanning
 * out. Not retried: a mirror an error leaves behind is put right by the row's next change, or by syncMirrors.
 */
export const mirrorPersonalTransaction = onDocumentWritten({ document: 'users/{uid}/transactions/{txId}', region: REGION, maxInstances: 3 }, async (event) => {
  const before = event.data?.before.exists ? event.data.before.data() : null;
  const after = event.data?.after.exists ? event.data.after.data() : null;
  const candidates = new Set([...taggedBusinesses(before), ...taggedBusinesses(after)]);
  if (!candidates.size) return;
  const { uid, txId } = event.params;
  try {
    await syncRow(getFirestore(), getStorage().bucket(), uid, txId, candidates);
  } catch (e) {
    logger.error('mirrorPersonalTransaction failed', { uid, txId, message: e instanceof Error ? e.message : String(e) });
    throw e;
  }
});

/**
 * A user's account changed its currency or what it belongs to (or was deleted): the mirrors of its rows follow,
 * as each mirror's currency and paid-by account are its account's, and only a personal account's rows are mirrored.
 * The rows themselves weren't written, so mirrorPersonalTransaction doesn't see it. Any other change to an account
 * (its name, its balance) and a new account (no rows yet) stop here without a read. Not retried, like the row
 * trigger: syncMirrors puts right what an error leaves behind.
 */
export const mirrorAccountChange = onDocumentWritten({ document: 'users/{uid}/accounts/{accountId}', region: REGION, maxInstances: 3 }, async (event) => {
  const before = event.data?.before.exists ? event.data.before.data() : null;
  const after = event.data?.after.exists ? event.data.after.data() : null;
  if (!before || (after && before.currency === after.currency && before.businessId === after.businessId)) return;
  const { uid, accountId } = event.params;
  try {
    const db = getFirestore();
    const rows = await db.collection(`users/${uid}/transactions`).where('accountId', '==', accountId).get();
    const tagged = new Map<string, Iterable<string>>();
    for (const row of rows.docs) if (taggedBusinesses(row.data()).size) tagged.set(row.id, []);
    if (tagged.size) await syncRows(db, getStorage().bucket(), uid, tagged);
  } catch (e) {
    logger.error('mirrorAccountChange failed', { uid, accountId, message: e instanceof Error ? e.message : String(e) });
    throw e;
  }
});

/**
 * The backfill (syncUserMirrors) for the caller's own rows: their personal-card business expenses from before the
 * trigger was deployed, or before the business was in a space of its own. Writes only to businesses where the
 * caller may change the money (owner or bookkeeper), so anyone signed in may run it for themselves.
 */
export const syncMirrors = onCall({ region: REGION, timeoutSeconds: 540, memory: '512MiB', maxInstances: 3, enforceAppCheck }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.');
  try {
    return await syncUserMirrors(getFirestore(), getStorage().bucket(), uid);
  } catch (e) {
    logger.error('syncMirrors failed', { uid, message: e instanceof Error ? e.message : String(e) });
    throw new HttpsError('internal', 'Couldn’t bring the businesses up to date. Try again.');
  }
});
