import type Anthropic from '@anthropic-ai/sdk';
import { FieldValue, type DocumentReference, type Firestore } from 'firebase-admin/firestore';
import type { getStorage } from 'firebase-admin/storage';
import { logger } from 'firebase-functions/logger';

import { fromTurned, readingOfBatchResult, readLive, scanRequest, type Reading } from './extract';
import { filePages, MAX_SCAN_BYTES, prepareScan, preparedBytes, scanTypeOf, UnreadableFile, type Prepared, type ScanType } from './prepare';
import { SCAN_MODELS, type ScanCall, type ScanModelChoice, type ScanMode } from './pricing';
import type { Extraction, Rotation } from './schema';
import { checkReading, needsEscalation, settleAmounts, settleReading, type Flag, type OtherScan } from './validate';

/**
 * Scans in Firestore: users/{uid}/receiptScans/{scanId}, the ID being the SHA-256 of the file as picked, so the same
 * file uploaded again is the same document and is skipped. The file is in Storage at users/{uid}/receiptScans/{scanId}.
 * The app creates the document ('uploaded') and later confirms it (review, entryId); everything a reading writes is
 * written here, with admin rights. A reading never touches what the person confirmed: that's copied onto their
 * receipt log entry (src/lib/receipt-scan.ts), so reading a confirmed scan again changes only the scan.
 *
 * A Message Batch is users/{uid}/scanBatches/{batchId} (Anthropic's batch ID) until its results are saved.
 */

type Bucket = ReturnType<ReturnType<typeof getStorage>['bucket']>;

export const SCAN_ID = /^[0-9a-f]{64}$/;

export type ScanStatus = 'uploaded' | 'reading' | 'queued' | 'read' | 'failed';

export interface ScanHint {
  year: number;
  /** 1–12, or null for the year only. */
  month: number | null;
  categoryId: string | null;
}

/** A scan's document, as far as reading it goes. */
export interface StoredScan {
  path: string;
  contentType: string;
  status: ScanStatus;
  hint: ScanHint | null;
  extracted: Extraction | null;
  batchId?: string | null;
  claimedAt?: number;
  createdAt?: number;
  /** A backlog photo's date (its file name): the latest the receipt can be dated, as createdAt is for an upload. */
  takenAt?: number;
  /**
   * Degrees clockwise the stored file must turn to be upright: from the last reading (the model says how it found
   * the photo), or the person's turn in Review. Each read sends the file turned so, which reads better.
   */
  rotation?: Rotation;
  /** How many pages its file has (filePages), set when it's sent in a batch: the batch's reading is checked with it. */
  pages?: number;
}

/** A read left 'reading' this long was cut off (the function's limit is 9 minutes); it can be claimed again. */
const READING_STALE_MS = 10 * 60 * 1000;
/** Anthropic ends every batch within 24 hours; one queued longer than this lost its batch, and can be sent again. */
const QUEUED_STALE_MS = 25 * 60 * 60 * 1000;

export function scanRef(db: Firestore, uid: string, scanId: string): DocumentReference {
  return db.doc(`users/${uid}/receiptScans/${scanId}`);
}

/** Whether a scan can be (re)read now: not already being read or waiting in a batch, unless that was cut off. */
export function claimable(scan: Pick<StoredScan, 'status' | 'claimedAt' | 'batchId'>, now: number): boolean {
  if (scan.status === 'reading') return now - (scan.claimedAt ?? 0) > READING_STALE_MS;
  // Queued with no batch yet is a send in progress, as long as a function runs; one cut off before sending never will.
  if (scan.status === 'queued') return now - (scan.claimedAt ?? 0) > (scan.batchId ? QUEUED_STALE_MS : READING_STALE_MS);
  return true;
}

/** The month a scan was filed under, for checkMonth, from its hint. */
function filedMonth(hint: ScanHint | null): { year: number; month: number } | null {
  return hint && hint.month ? { year: hint.year, month: hint.month } : null;
}

const turnOf = (scan: Pick<StoredScan, 'rotation'>): Rotation => ([90, 180, 270].includes(scan.rotation as number) ? (scan.rotation as Rotation) : 0);

