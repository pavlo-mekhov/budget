import Anthropic from '@anthropic-ai/sdk';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldPath, FieldValue, getFirestore, type DocumentReference } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { onDocumentDeleted, onDocumentUpdated } from 'firebase-functions/firestore';
import { HttpsError, onCall, onRequest } from 'firebase-functions/https';
import { logger } from 'firebase-functions/logger';
import { onSchedule } from 'firebase-functions/scheduler';

import { isReportContentType, MAX_REPORT_BYTES, parseCspReports } from './csp-report';
import {
  authenticateWebhook,
  creditNoteWrite,
  heldVersions,
  invoiceWrite,
  MAX_BODY_BYTES,
  parseWebhookEvent,
  paymentRevisionRange,
  paymentWrite,
  storedId,
  timestampFresh,
} from './invoice-webhook';
import { syncRow } from './mirror-sync';
import { removedMembers } from './members';
import { mediaTypeOf, RECEIPT_PROMPT, RECEIPT_SCHEMA } from './receipt';
import { anthropicKey, enforceAppCheck } from './params';
import { groupAfterAccountDeleted, leftGroup, type StoredGroup } from './groups';
import { revokeReceiptLinks, roleIn, spaceReceiptFileOf, webhookTarget } from './spaces';
import { exportFields, oldEnough, receiptLeftBehind, signedInRecently } from './user-data';

initializeApp();

// Shared businesses (README, "Shared businesses"): creating and deleting one, moving accounts, the migration, and its
// members (inviting, accepting, roles, removing, leaving, handing it on).
export {
  acceptInvite,
  cleanupLegacyBusinessData,
  createBusiness,
  deleteBusiness,
  inviteMember,
  leaveBusiness,
  migrateToSharedBusinesses,
  moveAccount,
  removeMember,
  revokeInvite,
  rollbackSharedBusinesses,
  setMemberRole,
  transferOwnership,
} from './sharing';
// Shared groups (README, "Shared groups"): a link to invite someone to one, and joining through it.
export { createGroupLink, joinGroup } from './group-calls';
// Mirrors (README, "Mirrors"): a business's read-only copy of a personal-card business expense.
export { mirrorAccountChange, mirrorPersonalTransaction, syncMirrors } from './mirror-sync';
// Receipt scanning (docs/receipt-scanning.md): scanned receipts read by a model, live or in a Message Batch.
export { checkScanBatches, collectScanBatches, scanReceipts } from './scan-calls';



/** Next to the Firestore database (Toronto). */
const REGION = 'northamerica-northeast2';
const MAX_BYTES = 10 * 1024 * 1024;

/** Reads per user per UTC day, counted in users/{uid}/meta/receiptReads (which only this function writes). */
const DAILY_READS = 30;

/**
 * Claude gets at most two tries of 120 s each (a try that times out is retried; the SDK's default is 10 minutes
 * and three tries), and at most 240 s in all, waits between tries included. So a slow read fails, and is marked so,
 * well inside the function's 300 s; src/lib/receipts.ts counts a receipt still 'reading' after that as failed.
 */
const CLAUDE_TRY_MS = 120_000;
const CLAUDE_TOTAL_MS = 240_000;

const ID = /^[A-Za-z0-9_-]{1,64}$/;

type MediaType = NonNullable<ReturnType<typeof mediaTypeOf>>;

/**
 * Read a receipt the signed-in user uploaded: users/{uid}/receipts/{receiptId} names the file in Storage and
 * the transaction it's for. With `businessId`, a receipt in that business's space (businesses/{id}/receipts/…),
 * for its owner or a bookkeeper; the reader list and the daily count are still the caller's own. Claude reads it into JSON (merchant, date, totals, tax, lines), which is saved on
 * that document and returned. Each receipt is read once: it's claimed ('pending' to 'reading') before Claude is
 * called. A transaction's first receipt is linked to it at the claim (so reopening it shows the read going on, or
 * why it failed); a replacement only once it's read, so a refused or failed one leaves the earlier receipt linked.
 * Of overlapping reads, the receipt claimed last stays linked, whichever finishes last.
 *
 * Each read holds the file (up to 10 MB), its base64 (a third more) and the request body built from that, about
 * 40 MB at most, so an instance takes 4 reads at a time (Cloud Run's default would be 80): 160 MB of reads on top
 * of the runtime's own fits 512 MiB. A 13th read at once (3 instances of 4) waits for a slot or is turned away
 * before anything is claimed or counted, so it can just be tried again; one user rarely has more than a few going.
 */
