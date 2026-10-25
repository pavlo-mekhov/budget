import Anthropic from '@anthropic-ai/sdk';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { HttpsError, onCall } from 'firebase-functions/https';
import { defineSecret } from 'firebase-functions/params';

import { mediaTypeOf, RECEIPT_PROMPT, RECEIPT_SCHEMA } from './receipt';

initializeApp();

/** Set with `firebase functions:secrets:set ANTHROPIC_API_KEY`. */
const anthropicKey = defineSecret('ANTHROPIC_API_KEY');

/** Next to the Firestore database (Toronto). */
const REGION = 'northamerica-northeast2';
const MAX_BYTES = 10 * 1024 * 1024;

/**
 * Read a receipt the signed-in user uploaded: users/{uid}/receipts/{receiptId} names the file in Storage.
 * Claude reads it into JSON (merchant, date, totals, tax, lines), which is saved on that document and returned.
 */
export const readReceipt = onCall({ region: REGION, secrets: [anthropicKey], memory: '512MiB', timeoutSeconds: 120 }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in to read receipts.');
  const receiptId: unknown = request.data?.receiptId;
  if (typeof receiptId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(receiptId)) throw new HttpsError('invalid-argument', 'No receipt given.');

  const doc = getFirestore().doc(`users/${uid}/receipts/${receiptId}`);
  const snap = await doc.get();
  const path: unknown = snap.get('path');
  const mediaType = mediaTypeOf(String(snap.get('contentType') ?? ''));
  // Only the user's own folder: the path is theirs to write, so it's checked, not trusted.
  if (!snap.exists || typeof path !== 'string' || !path.startsWith(`users/${uid}/receipts/`)) throw new HttpsError('not-found', 'That receipt isn’t there.');
  if (!mediaType) throw new HttpsError('invalid-argument', 'Receipts can be JPEG, PNG or WebP photos, or PDFs.');

  const file = getStorage().bucket().file(path);
  const [metadata] = await file.getMetadata();
  if (Number(metadata.size) > MAX_BYTES) throw new HttpsError('invalid-argument', 'That receipt is over 10 MB.');
  const [bytes] = await file.download();
  const data = bytes.toString('base64');

  const failed = async (message: string) => {
    await doc.update({ status: 'failed', error: message });
    return message;
  };

  const client = new Anthropic({ apiKey: anthropicKey.value() });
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
    });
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
  await doc.update({ status: 'read', result, readAt: Date.now() });
  return { result };
});
