import { randomUUID } from 'node:crypto';

import type { Bucket } from '@google-cloud/storage';
import type { DocumentData, DocumentReference, DocumentSnapshot, Firestore, WriteBatch } from 'firebase-admin/firestore';

import { ID, UID } from './invoice-webhook';

/**
 * Spaces (shared businesses): a user's own data under users/{uid}, a business's under businesses/{id}, with the
 * same collections. These move an account between them, and say where the invoice webhook's request goes. The
 * migration, deleteBusiness, moveAccount and the rollback use them (index.ts).
 */

/** Firestore allows 500 writes in a batch; fewer, so a big document or two doesn't hit the request size limit. */
export const BATCH_SIZE = 400;
/** Values in an 'in' filter. */
const IN_LIMIT = 30;

export type Role = 'owner' | 'editor' | 'viewer';

/** A space's path: the business's, or (null) the user's own. */
export const baseOf = (uid: string, businessId: string | null) => (businessId ? `businesses/${businessId}` : `users/${uid}`);

/** The caller's role in a business, from its document; null where they have none. */
export function roleIn(business: DocumentSnapshot | null, uid: string): Role | null {
  const role: unknown = business?.exists ? business.get(`members.${uid}.role`) : null;
  return role === 'owner' || role === 'editor' || role === 'viewer' ? role : null;
}

/**
 * Where an invoiceWebhook request goes. A business in a space of its own ('active') is found by ?b= alone: its secret
 * is businesses/{b}/secrets/webhook and its invoices go there, whatever ?u= says, so a URL made before the
 * migration (?u=&b=) keeps working after it. Any other business is still in its owner's profile (legacy, or migrating,
 * or rolled back): ?u= says whose, as before. Without ?u=, the business document's `ownerUid` (`businessOwner`) does:
 * a URL shown on layout 2 has no ?u=, and after a rollback (or while a new migration copies the business again) the
 * owner's profile is where the business is, with its secret copied back there. `error` is a 400 (a malformed URL);
 * `unauthorized` the 401 every other refusal gets, so the response doesn't tell whether a business exists.
 */
export type WebhookTarget =
  | { kind: 'space'; businessId: string; base: string; secretPath: string }
  | { kind: 'user'; uid: string; businessId: string; base: string; secretPath: string; profilePath: string }
  | { error: string }
  | { unauthorized: string };

export function webhookTarget(u: unknown, b: unknown, businessStatus: unknown, businessOwner?: unknown): WebhookTarget {
  if (typeof b !== 'string' || !ID.test(b)) return { error: 'The URL needs ?b=<business>, as shown in the app.' };
  if (u !== undefined && (typeof u !== 'string' || !UID.test(u))) return { error: 'The URL’s ?u= isn’t a user, as shown in the app.' };
  if (businessStatus === 'active') return { kind: 'space', businessId: b, base: `businesses/${b}`, secretPath: `businesses/${b}/secrets/webhook` };
  // The caller still checks the business is in the profile, so a deleted one is refused all the same.
  const uid = u ?? (typeof businessOwner === 'string' && UID.test(businessOwner) ? businessOwner : undefined);
  if (uid === undefined) return { unauthorized: 'no such business' };
  return { kind: 'user', uid, businessId: b, base: `users/${uid}`, secretPath: `users/${uid}/webhookSecrets/${b}`, profilePath: `users/${uid}` };
}

/** Commits `ops` in batches of BATCH_SIZE, one after another. */
export async function commitAll(db: Firestore, ops: ((batch: WriteBatch) => void)[]) {
  for (let i = 0; i < ops.length; i += BATCH_SIZE) {
    const batch = db.batch();
    ops.slice(i, i + BATCH_SIZE).forEach((op) => op(batch));
    await batch.commit();
  }
}

function chunked<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < values.length; i += size) chunks.push(values.slice(i, i + size));
  return chunks;
}