export const readReceipt = onCall({ region: REGION, secrets: [anthropicKey], memory: '512MiB', timeoutSeconds: 300, maxInstances: 3, concurrency: 4, enforceAppCheck }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in to read receipts.');
  const receiptId: unknown = request.data?.receiptId;
  if (typeof receiptId !== 'string' || !ID.test(receiptId)) throw new HttpsError('invalid-argument', 'No receipt given.');
  const businessId: unknown = request.data?.businessId ?? null;
  if (businessId !== null && (typeof businessId !== 'string' || !ID.test(businessId))) throw new HttpsError('invalid-argument', 'No business given.');
  const base = businessId ? `businesses/${businessId}` : `users/${uid}`;

  const db = getFirestore();
  const doc = db.doc(`${base}/receipts/${receiptId}`);
  const counter = db.doc(`users/${uid}/meta/receiptReads`);
  // Sign-up is open and each read is a paid call on the owner's key, so only users the owner listed (a
  // receiptReaders/{uid} document, added in the console; storage.rules checks it for uploads too) can read.
  const reader = db.doc(`receiptReaders/${uid}`);
  const { path, mediaType, transaction } = await db.runTransaction(async (tx) => {
    const [allowed, snap, reads, business] = await tx.getAll(reader, doc, counter, ...(businessId ? [db.doc(`businesses/${businessId}`)] : []));
    if (!allowed.exists) throw new HttpsError('permission-denied', 'Reading receipts isn’t turned on for this account.');
    // In a business's space, only those who can change its money (its owner, a bookkeeper).
    if (businessId && !['owner', 'editor'].includes(roleIn(business ?? null, uid) ?? '')) throw new HttpsError('permission-denied', 'You can’t add receipts to that business.');
    const path: unknown = snap.get('path');
    const transactionId: unknown = snap.get('transactionId');
    const mediaType = mediaTypeOf(String(snap.get('contentType') ?? ''));
    // Only the space's own folder and transactions: the path and transaction ID are the user's to write, so they're checked, not trusted.
    if (!snap.exists || typeof path !== 'string' || !path.startsWith(`${base}/receipts/`)) throw new HttpsError('not-found', 'That receipt isn’t there.');
    if (typeof transactionId !== 'string' || !ID.test(transactionId)) throw new HttpsError('not-found', 'That transaction isn’t there.');
    const transaction = db.doc(`${base}/transactions/${transactionId}`);
    const row = await tx.get(transaction);
    if (!row.exists) throw new HttpsError('not-found', 'That transaction isn’t there.');
    if (!mediaType) throw new HttpsError('invalid-argument', 'Receipts can be JPEG, PNG or WebP photos, or PDFs.');
    if (snap.get('status') !== 'pending') throw new HttpsError('failed-precondition', 'That receipt has already been read.');
    const day = new Date().toISOString().slice(0, 10);
    const count = reads.get('day') === day ? Number(reads.get('count')) || 0 : 0;
    if (count >= DAILY_READS) throw new HttpsError('resource-exhausted', `That’s ${DAILY_READS} receipts read today, the most for a day. Try again tomorrow.`);
    tx.set(counter, { day, count: count + 1 });
    tx.update(doc, { status: 'reading', readingAt: Date.now() });
    if (!row.get('receiptId')) tx.update(transaction, { receiptId });
    return { path, mediaType, transaction };
  });

  let read: { result: unknown };
  try {
    read = await readClaimed(doc, transaction, path, mediaType);
  } catch (e) {
    // The known failures are marked already; anything else is too, so the receipt doesn't stay 'reading'.
    if (!(e instanceof HttpsError)) await doc.update({ status: 'failed', error: 'The receipt couldn’t be read.' }).catch(() => undefined);
    throw e;
  }
  // A personal row's receipt, read now, goes to the businesses its row is mirrored to (a row's first receipt is
  // linked at the claim, so the row may not change again for the trigger to see it). The read is saved either way.
  if (!businessId) {
    await syncRow(db, getStorage().bucket(), uid, transaction.id).catch((e) =>
      logger.error('Sharing a read receipt failed', { message: e instanceof Error ? e.message : String(e) })
    );
  }
  return read;
});