async function loadStored(bucket: Bucket, scan: Pick<StoredScan, 'path' | 'contentType'>): Promise<{ bytes: Buffer; type: ScanType }> {
  const type = scanTypeOf(scan.contentType);
  if (!type) throw new UnreadableFile('Scans can be JPEG, PNG or WebP images, or PDFs.');
  const file = bucket.file(scan.path);
  const [metadata] = await file.getMetadata();
  if (Number(metadata.size) > MAX_SCAN_BYTES) throw new UnreadableFile('That file is over 10 MB.');
  const [bytes] = await file.download();
  return { bytes, type };
}

async function prepareStored(bucket: Bucket, scan: StoredScan): Promise<Prepared> {
  const { bytes, type } = await loadStored(bucket, scan);
  return prepareScan(bytes, type, turnOf(scan));
}


/**
 * The user's other scans with the same date and one of `totals`, for checkDuplicates. Two equality filters: no index
 * needed. Each with its total settled (settleAmounts) by its own subtotal and tax: one stored before totals were put
 * right still has its misread one, so it's looked up by this one's total as read too.
 */
async function othersLike(db: Firestore, uid: string, date: string | null, totals: (number | null)[]): Promise<OtherScan[]> {
  const wanted = [...new Set(totals.filter((t): t is number => t != null))];
  if (!date || !wanted.length) return [];
  const snaps = await Promise.all(wanted.map((t) => db.collection(`users/${uid}/receiptScans`).where('extracted.date', '==', date).where('extracted.totalCents', '==', t).limit(10).get()));
  const docs = [...new Map(snaps.flatMap((s) => s.docs).map((d) => [d.id, d])).values()];
  return docs.map((d) => {
    const amounts = { subtotalCents: d.get('extracted.subtotalCents') ?? null, taxCents: d.get('extracted.taxCents') ?? null, otherTaxCents: d.get('extracted.otherTaxCents') ?? null, tipCents: d.get('extracted.tipCents') ?? null, totalCents: d.get('extracted.totalCents') ?? null, redeemedCents: d.get('extracted.redeemedCents') ?? null };
    return { id: d.id, vendorName: d.get('extracted.vendorName') ?? null, date: d.get('extracted.date') ?? null, totalCents: settleAmounts(amounts).extraction.totalCents, documentType: d.get('extracted.documentType') ?? undefined, time: d.get('extracted.time') ?? null };
  });
}

/** A read the API refused or failed, with what it said (the scan shows the person a plain message). */
function logFailure(scanId: string, reading: Reading) {
  if (!reading.ok && reading.detail) logger.warn('Receipt scan failed', { scanId: scanId.slice(0, 12), error: reading.error, detail: reading.detail.slice(0, 500) });
}

function logCall(uid: string, scanId: string, call: ScanCall | null) {
  if (call) logger.info('Receipt scan call', { scanId: scanId.slice(0, 12), model: call.model, batch: call.batch, inputTokens: call.inputTokens, outputTokens: call.outputTokens, costMicros: call.costMicros });
}

/**
 * Saves a reading. Only while the scan is still the one this reading was for (`expect`): reading it again since, or
 * deleting it, wins. A failed reading keeps an earlier one (Haiku's, when Sonnet was asked again and failed), shown
 * with the error. The calls are added either way: they were paid for.
 */
async function saveReading(
  ref: DocumentReference,
  reading: Reading,
  flags: Flag[],
  calls: ScanCall[],
  expect: { status: ScanStatus; batchId?: string }
): Promise<boolean> {
  return ref.firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get('status') !== expect.status || (expect.batchId && snap.get('batchId') !== expect.batchId)) return false;
    const cost = calls.reduce((s, c) => s + c.costMicros, 0);
    const paid = calls.length ? { calls: FieldValue.arrayUnion(...calls), costMicros: FieldValue.increment(cost) } : {};
    if (reading.ok) {
      tx.update(ref, { status: 'read', extracted: reading.extraction, flags, model: reading.call.model, rotation: reading.extraction.rotation, error: null, readAt: Date.now(), batchId: null, ...paid });
    } else {
      const earlier = snap.get('extracted') as Extraction | null | undefined;
      tx.update(ref, earlier ? { status: 'read', error: reading.error, batchId: null, readAt: Date.now(), ...paid } : { status: 'failed', error: reading.error, batchId: null, ...paid });
    }
    return true;
  });
}

