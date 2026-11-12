import Anthropic from '@anthropic-ai/sdk';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, type DocumentReference } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { onDocumentDeleted } from 'firebase-functions/firestore';
import { HttpsError, onCall, onRequest } from 'firebase-functions/https';
import { logger } from 'firebase-functions/logger';
import { defineBoolean, defineSecret } from 'firebase-functions/params';
import { onSchedule } from 'firebase-functions/scheduler';

import { isReportContentType, MAX_REPORT_BYTES, parseCspReports } from './csp-report';
import { authenticateWebhook, ID as PLATFORM_ID, invoiceWrite, MAX_BODY_BYTES, parseWebhookEvent, storedId, timestampFresh, UID } from './invoice-webhook';
import { mediaTypeOf, RECEIPT_PROMPT, RECEIPT_SCHEMA } from './receipt';
import { exportFields, oldEnough, receiptFileOf, receiptLeftBehind, signedInRecently } from './user-data';

initializeApp();

/** Set with `firebase functions:secrets:set ANTHROPIC_API_KEY`. */
const anthropicKey = defineSecret('ANTHROPIC_API_KEY');

/**
 * Whether readReceipt refuses calls without a valid App Check token (README, "App Check"). Set in functions/.env,
 * false until the web app sends tokens and the console's metrics show they're all verified: turned on sooner, it
 * would refuse every read from a browser that has none. The deploy reads it when it builds the function.
 */