/** Read a claimed receipt's file with Claude, and save the result on its document and link it to its transaction. */
async function readClaimed(doc: DocumentReference, transaction: DocumentReference, path: string, mediaType: MediaType): Promise<{ result: unknown }> {
  const failed = async (message: string) => {
    await doc.update({ status: 'failed', error: message });
    return message;
  };

  const file = getStorage().bucket().file(path);
  const [metadata] = await file.getMetadata();
  if (Number(metadata.size) > MAX_BYTES) throw new HttpsError('invalid-argument', await failed('That receipt is over 10 MB.'));
  const [bytes] = await file.download();
  const data = bytes.toString('base64');

  const client = new Anthropic({ apiKey: anthropicKey.value(), timeout: CLAUDE_TRY_MS, maxRetries: 1 });
  let response: Anthropic.Beta.BetaMessage;
  try {
    response = await client.beta.messages.create({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      // A declined request is retried on the model Anthropic recommends for its category.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: RECEIPT_SCHEMA } },
      messages: [
        {
          role: 'user',
          content: [
            mediaType === 'application/pdf'
              ? { type: 'document', source: { type: 'base64', media_type: mediaType, data } }
              : { type: 'image', source: { type: 'base64', media_type: mediaType, data } },
            { type: 'text', text: RECEIPT_PROMPT },
          ],
        },
      ],
    }, { signal: AbortSignal.timeout(CLAUDE_TOTAL_MS) });
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) throw new HttpsError('resource-exhausted', await failed('Too many receipts at once. Try again in a minute.'));
    if (e instanceof Anthropic.BadRequestError) throw new HttpsError('invalid-argument', await failed('That file couldn’t be read as a receipt.'));
    if (e instanceof Anthropic.APIError) throw new HttpsError('unavailable', await failed('The receipt reader isn’t available right now. Try again later.'));
    throw e;
  }

  if (response.stop_reason === 'refusal') throw new HttpsError('failed-precondition', await failed('That file couldn’t be read as a receipt.'));
  const text = response.content.find((b) => b.type === 'text');
  let result: unknown;
  try {
    result = JSON.parse(text && text.type === 'text' ? text.text : '');
  } catch {
    throw new HttpsError('internal', await failed('The receipt couldn’t be read. Try a clearer photo.'));
  }
  // One write: saved as read, and linked (a replacement only now) unless the linked receipt was claimed later. Reads
  // on one transaction can overlap and finish in any order, so the last claimed wins, not the last to finish.
  // The transaction may have been deleted during the read: the result is still saved, and linked to nothing. Its
  // receipts go with it (cleanUpReceipts), this one too if it's already gone; the caller gets the result either way.
  await doc.firestore.runTransaction(async (tx) => {
    const [own, row] = await tx.getAll(doc, transaction);
    if (!own.exists) return;
    const linked: unknown = row.exists ? row.get('receiptId') : undefined;
    const other = typeof linked === 'string' && linked !== doc.id && ID.test(linked) ? await tx.get(doc.parent.doc(linked)) : null;
    // A missing or unreadable linked receipt counts as older.
    const otherAt: unknown = other?.get('readingAt');
    tx.update(doc, { status: 'read', result, readAt: Date.now() });
    if (row.exists && !(typeof otherAt === 'number' && otherAt > Number(own.get('readingAt')))) tx.update(transaction, { receiptId: doc.id });
  });
  return { result };
}

/**
 * Invoices, payments (recorded or reversed) and credit notes pushed by the user's own invoicing platform (README, "Invoice sync"). The URL names the
 * business (?b=<businessId>), and for one still in its owner's profile the user too (?u=<uid>&b=…; without it, the
 * owner its business document names, as after a rollback): webhookTarget says which. The request is theirs only if
 * its X-Signature is the HMAC of `<X-Timestamp>.<raw body>` with that business's secret, which the app wrote to
 * businesses/{id}/secrets/webhook (a business in a space of its own) or users/{uid}/webhookSecrets/{businessId}
 * (firestore.rules let the app write it but never read it back). Every refusal
 * of the signature or timestamp is the same 401, so the response doesn't tell whether a user, a business or a secret exists.
 *
 * 2xx for anything stored or already there (a duplicate, or an update older than the stored one), so the platform
 * stops retrying; 4xx for a request that would fail again the same way; 5xx only when storing failed.
 *
 * The URL is public, and the Functions Framework reads and parses the whole body (up to Cloud Run's 32 MiB request limit)
 * before this handler runs, so MAX_BODY_BYTES only stops a big body being stored, not being read. What a flood of
 * big bodies can cost is bounded instead: at most 2 instances of 10 requests each (Cloud Run's default is 80), with
 * room in memory for those 10 to be read at once.
 */