/**
 * A reading settled, and its flags (checkReading). Other scans are stored with their dates and totals settled, so
 * they're looked up by this one's settled date and total: by those as read, a second photo of a receipt whose date or
 * total was put right finds nothing. `pages`: how many its file has (filePages).
 */
export async function checked(db: Firestore, uid: string, scanId: string, scan: Pick<StoredScan, 'hint' | 'takenAt' | 'createdAt'>, reading: Reading, pages: number): Promise<{ reading: Reading; flags: Flag[] }> {
  if (!reading.ok) return { reading, flags: [] };
  const month = filedMonth(scan.hint);
  const scannedAt = scan.takenAt ?? scan.createdAt ?? Date.now();
  const settled = settleReading(reading.extraction, { month, scannedAt, pages }).extraction;
  const { extraction, flags } = checkReading(reading.extraction, {
    month,
    others: await othersLike(db, uid, settled.date, [settled.totalCents, reading.extraction.totalCents]),
    selfId: scanId,
    scannedAt,
    pages,
  });
  return { reading: { ...reading, extraction }, flags };
}

/**
 * Reads one claimed scan now. 'auto' reads with Haiku, then again with Sonnet when Haiku's reading looks wrong
 * (needsEscalation), keeping Sonnet's unless it failed.
 */
export async function readScanNow(
  db: Firestore,
  bucket: Bucket,
  client: Anthropic,
  uid: string,
  scanId: string,
  choice: ScanModelChoice,
  signal?: AbortSignal
): Promise<{ status: 'read' | 'failed'; flags: Flag[]; costMicros: number }> {
  const ref = scanRef(db, uid, scanId);
  const scan = (await ref.get()).data() as StoredScan | undefined;
  if (!scan) return { status: 'failed', flags: [], costMicros: 0 };
  let file: { bytes: Buffer; type: ScanType };
  let prepared: Prepared;
  const turn = turnOf(scan);
  try {
    file = await loadStored(bucket, scan);
    prepared = await prepareScan(file.bytes, file.type, turn);
  } catch (e) {
    const error = e instanceof UnreadableFile ? e.message : 'The file couldn’t be opened.';
    await saveReading(ref, { ok: false, error, call: null, retryable: false }, [], [], { status: 'reading' });
    return { status: 'failed', flags: [], costMicros: 0 };
  }
  const calls: ScanCall[] = [];
  const first = fromTurned(await readLive(client, SCAN_MODELS[choice === 'sonnet' ? 'sonnet' : 'haiku'], prepared, signal), turn);
  if (first.call) calls.push(first.call);
  logCall(uid, scanId, first.call);
  logFailure(scanId, first);
  let { reading, flags } = await checked(db, uid, scanId, scan, first, filePages(prepared));
  if (choice === 'auto' && (!reading.ok ? reading.retryable : needsEscalation(flags))) {
    // Sonnet gets the photo the right way up, when Haiku found it wasn't.
    const upright = reading.ok ? reading.extraction.rotation : turn;
    const again = upright === turn ? prepared : await prepareScan(file.bytes, file.type, upright);
    const second = fromTurned(await readLive(client, SCAN_MODELS.sonnet, again, signal), upright);
    if (second.call) calls.push(second.call);
    logCall(uid, scanId, second.call);
    logFailure(scanId, second);
    if (second.ok || !reading.ok) ({ reading, flags } = await checked(db, uid, scanId, scan, second, filePages(again)));
  }
  await saveReading(ref, reading, flags, calls, { status: 'reading' });
  return { status: reading.ok ? 'read' : 'failed', flags, costMicros: calls.reduce((s, c) => s + c.costMicros, 0) };
}

/** How big one batch's requests may be in all: Anthropic takes 256 MB; this leaves room, and bounds the function's memory. */
const MAX_BATCH_BODY = 100 * 1024 * 1024;
export const MAX_BATCH_REQUESTS = 1000;

export interface BatchDoc {
  uid: string;
  scanIds: string[];
  model: string;
  choice: ScanModelChoice;
  done: boolean;
  createdAt: number;
  collectingUntil?: number;
}