/** Copies a receipt's file in Storage; one that isn't there (never uploaded, or deleted) is skipped. */
export async function copyFile(bucket: Bucket, from: string, to: string): Promise<boolean> {
  try {
    await bucket.file(from).copy(bucket.file(to));
    return true;
  } catch (e) {
    if ((e as { code?: number })?.code === 404) return false;
    throw e;
  }
}

/**
 * Gives every receipt file of a business or a shared group (`folder`: businesses/{b} or groups/{g}) a new download
 * token, which ends every link handed out before (getDownloadURL): a link is the token, so it would otherwise keep
 * opening the file for whoever has it, even after they're taken out. The app asks for a link each time a receipt is
 * opened, so members still in it notice nothing. A few at a time: a business can have thousands. Returns how many
 * files it went through.
 */
export async function revokeReceiptLinks(bucket: Bucket, folder: string): Promise<number> {
  const [files] = await bucket.getFiles({ prefix: `${folder}/receipts/` });
  for (let i = 0; i < files.length; i += 20) {
    await Promise.all(files.slice(i, i + 20).map((f) => f.setMetadata({ metadata: { firebaseStorageDownloadTokens: randomUUID() } })));
  }
  return files.length;
}

/** Deletes a file in Storage, if it's there. */
export async function deleteFile(bucket: Bucket, path: string) {
  await bucket.file(path).delete({ ignoreNotFound: true });
}

/** Whose money a row in a space is: its own setting, else the space's business (null: personal). */
const ownerInSpace = (row: DocumentData, space: string | null) => (row.businessId !== undefined ? (typeof row.businessId === 'string' ? row.businessId : null) : space);

export interface MoveResult {
  transactions: number;
  imports: number;
  receipts: number;
  files: number;
}

/**
 * Moves an account from one space to another (null: the user's own): the account, its transactions and imports, and
 * the receipts of its rows (the document with its `path` rewritten, and the file copied in Storage). Everything is
 * written to `to` first, then deleted from `from`, so a move cut off half-way leaves copies in both (the app shows
 * the business's copy: merged-store.ts) and running it again finishes it: the account is deleted last, so it's there
 * to be moved again until everything else is gone. IDs don't change, so the links between rows
 * survive. A moved row linked to a transfer whose other side stays behind, in any of `spaces` (where to look for it),
 * gets transferOwner on both sides: whose the other side is.
 *
 * Into the user's own space, its rows and imports there on the account that aren't moving are deleted: they're the
 * old copies a migration left (until cleanupLegacyBusinessData) of ones deleted from the business since, and would
 * otherwise come back as the user's own money, where cleanup no longer looks. Not when running again a move cut off
 * while deleting: the account it wrote there says so, and the rows there are the ones it moved.
 */