export const invoiceWebhook = onRequest({ region: REGION, maxInstances: 2, concurrency: 10, timeoutSeconds: 30, memory: '512MiB', invoker: 'public' }, async (req, res) => {
  const refuse = (status: number, error: string) => {
    res.status(status).json({ error });
  };
  if (req.method !== 'POST') {
    res.set('Allow', 'POST');
    return refuse(405, 'Use POST.');
  }
  // Checked for shape now; where it goes once the business is read (webhookTarget).
  const shape = webhookTarget(req.query.u, req.query.b, undefined);
  if ('error' in shape) return refuse(400, shape.error);
  const businessId = req.query.b as string;
  const uid = typeof req.query.u === 'string' ? req.query.u : undefined;
  // The raw bytes, as signed: the parsed body could re-serialize differently. Already read in full by now (above).
  const raw = req.rawBody;
  if (!raw?.length) return refuse(400, 'The body is empty.');
  if (raw.length > MAX_BODY_BYTES) return refuse(413, `The body is over ${MAX_BODY_BYTES / 1024} KB.`);
  // Only the reason is logged: never the headers, the body or the secret.
  const unauthorized = (reason: string) => {
    logger.warn('invoiceWebhook refused a request', { reason });
    refuse(401, 'Unauthorized.');
  };
  const timestamp = req.get('X-Timestamp');
  if (!timestampFresh(timestamp, Date.now())) return unauthorized('timestamp missing or not within 5 minutes');

  const db = getFirestore();
  // Where it's stored: the business's space, or (legacy) under its owner.
  let base: string;
  try {
    // The business first, to know where its secret is (webhookTarget). Then the secret, and the owner's profile only
    // for a request signed with it (authenticateWebhook): a business in a space of its own is its document, which
    // has just been read, so there's no profile to check.
    const business = await db.doc(`businesses/${businessId}`).get();
    const target = webhookTarget(uid, businessId, business.get('status'), business.get('ownerUid'));
    if ('error' in target) return refuse(400, target.error);
    if ('unauthorized' in target) return unauthorized(target.unauthorized);
    const auth = await authenticateWebhook({
      businessId,
      timestamp,
      rawBody: raw,
      signature: req.get('X-Signature'),
      readSecret: async () => (await db.doc(target.secretPath).get()).get('secret'),
      readBusinesses: async () => (target.kind === 'user' ? (await db.doc(target.profilePath).get()).get('businesses') : [{ id: businessId }]),
    });
    if (!auth.ok) return unauthorized(auth.reason);
    base = target.base;
  } catch (e) {
    logger.error('invoiceWebhook couldn’t read the secret', { message: e instanceof Error ? e.message : String(e) });
    return refuse(500, 'Try again later.');
  }

  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return refuse(400, 'The body isn’t JSON.');
  }
  const parsed = parseWebhookEvent(body);
  if (!parsed.ok) return refuse(400, parsed.error);
  const { event } = parsed;

  try {
    const receivedAt = Date.now();
    // Stored per business (storedId), with the platform's ID kept in the document's `id`.
    if (event.type === 'invoice.upserted') {
      const invoice = event.invoice;
      const ref = db.doc(`${base}/invoices/${storedId(businessId, invoice.id)}`);
      // In a transaction: of two updates racing, the older can't land after the newer.
      const result = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const action = invoiceWrite(snap.exists ? { updatedAt: snap.get('updatedAt') } : null, invoice.updatedAt);
        if (action === 'write') tx.set(ref, { ...invoice, businessId, receivedAt });
        return action;
      });
      res.status(200).json({ result: result === 'write' ? 'stored' : 'stale' });
      return;
    }
    if (event.type === 'credit_note.upserted') {
      const creditNote = event.creditNote;
      const ref = db.doc(`${base}/creditNotes/${storedId(businessId, creditNote.id)}`);
      // As an invoice: the latest update wins, whatever order they arrive in.
      const result = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const action = creditNoteWrite(snap.exists ? { updatedAt: snap.get('updatedAt') } : null, creditNote.updatedAt);
        if (action === 'write') tx.set(ref, { ...creditNote, businessId, receivedAt });
        return action;
      });
      res.status(200).json({ result: result === 'write' ? 'stored' : 'stale' });
      return;
    }
    if (event.type === 'payment.reversed') {
      const reversal = event.payment;
      const payments = db.collection(`${base}/invoicePayments`);
      const own = payments.doc(storedId(businessId, reversal.id));
      const { start, end } = paymentRevisionRange(businessId, reversal.id);
      // Every version still counted, under its own ID or `<id>-r<n>`, is marked reversed (kept, not deleted:
      // paymentIsHeld). None held is fine too: there's nothing to take off.
      const reversed = await db.runTransaction(async (tx) => {
        const [snap, revisions] = await Promise.all([
          tx.get(own),
          tx.get(payments.where(FieldPath.documentId(), '>=', start).where(FieldPath.documentId(), '<', end)),
        ]);
        const stored = [snap, ...revisions.docs].filter((d) => d.exists).map((d) => ({ id: d.id, reversedAt: d.get('reversedAt'), ref: d.ref }));
        const held = heldVersions(businessId, reversal.id, stored);
        for (const d of held) tx.update(d.ref, { reversedAt: receivedAt, reversalReason: reversal.reason });
        return held.length;
      });
      logger.info('invoiceWebhook reversed a payment', { reason: reversal.reason, versions: reversed });
      res.status(200).json({ result: reversed ? 'reversed' : 'none' });
      return;
    }
    const payment = event.payment;
    const ref = db.doc(`${base}/invoicePayments/${storedId(businessId, payment.id)}`);
    // A payment is stored once: the same ID again is a retry, and changes nothing. One reversed since is stored
    // afresh (paymentWrite).
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (paymentWrite(snap.exists ? { reversedAt: snap.get('reversedAt') } : null) === 'duplicate') return 'duplicate';
      tx.set(ref, { ...payment, businessId, receivedAt });
      return 'stored';
    });
    res.status(200).json({ result });
  } catch (e) {
    logger.error('invoiceWebhook couldn’t store an event', { type: event.type, message: e instanceof Error ? e.message : String(e) });
    refuse(500, 'Try again later.');
  }
});