/**
 * Sends claimed ('queued') scans to the Message Batches API at half price: one batch per MAX_BATCH_BODY of
 * requests. A file that can't be opened is marked failed rather than sent. Returns the batches' IDs.
 */
export async function submitBatch(
  db: Firestore,
  bucket: Bucket,
  client: Anthropic,
  uid: string,
  scanIds: string[],
  model: string,
  choice: ScanModelChoice
): Promise<string[]> {
  const ids: string[] = [];
  let requests: Anthropic.Messages.BatchCreateParams.Request[] = [];
  // Each scan's file's pages, kept on it for checking the batch's reading (checked).
  const pages = new Map<string, number>();
  let size = 0;
  const flush = async () => {
    if (!requests.length) return;
    const batch = await client.messages.batches.create({ requests });
    logger.info('Receipt scan batch sent', { batchId: batch.id, model, requests: requests.length });
    const scanIdsInBatch = requests.map((r) => r.custom_id);
    // Every request in it is paid for now, so the batch is recorded first and on its own: collecting finds batches
    // only through this document. A scan deleted since it was prepared mustn't stop that, or the others joining it.
    await db.doc(`users/${uid}/scanBatches/${batch.id}`).set({ uid, scanIds: scanIdsInBatch, model, choice, done: false, createdAt: Date.now() } satisfies BatchDoc);
    for (let i = 0; i < scanIdsInBatch.length; i += 100) {
      const refs = scanIdsInBatch.slice(i, i + 100).map((id) => scanRef(db, uid, id));
      await db.runTransaction(async (tx) => {
        const snaps = await tx.getAll(...refs);
        for (const s of snaps) if (s.exists && s.get('status') === 'queued') tx.update(s.ref, { batchId: batch.id, pages: pages.get(s.id) ?? 1 });
      });
    }
    ids.push(batch.id);
    requests = [];
    size = 0;
  };
  for (const scanId of scanIds) {
    const ref = scanRef(db, uid, scanId);
    const scan = (await ref.get()).data() as StoredScan | undefined;
    if (!scan) continue;
    let prepared: Prepared;
    try {
      prepared = await prepareStored(bucket, scan);
    } catch (e) {
      const error = e instanceof UnreadableFile ? e.message : 'The file couldn’t be opened.';
      await saveReading(ref, { ok: false, error, call: null, retryable: false }, [], [], { status: 'queued' });
      continue;
    }
    const bytes = Math.ceil((preparedBytes(prepared) * 4) / 3) + 4096;
    if (size + bytes > MAX_BATCH_BODY || requests.length >= MAX_BATCH_REQUESTS) await flush();
    requests.push({ custom_id: scanId, params: scanRequest(model, prepared) });
    pages.set(scanId, filePages(prepared));
    size += bytes;
  }
  await flush();
  return ids;
}

/**
 * Saves a batch's results once it has ended, and returns whether it's done. Safe to run twice at once (the
 * schedule and the backlog import): a batch is claimed for a few minutes, and each scan is saved only while it's
 * still waiting on this batch. With 'auto', Haiku readings that look wrong go to a Sonnet batch; the Haiku one is
 * kept on the scan meanwhile, so it's what shows if Sonnet's fails.
 */