export async function moveAccountDocs(
  db: Firestore,
  bucket: Bucket,
  uid: string,
  accountId: string,
  from: string | null,
  to: string | null,
  spaces: (string | null)[]
): Promise<MoveResult> {
  const fromBase = baseOf(uid, from);
  const toBase = baseOf(uid, to);
  const [account, landed] = await db.getAll(db.doc(`${fromBase}/accounts/${accountId}`), db.doc(`${toBase}/accounts/${accountId}`));
  if (!account.exists) throw new Error('That account isn’t there any more.');
  // The migration's old copy of the account says it's the business's; the one this writes, that it's personal.
  const clearOld = to === null && landed.get('businessId') !== null;
  const [txs, imports, oldTxs, oldImports] = await Promise.all([
    db.collection(`${fromBase}/transactions`).where('accountId', '==', accountId).get(),
    db.collection(`${fromBase}/imports`).where('accountId', '==', accountId).get(),
    clearOld ? db.collection(`${toBase}/transactions`).where('accountId', '==', accountId).get() : null,
    clearOld ? db.collection(`${toBase}/imports`).where('accountId', '==', accountId).get() : null,
  ]);
  const movedIds = new Set(txs.docs.map((d) => d.id));
  const movedImports = new Set(imports.docs.map((d) => d.id));
  const receipts = (
    await Promise.all(chunked([...movedIds], IN_LIMIT).map((chunk) => db.collection(`${fromBase}/receipts`).where('transactionId', 'in', chunk).get()))
  ).flatMap((s) => s.docs);

  // The other sides staying behind, wherever they are: a business's copy first, as the app prefers it to an old one
  // the migration left in the user's own space (merged-store.ts). Every copy is told the moved row's new owner.
  const partnerIds = [...new Set(txs.docs.map((d) => d.get('transferId')).filter((id): id is string => typeof id === 'string' && ID.test(id) && !movedIds.has(id)))];
  const partners = new Map<string, { ref: DocumentReference; data: DocumentData; space: string | null }[]>();
  const order = [...spaces.filter((s) => s !== null), ...spaces.filter((s) => s === null)];
  for (const space of partnerIds.length ? order : []) {
    const snaps = await db.getAll(...partnerIds.map((id) => db.doc(`${baseOf(uid, space)}/transactions/${id}`)));
    for (const s of snaps) if (s.exists) partners.set(s.id, [...(partners.get(s.id) ?? []), { ref: s.ref, data: s.data()!, space }]);
  }

  const ops: ((batch: WriteBatch) => void)[] = [];
  for (const d of oldTxs?.docs ?? []) if (!movedIds.has(d.id)) ops.push((b) => b.delete(d.ref));
  for (const d of oldImports?.docs ?? []) if (!movedImports.has(d.id)) ops.push((b) => b.delete(d.ref));
  const { businessId: _, ...accountData } = account.data()!;
  ops.push((b) => b.set(db.doc(`${toBase}/accounts/${accountId}`), to ? accountData : { ...accountData, businessId: null }));
  for (const d of txs.docs) {
    const data = d.data();
    const copies = typeof data.transferId === 'string' ? (partners.get(data.transferId) ?? []) : [];
    if (copies.length) {
      data.transferOwner = ownerInSpace(copies[0].data, copies[0].space);
      // Where it stays, the other side's owner is the moved row's new one.
      for (const copy of copies) ops.push((b) => b.update(copy.ref, { transferOwner: ownerInSpace(d.data(), to) }));
    }
    ops.push((b) => b.set(db.doc(`${toBase}/transactions/${d.id}`), data));
  }
  for (const d of imports.docs) ops.push((b) => b.set(db.doc(`${toBase}/imports/${d.id}`), d.data()));
  let files = 0;
  for (const r of receipts) {
    const path = `${toBase}/receipts/${r.id}`;
    const old: unknown = r.get('path');
    if (typeof old === 'string' && old !== path && (await copyFile(bucket, old, path))) files++;
    ops.push((b) => b.set(db.doc(path), { ...r.data(), path }));
  }
  await commitAll(db, ops);

  // Then gone from where it was: the receipt files first, while their documents still say where they are, and the
  // account last, so a run cut off part-way finds it and the rest when run again.
  for (const r of receipts) {
    const old: unknown = r.get('path');
    if (typeof old === 'string' && old !== `${toBase}/receipts/${r.id}`) await deleteFile(bucket, old);
  }
  await commitAll(db, [...receipts.map((r) => r.ref), ...imports.docs.map((d) => d.ref), ...txs.docs.map((d) => d.ref), account.ref].map((ref) => (b) => b.delete(ref)));
  return { transactions: txs.size, imports: imports.size, receipts: receipts.length, files };
}


const RECEIPT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * A receipt file's space and receipt ID, from its path in Storage: users/{uid}/receipts/{id} (base users/{uid}) or a
 * business's businesses/{b}/receipts/{id} (base businesses/{b}). Null for anything else.
 */
export function spaceReceiptFileOf(name: string): { base: string; receiptId: string } | null {
  const parts = name.split('/');
  if (parts.length !== 4 || !['users', 'businesses'].includes(parts[0]) || parts[2] !== 'receipts') return null;
  const [kind, owner, , receiptId] = parts;
  return (kind === 'users' ? UID : ID).test(owner) && RECEIPT_ID.test(receiptId) ? { base: `${kind}/${owner}`, receiptId } : null;
}