/**
 * Where browsers send Content-Security-Policy violation reports (firebase.json's report-uri and Reporting-Endpoints),
 * so a week of the policy in report-only mode shows, in the function's logs, what enforcing it would break (README,
 * "Content-Security-Policy"). Each violation is logged cut down to its directive, the blocked origin and the page's
 * path (src/csp-report.ts): no query strings, no headers, no IP. Anyone can post here, as with any report endpoint,
 * so it does nothing but log, answers 204 whatever it gets, and runs on one instance (what a flood can cost).
 * Reports come from the site's own pages but to this other origin: `cors` answers the Reporting API's preflight.
 */
export const cspReport = onRequest({ region: REGION, maxInstances: 1, timeoutSeconds: 10, invoker: 'public', cors: true }, (req, res) => {
  if (req.method !== 'POST') {
    res.set('Allow', 'POST');
    res.status(405).end();
    return;
  }
  const raw = req.rawBody;
  if (isReportContentType(req.get('Content-Type')) && raw?.length && raw.length <= MAX_REPORT_BYTES) {
    for (const violation of parseCspReports(raw.toString('utf8'))) logger.warn('CSP violation', violation);
  }
  res.status(204).end();
});

/**
 * A receipt document and its file, unless it's still in use: its transaction is there again (re-imported, say) or
 * another row links it (receiptLeftBehind). The file goes first, so a failure leaves a document for the sweep to
 * find again, not a file nothing names. The path is the one storage.rules and firestore.rules allow, not the field.
 * `base` is the space the receipt is in: users/{uid}, or a business's, businesses/{b}.
 */
async function deleteReceiptIfLeftBehind(base: string, receipt: DocumentReference, transactionId: unknown): Promise<boolean> {
  const db = receipt.firestore;
  const transactionExists = typeof transactionId === 'string' && ID.test(transactionId) && (await db.doc(`${base}/transactions/${transactionId}`).get()).exists;
  const linkedElsewhere = !transactionExists && !(await db.collection(`${base}/transactions`).where('receiptId', '==', receipt.id).limit(1).get()).empty;
  if (!receiptLeftBehind({ transactionExists, linkedElsewhere })) return false;
  await getStorage().bucket().file(`${base}/receipts/${receipt.id}`).delete({ ignoreNotFound: true });
  await receipt.delete();
  return true;
}