export async function collectBatch(bucket: Bucket, client: Anthropic, docRef: DocumentReference): Promise<'done' | 'waiting' | 'busy'> {
  const db = docRef.firestore;
  const batchId = docRef.id;
  const now = Date.now();
  const claimed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    if (!snap.exists || snap.get('done')) return null;
    if ((snap.get('collectingUntil') ?? 0) > now) return 'busy' as const;
    tx.update(docRef, { collectingUntil: now + 8 * 60 * 1000 });
    return snap.data() as BatchDoc;
  });
  if (claimed === null) return 'done';
  if (claimed === 'busy') return 'busy';
  const batch = await client.messages.batches.retrieve(batchId);
  if (batch.processing_status !== 'ended') {
    await docRef.update({ collectingUntil: 0 });
    return 'waiting';
  }
  const { uid, choice } = claimed;
  const escalate: string[] = [];
  for await (const item of await client.messages.batches.results(batchId)) {
    const scanId = item.custom_id;
    if (!SCAN_ID.test(scanId)) continue;
    const ref = scanRef(db, uid, scanId);
    const scan = (await ref.get()).data() as StoredScan | undefined;
    if (!scan || scan.status !== 'queued' || scan.batchId !== batchId) continue;
    const { reading, flags } = await checked(db, uid, scanId, scan, fromTurned(readingOfBatchResult(item.result), turnOf(scan)), scan.pages ?? 1);
    logCall(uid, scanId, reading.call);
    logFailure(scanId, reading);
    const escalating = choice === 'auto' && claimed.model === SCAN_MODELS.haiku && (!reading.ok ? reading.retryable : needsEscalation(flags));
    if (escalating) {
      // Keep Haiku's reading and its cost on the scan, still queued, for the Sonnet batch to replace.
      await db.runTransaction(async (tx) => {
        const current = await tx.get(ref);
        if (current.get('status') !== 'queued' || current.get('batchId') !== batchId) return;
        const paid = reading.call ? { calls: FieldValue.arrayUnion(reading.call), costMicros: FieldValue.increment(reading.call.costMicros) } : {};
        // With the rotation Haiku found, so the Sonnet batch sends the photo the right way up.
        tx.update(ref, { ...(reading.ok ? { extracted: reading.extraction, flags, model: reading.call.model, rotation: reading.extraction.rotation } : {}), batchId: null, claimedAt: Date.now(), ...paid });
      });
      escalate.push(scanId);
    } else {
      await saveReading(ref, reading, flags, reading.call ? [reading.call] : [], { status: 'queued', batchId });
    }
  }
  if (escalate.length) {
    try {
      await submitBatch(db, bucket, client, uid, escalate, SCAN_MODELS.sonnet, 'sonnet');
    } catch (e) {
      logger.error('Sending a scan batch to Sonnet failed', { batchId, message: e instanceof Error ? e.message : String(e) });
      // As scanReceipts does: those not sent keep Haiku's reading, shown with the error, or fail, to be read again.
      const error = 'The second reading couldn’t be sent. Read it again to try.';
      const snaps = await db.getAll(...escalate.map((id) => scanRef(db, uid, id)));
      const writer = db.batch();
      for (const s of snaps) {
        if (s.exists && s.get('status') === 'queued' && !s.get('batchId')) writer.update(s.ref, s.get('extracted') ? { status: 'read', error, readAt: Date.now() } : { status: 'failed', error });
      }
      await writer.commit().catch(() => undefined);
    }
  }
  await docRef.update({ done: true, endedAt: Date.now(), collectingUntil: 0, counts: batch.request_counts });
  return 'done';
}

/**
 * Claims scans for reading: each must exist, be in this user's folder, and not be mid-read (claimable). Counts them
 * against the user's daily allowance in the same transaction, so a refusal claims and counts nothing. Returns the IDs
 * claimed: a scan already being read is left out, not an error.
 */
export async function claimScans(
  db: Firestore,
  uid: string,
  scanIds: string[],
  choice: ScanModelChoice,
  mode: ScanMode,
  dailyLimit: number
): Promise<{ claimed: string[]; skipped: string[] } | { limit: number; used: number }> {
  const counter = db.doc(`users/${uid}/meta/scanReads`);
  const refs = scanIds.map((id) => scanRef(db, uid, id));
  return db.runTransaction(async (tx) => {
    const [reads, ...snaps] = await tx.getAll(counter, ...refs);
    const now = Date.now();
    const day = new Date(now).toISOString().slice(0, 10);
    const used = reads.get('day') === day ? Number(reads.get('count')) || 0 : 0;
    const ok = snaps.filter((s) => s.exists && s.get('path') === `users/${uid}/receiptScans/${s.id}` && claimable(s.data() as StoredScan, now));
    if (used + ok.length > dailyLimit) return { limit: dailyLimit, used };
    tx.set(counter, { day, count: used + ok.length });
    for (const s of ok) tx.update(s.ref, { status: mode === 'live' ? 'reading' : 'queued', modelChoice: choice, mode, claimedAt: now, error: null });
    const claimed = new Set(ok.map((s) => s.id));
    return { claimed: [...claimed], skipped: scanIds.filter((id) => !claimed.has(id)) };
  });
}

export type { ScanMode };
