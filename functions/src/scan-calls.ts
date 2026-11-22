import Anthropic from '@anthropic-ai/sdk';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { HttpsError, onCall } from 'firebase-functions/https';
import { logger } from 'firebase-functions/logger';
import { onSchedule } from 'firebase-functions/scheduler';

import { anthropicKey, enforceAppCheck } from './params';
import { claimScans, collectBatch, readScanNow, SCAN_ID, scanRef, submitBatch } from './scan/process';
import { SCAN_MODELS, type ScanMode, type ScanModelChoice } from './scan/pricing';

/**
 * Receipt scanning's functions (docs/receipt-scanning.md). Only users the owner listed in receiptReaders/{uid} can
 * scan, as for readReceipt: sign-up is open and each reading is a paid call on the owner's key.
 */

/** Next to the Firestore database (Toronto). */
const REGION = 'northamerica-northeast2';

/** Scans read per user per UTC day, live and batched together (users/{uid}/meta/scanReads, which only this writes). */
export const DAILY_SCANS = 300;
/** At most this many scans in one batch request from the app. */
const MAX_BATCH_SCANS = 200;

/**
 * Each live try gets 120 s; the SDK retries rate limits, overloads and timeouts with exponential backoff, 3 times.
 * The whole read (two models with 'auto') is cut off at 270 s, inside the function's 300.
 */
const TRY_MS = 120_000;
const LIVE_TOTAL_MS = 270_000;

const CHOICES: readonly ScanModelChoice[] = ['auto', 'haiku', 'sonnet'];

function anthropic(): Anthropic {
  return new Anthropic({ apiKey: anthropicKey.value(), timeout: TRY_MS, maxRetries: 3 });
}

async function requireReader(uid: string | undefined): Promise<string> {
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in to scan receipts.');
  if (!(await getFirestore().doc(`receiptReaders/${uid}`).get()).exists) throw new HttpsError('permission-denied', 'Scanning receipts isn’t turned on for this account.');
  return uid;
}

/**
 * Reads scans the user uploaded (users/{uid}/receiptScans/{id}, created by the app as 'uploaded'): `live` reads
 * one now and returns it; `batch` sends up to MAX_BATCH_SCANS to the Message Batches API at half the price, and the
 * readings land when the batch ends (collectScanBatches, or checkScanBatches when the app asks). `model` is 'auto'
 * (Haiku, then Sonnet when Haiku's reading looks wrong), 'haiku' or 'sonnet'. A scan already read can be read again
 * (another model, say): only the scan changes, never a receipt the user confirmed from it.
 */
export const scanReceipts = onCall(
  { region: REGION, secrets: [anthropicKey], memory: '1GiB', timeoutSeconds: 300, maxInstances: 3, concurrency: 4, enforceAppCheck },
  async (request) => {
    const uid = await requireReader(request.auth?.uid);
    const ids: unknown = request.data?.scanIds;
    const choice: unknown = request.data?.model ?? 'auto';
    const mode: unknown = request.data?.mode ?? 'live';
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === 'string' && SCAN_ID.test(id))) throw new HttpsError('invalid-argument', 'No scans given.');
    if (!CHOICES.includes(choice as ScanModelChoice)) throw new HttpsError('invalid-argument', 'Pick Auto, Haiku or Sonnet.');
    if (mode !== 'live' && mode !== 'batch') throw new HttpsError('invalid-argument', 'Pick live or batch.');
    if (mode === 'live' && ids.length !== 1) throw new HttpsError('invalid-argument', 'Read one scan at a time live.');
    if (ids.length > MAX_BATCH_SCANS) throw new HttpsError('invalid-argument', `At most ${MAX_BATCH_SCANS} scans in one batch.`);
    const scanIds = [...new Set(ids as string[])];

    const db = getFirestore();
    const claim = await claimScans(db, uid, scanIds, choice as ScanModelChoice, mode as ScanMode, DAILY_SCANS);
    if ('limit' in claim) throw new HttpsError('resource-exhausted', `That’s more than ${claim.limit} receipts scanned today (${claim.used} so far), the most for a day. Try again tomorrow.`);
    if (!claim.claimed.length) return { results: [], skipped: claim.skipped };

    const bucket = getStorage().bucket();
    if (mode === 'live') {
      const scanId = claim.claimed[0];
      try {
        const result = await readScanNow(db, bucket, anthropic(), uid, scanId, choice as ScanModelChoice, AbortSignal.timeout(LIVE_TOTAL_MS));
        return { results: [{ scanId, ...result }], skipped: claim.skipped };
      } catch (e) {
        logger.error('scanReceipts failed', { message: e instanceof Error ? e.message : String(e) });
        await scanRef(db, uid, scanId).update({ status: 'failed', error: 'The receipt couldn’t be read. Try again.' }).catch(() => undefined);
        throw new HttpsError('internal', 'The receipt couldn’t be read. Try again.');
      }
    }

    const model = SCAN_MODELS[choice === 'sonnet' ? 'sonnet' : 'haiku'];
    try {
      const batchIds = await submitBatch(db, bucket, anthropic(), uid, claim.claimed, model, choice as ScanModelChoice);
      return { batchIds, queued: claim.claimed, skipped: claim.skipped };
    } catch (e) {
      logger.error('scanReceipts couldn’t send a batch', { message: e instanceof Error ? e.message : String(e) });
      // Those not sent are freed to try again; any in a batch that was sent (it has their batchId) stay queued for it.
      const snaps = await db.getAll(...claim.claimed.map((id) => scanRef(db, uid, id)));
      const writer = db.batch();
      for (const s of snaps) if (s.exists && s.get('status') === 'queued' && !s.get('batchId')) writer.update(s.ref, { status: 'failed', error: 'The batch couldn’t be sent. Try again.' });
      await writer.commit().catch(() => undefined);
      throw new HttpsError('unavailable', 'The batch couldn’t be sent. Try again in a minute.');
    }
  }
);

/** Saves the results of the user's batches that have ended; the app calls it when the review queue is open. */
export const checkScanBatches = onCall(
  { region: REGION, secrets: [anthropicKey], memory: '1GiB', timeoutSeconds: 540, maxInstances: 2, enforceAppCheck },
  async (request) => {
    const uid = await requireReader(request.auth?.uid);
    const open = await getFirestore().collection(`users/${uid}/scanBatches`).where('done', '==', false).get();
    const client = anthropic();
    const bucket = getStorage().bucket();
    const batches: { batchId: string; state: string }[] = [];
    for (const d of open.docs) batches.push({ batchId: d.id, state: await collectBatch(bucket, client, d.ref) });
    return { batches };
  }
);

/** Every 10 minutes, every user's ended batches, so readings land with nobody waiting in the app. */
export const collectScanBatches = onSchedule(
  { schedule: 'every 10 minutes', region: REGION, secrets: [anthropicKey], memory: '1GiB', timeoutSeconds: 540, maxInstances: 1 },
  async () => {
    const open = await getFirestore().collectionGroup('scanBatches').where('done', '==', false).get();
    if (open.empty) return;
    const client = anthropic();
    const bucket = getStorage().bucket();
    for (const d of open.docs) {
      try {
        await collectBatch(bucket, client, d.ref);
      } catch (e) {
        logger.error('Collecting a scan batch failed', { batchId: d.id, message: e instanceof Error ? e.message : String(e) });
      }
    }
  }
);