/** A deleted transaction's receipts in its space (cleanUpReceipts, cleanUpBusinessReceipts). */
async function cleanUpReceiptsOf(base: string, transactionId: string) {
  const receipts = await getFirestore().collection(`${base}/receipts`).where('transactionId', '==', transactionId).get();
  let deleted = 0;
  for (const r of receipts.docs) if (await deleteReceiptIfLeftBehind(base, r.ref, transactionId)) deleted++;
  if (deleted) logger.info('cleanUpReceipts deleted a transaction’s receipts', { deleted });
}

/**
 * A deleted transaction's receipts go with it, document and file: deleted on its own, with its account, or by
 * undoing its import (each of those deletes the rows, which fires this once per row). Not retried: one that fails
 * is left for sweepReceipts. At most 5 instances, since undoing a big import fires this once per row at once.
 */
export const cleanUpReceipts = onDocumentDeleted({ document: 'users/{uid}/transactions/{transactionId}', region: REGION, maxInstances: 5 }, async (event) => {
  await cleanUpReceiptsOf(`users/${event.params.uid}`, event.params.transactionId);
});

/** The same for a business's space (shared businesses): its rows' receipts are kept there. */
export const cleanUpBusinessReceipts = onDocumentDeleted({ document: 'businesses/{businessId}/transactions/{transactionId}', region: REGION, maxInstances: 5 }, async (event) => {
  await cleanUpReceiptsOf(`businesses/${event.params.businessId}`, event.params.transactionId);
});

/**
 * When someone is taken out of a business (removed, left, deleted their data, or a rollback), the receipt links they
 * already had stop working: storage.rules stop them asking for new ones at once, but a link handed out earlier carries
 * its own access. A trigger, not a step in each of those callables, so every way out is covered, and retried, since
 * a failure here would leave the links working with nobody told.
 */
export const revokeLeaversReceiptLinks = onDocumentUpdated({ document: 'businesses/{businessId}', region: REGION, retry: true, timeoutSeconds: 540, maxInstances: 3 }, async (event) => {
  const gone = removedMembers(event.data?.before.data(), event.data?.after.data());
  if (!gone.length) return;
  const files = await revokeReceiptLinks(getStorage().bucket(), `businesses/${event.params.businessId}`);
  logger.info('Receipt links revoked after a member left', { businessId: event.params.businessId, members: gone.length, files });
});

/** The same for a shared group's receipts, when someone leaves it, is taken out, or deletes their account. */
export const revokeGroupLeaversReceiptLinks = onDocumentUpdated({ document: 'groups/{groupId}', region: REGION, retry: true, timeoutSeconds: 540, maxInstances: 3 }, async (event) => {
  const gone = leftGroup(event.data?.before.data(), event.data?.after.data());
  if (!gone.length) return;
  const files = await revokeReceiptLinks(getStorage().bucket(), `groups/${event.params.groupId}`);
  logger.info('Receipt links revoked after someone left a group', { groupId: event.params.groupId, members: gone.length, files });
});

/**
 * Once a day, what's been left behind for a day (ORPHAN_AFTER_MS): receipt documents whose transaction is gone
 * (after a cleanUpReceipts that failed, a transaction deleted before it was deployed, or one deleted while its
 * receipt was uploading or being read), with their files; and files under users/{uid}/receipts/ or a business's
 * businesses/{b}/receipts/ that no document names (an upload whose document then couldn't be written). Every
 * receipt is read once a day: few enough not to matter.
 */
export const sweepReceipts = onSchedule({ schedule: 'every day 04:00', timeZone: 'America/Toronto', region: REGION, timeoutSeconds: 540, memory: '512MiB', maxInstances: 1 }, async () => {
  const now = Date.now();
  const db = getFirestore();
  let documents = 0;
  const receipts = await db.collectionGroup('receipts').select('transactionId', 'createdAt').get();
  for (const r of receipts.docs) {
    const space = r.ref.parent.parent;
    // Only users/{uid}/receipts/{id} and businesses/{b}/receipts/{id}: no other collection is called receipts, but a
    // collection group would take one.
    if (!space || !['users', 'businesses'].includes(space.parent.id) || space.parent.parent || !oldEnough(r.get('createdAt'), now)) continue;
    if (await deleteReceiptIfLeftBehind(space.path, r.ref, r.get('transactionId'))) documents++;
  }

  let files = 0;
  const all = (await Promise.all(['users/', 'businesses/'].map((prefix) => getStorage().bucket().getFiles({ prefix })))).flatMap(([found]) => found);
  const old = all.flatMap((file) => {
    const of = spaceReceiptFileOf(file.name);
    return of && oldEnough(file.metadata.timeCreated, now) ? [{ file, ...of }] : [];
  });
  for (let i = 0; i < old.length; i += 100) {
    const chunk = old.slice(i, i + 100);
    const docs = await db.getAll(...chunk.map((c) => db.doc(`${c.base}/receipts/${c.receiptId}`)));
    for (const [j, d] of docs.entries()) {
      if (d.exists) continue;
      await chunk[j].file.delete({ ignoreNotFound: true });
      files++;
    }
  }
  logger.info('sweepReceipts finished', { documents, files });
});