const enforceAppCheck = defineBoolean('ENFORCE_APP_CHECK', { default: false, description: 'Refuse calls to readReceipt, exportMyData and deleteMyData without an App Check token' });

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
 * the transaction it's for. Claude reads it into JSON (merchant, date, totals, tax, lines), which is saved on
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

  const db = getFirestore();
  const doc = db.doc(`users/${uid}/receipts/${receiptId}`);
  const counter = db.doc(`users/${uid}/meta/receiptReads`);
  // Sign-up is open and each read is a paid call on the owner's key, so only users the owner listed (a
  // receiptReaders/{uid} document, added in the console; storage.rules checks it for uploads too) can read.
  const reader = db.doc(`receiptReaders/${uid}`);
  const { path, mediaType, transaction } = await db.runTransaction(async (tx) => {
    const [allowed, snap, reads] = await tx.getAll(reader, doc, counter);
    if (!allowed.exists) throw new HttpsError('permission-denied', 'Reading receipts isn’t turned on for this account.');
    const path: unknown = snap.get('path');
    const transactionId: unknown = snap.get('transactionId');
    const mediaType = mediaTypeOf(String(snap.get('contentType') ?? ''));
    // Only the user's own folder and transactions: the path and transaction ID are theirs to write, so they're checked, not trusted.
    if (!snap.exists || typeof path !== 'string' || !path.startsWith(`users/${uid}/receipts/`)) throw new HttpsError('not-found', 'That receipt isn’t there.');
    if (typeof transactionId !== 'string' || !ID.test(transactionId)) throw new HttpsError('not-found', 'That transaction isn’t there.');
    const transaction = db.doc(`users/${uid}/transactions/${transactionId}`);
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

  try {
    return await readClaimed(doc, transaction, path, mediaType);
  } catch (e) {
    // The known failures are marked already; anything else is too, so the receipt doesn't stay 'reading'.
    if (!(e instanceof HttpsError)) await doc.update({ status: 'failed', error: 'The receipt couldn’t be read.' }).catch(() => undefined);
    throw e;
  }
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
 * Invoices and payments pushed by the user's own invoicing platform (README, "Invoice sync"). The URL names the
 * user and the business (?u=<uid>&b=<businessId>); the request is theirs only if its X-Signature is the HMAC of
 * `<X-Timestamp>.<raw body>` with that business's secret, which the app wrote to users/{uid}/webhookSecrets/{businessId}
 * (firestore.rules let the app write it but never read it back). Every refusal of the signature or timestamp is
 * the same 401, so the response doesn't tell whether a user, a business or a secret exists.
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
  const uid = req.query.u;
  const businessId = req.query.b;
  if (typeof uid !== 'string' || !UID.test(uid) || typeof businessId !== 'string' || !PLATFORM_ID.test(businessId)) {
    return refuse(400, 'The URL needs ?u=<user>&b=<business>, as shown in the app.');
  }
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
  try {
    // The secret first, and the profile only for a request signed with it (authenticateWebhook).
    const auth = await authenticateWebhook({
      businessId,
      timestamp,
      rawBody: raw,
      signature: req.get('X-Signature'),
      readSecret: async () => (await db.doc(`users/${uid}/webhookSecrets/${businessId}`).get()).get('secret'),
      readBusinesses: async () => (await db.doc(`users/${uid}`).get()).get('businesses'),
    });
    if (!auth.ok) return unauthorized(auth.reason);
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
      const ref = db.doc(`users/${uid}/invoices/${storedId(businessId, invoice.id)}`);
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
    const payment = event.payment;
    const ref = db.doc(`users/${uid}/invoicePayments/${storedId(businessId, payment.id)}`);
    // A payment is stored once: the same ID again is a retry, and changes nothing.
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) return 'duplicate';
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
 */
async function deleteReceiptIfLeftBehind(uid: string, receipt: DocumentReference, transactionId: unknown): Promise<boolean> {
  const db = receipt.firestore;
  const transactionExists = typeof transactionId === 'string' && ID.test(transactionId) && (await db.doc(`users/${uid}/transactions/${transactionId}`).get()).exists;
  const linkedElsewhere = !transactionExists && !(await db.collection(`users/${uid}/transactions`).where('receiptId', '==', receipt.id).limit(1).get()).empty;
  if (!receiptLeftBehind({ transactionExists, linkedElsewhere })) return false;
  await getStorage().bucket().file(`users/${uid}/receipts/${receipt.id}`).delete({ ignoreNotFound: true });
  await receipt.delete();
  return true;
}

/**
 * A deleted transaction's receipts go with it, document and file: deleted on its own, with its account, or by
 * undoing its import (each of those deletes the rows, which fires this once per row). Not retried: one that fails
 * is left for sweepReceipts. At most 5 instances, since undoing a big import fires this once per row at once.
 */
export const cleanUpReceipts = onDocumentDeleted({ document: 'users/{uid}/transactions/{transactionId}', region: REGION, maxInstances: 5 }, async (event) => {
  const { uid, transactionId } = event.params;
  const receipts = await getFirestore().collection(`users/${uid}/receipts`).where('transactionId', '==', transactionId).get();
  let deleted = 0;
  for (const r of receipts.docs) if (await deleteReceiptIfLeftBehind(uid, r.ref, transactionId)) deleted++;
  if (deleted) logger.info('cleanUpReceipts deleted a transaction’s receipts', { deleted });
});

/**
 * Once a day, what's been left behind for a day (ORPHAN_AFTER_MS): receipt documents whose transaction is gone
 * (after a cleanUpReceipts that failed, a transaction deleted before it was deployed, or one deleted while its
 * receipt was uploading or being read), with their files; and files under users/{uid}/receipts/ that no document
 * names (an upload whose document then couldn't be written). Every receipt is read once a day: few enough not to matter.
 */
export const sweepReceipts = onSchedule({ schedule: 'every day 04:00', timeZone: 'America/Toronto', region: REGION, timeoutSeconds: 540, memory: '512MiB', maxInstances: 1 }, async () => {
  const now = Date.now();
  const db = getFirestore();
  let documents = 0;
  const receipts = await db.collectionGroup('receipts').select('transactionId', 'createdAt').get();
  for (const r of receipts.docs) {
    const user = r.ref.parent.parent;
    // Only users/{uid}/receipts/{id}: no other collection is called receipts, but a collection group would take one.
    if (!user || user.parent.id !== 'users' || user.parent.parent || !oldEnough(r.get('createdAt'), now)) continue;
    if (await deleteReceiptIfLeftBehind(user.id, r.ref, r.get('transactionId'))) documents++;
  }

  let files = 0;
  const [all] = await getStorage().bucket().getFiles({ prefix: 'users/' });
  const old = all.flatMap((file) => {
    const of = receiptFileOf(file.name);
    return of && oldEnough(file.metadata.timeCreated, now) ? [{ file, ...of }] : [];
  });
  for (let i = 0; i < old.length; i += 100) {
    const chunk = old.slice(i, i + 100);
    const docs = await db.getAll(...chunk.map((c) => db.doc(`users/${c.uid}/receipts/${c.receiptId}`)));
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
 * are viewed in the app). An invoice sync secret is left out (exportFields). An export holds a user's data in
 * memory, so an instance makes 2 at a time.
 */
export const exportMyData = onCall({ region: REGION, memory: '512MiB', timeoutSeconds: 120, maxInstances: 2, concurrency: 2, enforceAppCheck }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in to download your data.');
  const db = getFirestore();
  const user = db.doc(`users/${uid}`);
  const [profile, collections, [files]] = await Promise.all([user.get(), user.listCollections(), getStorage().bucket().getFiles({ prefix: `users/${uid}/` })]);
  const data: Record<string, Record<string, unknown>[]> = {};
  for (const c of [...collections].sort((a, b) => a.id.localeCompare(b.id))) {
    const snap = await c.get();
    data[c.id] = snap.docs.map((d) => ({ id: d.id, ...exportFields(c.id, d.data()) }));
  }
  const result = {
    exportedAt: new Date().toISOString(),
    uid,
    profile: profile.exists ? exportFields('profile', profile.data() ?? {}) : null,
    collections: data,
    files: files.map((f) => ({ path: f.name, contentType: f.metadata.contentType ?? null, bytes: Number(f.metadata.size) || 0, createdAt: f.metadata.timeCreated ?? null })),
  };
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_EXPORT_BYTES) {
    throw new HttpsError('resource-exhausted', 'Your data is too big to download in one go. Ask the app’s owner for a copy.');
  }
  return result;
});

/**
 * Delete the signed-in user's account and everything stored for them: every document under users/{uid}, every
 * file under users/{uid}/ in Storage, their receiptReaders entry, and last the sign-in itself, so a failure part
 * way leaves an account that can try again (what's already gone stays gone). Only right after signing in again
 * (signedInRecently), so a session left open somewhere can't do it. It can't be undone: the app has it typed out.
 */
export const deleteMyData = onCall({ region: REGION, memory: '512MiB', timeoutSeconds: 540, maxInstances: 2, enforceAppCheck }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in to delete your account.');
  if (!signedInRecently(request.auth?.token.auth_time, Date.now())) throw new HttpsError('failed-precondition', 'Sign in again, then delete your account within 5 minutes.');
  const db = getFirestore();
  try {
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
