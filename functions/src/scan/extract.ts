import Anthropic from '@anthropic-ai/sdk';

import type { Prepared } from './prepare';
import { scanCall, type ScanCall, type TokenUsage } from './pricing';
import { parseExtraction, SCAN_PROMPT, SCAN_SCHEMA, type Extraction, type Rotation } from './schema';

/**
 * Reading a prepared scan with a model, live (one request) or as one request of a Message Batch. Only server code
 * calls this: the API key is a Functions secret, or the backlog import's environment, never in the app.
 */

/** Room for the model's thinking and the JSON; a receipt's answer is well under a thousand tokens. */
const MAX_TOKENS = 8000;

/** The request for one scan. Low effort: reading a receipt needs little reasoning, and thinking tokens are billed as output. */
export function scanRequest(model: string, prepared: Prepared): Anthropic.MessageCreateParamsNonStreaming {
  const files: Anthropic.ContentBlockParam[] =
    prepared.kind === 'pdf'
      ? [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: prepared.data.toString('base64') } }]
      : prepared.parts.map((p) => ({ type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.data.toString('base64') } }));
  // A long strip comes in parts (prepare.ts): say so, so they're read as one receipt.
  const parts: Anthropic.ContentBlockParam[] =
    files.length > 1 ? [{ type: 'text', text: `These ${files.length} images are overlapping parts of one photo of a long receipt, in order along the strip.` }] : [];
  return {
    model,
    max_tokens: MAX_TOKENS,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCAN_SCHEMA } },
    messages: [{ role: 'user', content: [...files, ...parts, { type: 'text', text: SCAN_PROMPT }] }],
  };
}

export type Reading =
  | { ok: true; extraction: Extraction; call: ScanCall }
  /** `detail`: what the API said, for logs and the try script (the error is what the person sees). */
  | { ok: false; error: string; call: ScanCall | null; retryable: boolean; detail?: string };

/** What readingOf reads of a response, live or from a batch. */
type AnyMessage = { model: string; stop_reason: string | null; usage: TokenUsage; content: Array<{ type: string; text?: string }> };

/** A reading of a file sent turned `turn`°: its rotation made the stored file's (the model said how far from what it saw). */
export function fromTurned(reading: Reading, turn: Rotation): Reading {
  if (!reading.ok) return reading;
  return { ...reading, extraction: { ...reading.extraction, rotation: ((turn + reading.extraction.rotation) % 360) as Rotation } };
}

/** What a response says, checked: never trusted to be the right shape, even with structured output. */
export function readingOf(message: AnyMessage, batch: boolean): Reading {
  const call = scanCall(message.model, message.usage, batch);
  if (message.stop_reason === 'refusal') return { ok: false, error: 'The model declined to read this file.', call, retryable: false };
  if (message.stop_reason === 'max_tokens') return { ok: false, error: 'The reading was cut off. Try again with the other model.', call, retryable: true };
  const text = message.content.find((b) => b.type === 'text')?.text ?? '';
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: 'The model’s answer wasn’t readable.', call, retryable: true };
  }
  const extraction = parseExtraction(json);
  return extraction ? { ok: true, extraction, call } : { ok: false, error: 'The model’s answer wasn’t a receipt reading.', call, retryable: true };
}

/**
 * One live read. Rate limits, overloads and dropped connections are retried by the SDK with exponential backoff
 * (the client's maxRetries); what's still failing after that comes back as a failed reading. A declined Sonnet
 * request is retried server-side on the fallback model Anthropic picks for its category (`fallbacks: 'default'`);
 * Haiku 5.5 has no server-side fallback.
 */
export async function readLive(client: Anthropic, model: string, prepared: Prepared, signal?: AbortSignal): Promise<Reading> {
  const params = scanRequest(model, prepared);
  try {
    const message = model.startsWith('claude-sonnet')
      ? await client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal })
      : await client.messages.create(params, { signal });
    return readingOf(message as AnyMessage, false);
  } catch (e) {
    if (e instanceof Anthropic.BadRequestError) return { ok: false, error: 'That file couldn’t be read as a receipt.', call: null, retryable: false, detail: e.message };
    // The key is wrong or not allowed: another model or another try won't help.
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      return { ok: false, error: 'The receipt reader’s API key isn’t working. The app’s owner needs to check it.', call: null, retryable: false, detail: e.message };
    }
    if (e instanceof Anthropic.RateLimitError) return { ok: false, error: 'Too many receipts at once. Try again in a minute.', call: null, retryable: true, detail: e.message };
    if (e instanceof Anthropic.APIError) return { ok: false, error: 'The receipt reader isn’t available right now. Try again later.', call: null, retryable: true, detail: e.message };
    throw e;
  }
}

/** A batch result, as readingOf reads a live response. */
export function readingOfBatchResult(result: Anthropic.Messages.MessageBatchResult): Reading {
  if (result.type === 'succeeded') return readingOf(result.message as AnyMessage, true);
  if (result.type === 'errored') {
    const invalid = result.error.error?.type === 'invalid_request_error';
    const detail = result.error.error?.message;
    return { ok: false, error: invalid ? 'That file couldn’t be read as a receipt.' : 'The batch couldn’t read this receipt. Try again.', call: null, retryable: !invalid, ...(detail ? { detail } : {}) };
  }
  return { ok: false, error: result.type === 'expired' ? 'The batch ran out of time before reading this receipt. Try again.' : 'The batch was cancelled.', call: null, retryable: true };
}