/**
 * Cloud Run answers with at most 32 MiB, and the callable protocol wraps the result, so a bigger export would fail
 * on the way out. Years of a budget's rows are a few MB; this says so rather than failing without a reason.
 */
const MAX_EXPORT_BYTES = 30 * 1024 * 1024;

/**
 * Everything stored for the signed-in user, as JSON: the profile (users/{uid}) and every document of every
 * collection under it, found by listing them, so a collection added later is in it without a change here (the
 * app keeps nothing deeper than that), and the names and sizes of their files in Storage (the files themselves
 * are viewed in the app). With them, each business the user owns (shared businesses): its document, its
 * collections and its files, the same way. And each shared group they're in, with its costs, payments and bills (not
 * its join links: whoever has one can join). An invoice sync secret is left out (exportFields, and a business's
 * `secrets`). An export holds a user's data in memory, so an instance makes 2 at a time.
 */
export const exportMyData = onCall({ region: REGION, memory: '512MiB', timeoutSeconds: 120, maxInstances: 2, concurrency: 2, enforceAppCheck }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in to download your data.');
  const db = getFirestore();
  const user = db.doc(`users/${uid}`);
  const [profile, collections, [files], owned] = await Promise.all([
    user.get(),
    user.listCollections(),
    getStorage().bucket().getFiles({ prefix: `users/${uid}/` }),
    db.collection('businesses').where('ownerUid', '==', uid).get(),
  ]);
  const fileList = (list: typeof files) =>
    list.map((f) => ({ path: f.name, contentType: f.metadata.contentType ?? null, bytes: Number(f.metadata.size) || 0, createdAt: f.metadata.timeCreated ?? null }));
  /** Every collection under a document, by name; `skip`: left out. */
  const collectionsOf = async (list: typeof collections, skip: string[] = []) => {
    const data: Record<string, Record<string, unknown>[]> = {};
    for (const c of [...list].sort((a, b) => a.id.localeCompare(b.id))) {
      if (skip.includes(c.id)) continue;
      const snap = await c.get();
      data[c.id] = snap.docs.map((d) => ({ id: d.id, ...exportFields(c.id, d.data()) }));
    }
    return data;
  };
  const businesses = [];
  for (const b of owned.docs) {
    const [inside, [bizFiles]] = await Promise.all([b.ref.listCollections(), getStorage().bucket().getFiles({ prefix: `businesses/${b.id}/` })]);
    businesses.push({ id: b.id, business: exportFields('business', b.data()), collections: await collectionsOf(inside, ['secrets']), files: fileList(bizFiles) });
  }
  const groups = [];
  for (const g of (await db.collection('groups').where('memberUids', 'array-contains', uid).get()).docs) {
    groups.push({ id: g.id, group: exportFields('group', g.data()), collections: await collectionsOf(await g.ref.listCollections(), ['joinLinks']) });
  }
  // The AI apps they connected (README, "Connector"): which, since when, what they may do. Not the token hashes.
  const connectedApps = (await db.collection('connectorGrants').where('uid', '==', uid).get()).docs.map((d) => ({
    id: d.id,
    clientName: d.get('clientName') ?? null,
    clientHost: d.get('clientHost') ?? null,
    clientId: d.get('clientId') ?? null,
    scopes: d.get('scopes') ?? [],
    createdAt: d.get('createdAt') ?? null,
    lastUsedAt: d.get('lastUsedAt') ?? null,
  }));
  // What those apps changed, and what each change undid or put back (src/lib/connector-changes.ts).
  const connectorChanges = (await db.collection('connectorChanges').where('uid', '==', uid).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
  const result = {
    exportedAt: new Date().toISOString(),
    uid,
    profile: profile.exists ? exportFields('profile', profile.data() ?? {}) : null,
    collections: await collectionsOf(collections),
    files: fileList(files),
    businesses,
    groups,
    connectedApps,
    connectorChanges,
  };
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_EXPORT_BYTES) {
    throw new HttpsError('resource-exhausted', 'Your data is too big to download in one go. Ask the app’s owner for a copy.');
  }
  return result;
});

/**
 * Delete the signed-in user's account and everything stored for them: every document under users/{uid}, every
 * file under users/{uid}/ in Storage, every business they own (businesses/{b}, its documents and files: anyone it's
 * shared with loses it too, so to keep one going the owner hands it on first), their place in every business shared
 * with them (members.{uid}, with their name and address, and memberUids, as leaving does: the business is its
 * owner's, and stays), their place in every shared group (a group only they're in is deleted, with its receipts), their
 * receiptReaders entry, and last the sign-in itself, so a failure part way leaves an
 * account that can try again (what's already gone stays gone). Only right after signing in again (signedInRecently),
 * so a session left open somewhere can't do it. It can't be undone: the app has it typed out.
 */
export const deleteMyData = onCall({ region: REGION, memory: '512MiB', timeoutSeconds: 540, maxInstances: 2, enforceAppCheck }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in to delete your account.');
  if (!signedInRecently(request.auth?.token.auth_time, Date.now())) throw new HttpsError('failed-precondition', 'Sign in again, then delete your account within 5 minutes.');
  const db = getFirestore();
  try {
    for (const b of (await db.collection('businesses').where('ownerUid', '==', uid).get()).docs) {
      await db.recursiveDelete(b.ref);
      await getStorage().bucket().deleteFiles({ prefix: `businesses/${b.id}/` });
    }
    // Those they own are gone by now; one handed to them since is left as it is, as an owner can't leave.
    for (const b of (await db.collection('businesses').where('memberUids', 'array-contains', uid).get()).docs) {
      if (roleIn(b, uid) === 'owner') continue;
      await b.ref.update({ [`members.${uid}`]: FieldValue.delete(), memberUids: FieldValue.arrayRemove(uid) });
    }
    // Shared groups (groupAfterAccountDeleted): one only they were in goes, with its receipts; from the rest they're
    // taken out (in a transaction, as someone may be joining), and their bank links come off its costs and payments.
    for (const g of (await db.collection('groups').where('memberUids', 'array-contains', uid).get()).docs) {
      const change = await db.runTransaction(async (tx) => {
        const now = await tx.get(g.ref);
        if (!now.exists) return null;
        const next = groupAfterAccountDeleted(now.data() as StoredGroup, uid);
        if (next !== 'delete') tx.update(g.ref, next);
        return next;
      });
      if (change === 'delete') {
        await getStorage().bucket().deleteFiles({ prefix: `groups/${g.id}/` });
        await db.recursiveDelete(g.ref);
        continue;
      }
      const links = new FieldPath('bankLinks', uid);
      for (const kind of ['expenses', 'settlements']) {
        const linked = (await g.ref.collection(kind).get()).docs.filter((d) => d.get(links) !== undefined);
        for (let i = 0; i < linked.length; i += 400) {
          const batch = db.batch();
          linked.slice(i, i + 400).forEach((d) => batch.update(d.ref, links, FieldValue.delete()));
          await batch.commit();
        }
      }
    }
    // The AI apps they connected (README, "Connector"): the connections, their tokens, any code not yet used, and the
    // log of what they changed.
    for (const name of ['connectorTokens', 'connectorCodes', 'connectorGrants', 'connectorChanges']) {
      const docs = (await db.collection(name).where('uid', '==', uid).get()).docs;
      for (let i = 0; i < docs.length; i += 400) {
        const batch = db.batch();
        docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
        await batch.commit();
      }
    }
    await db.recursiveDelete(db.doc(`users/${uid}`));
    await getStorage().bucket().deleteFiles({ prefix: `users/${uid}/` });
    await db.doc(`receiptReaders/${uid}`).delete();
    await getAuth()
      .deleteUser(uid)
      .catch((e: unknown) => {
        if ((e as { code?: unknown })?.code !== 'auth/user-not-found') throw e;
      });
  } catch (e) {
    logger.error('deleteMyData couldn’t delete everything', { message: e instanceof Error ? e.message : String(e) });
    throw new HttpsError('internal', 'Not everything could be deleted. Try again: what’s already gone stays gone.');
  }
  return { deleted: true };
});
