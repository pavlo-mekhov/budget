import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * What the user's invoicing platform sends the invoiceWebhook function, and how it's checked: the signature
 * (HMAC-SHA256 of `<timestamp>.<raw body>` with the business's secret), the timestamp's age, and every field.
 * Pure, so the root Jest runs its tests (functions/src/__tests__). The app's types for what's stored are in
 * src/lib/types.ts (Invoice, InvoicePayment): keep the two in step.
 */

/** A request older (or further ahead) than this is refused, so a captured one can't be replayed later. */
export const TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;

/** One event at a time: an invoice is a few hundred bytes. */
export const MAX_BODY_BYTES = 64 * 1024;

/** Firebase Auth UIDs (28 characters for the SDK's own, up to 128 for custom ones). */
export const UID = /^[A-Za-z0-9_-]{1,128}$/;
/** The app's business IDs (randomId), and the platform's invoice, payment and client IDs. */
export const ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * A stored invoice's or payment's document ID (users/{uid}/invoices/{…}, invoicePayments/{…}): the business's ID
 * and the platform's, joined by ':', which neither can contain. Per business, so a deleted business's invoices
 * (left behind: the app can't delete them) never block the same IDs sent again for another business.
 */
export function storedId(businessId: string, platformId: string): string {
  if (!ID.test(businessId) || !ID.test(platformId)) throw new Error('Not a business or platform ID.');
  return `${businessId}:${platformId}`;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** RFC 3339, e.g. "2026-10-24T15:04:05Z" or "2026-10-24T11:04:05.123-04:00". */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

export const INVOICE_STATUSES = ['sent', 'paid', 'partial', 'void'] as const;
/** 'other': the platform has no method recorded for the payment. */
export const PAYMENT_METHODS = ['etransfer', 'cheque', 'cash', 'card', 'other'] as const;
export const CURRENCIES = ['CAD', 'USD'] as const;

export interface InvoiceEvent {
  type: 'invoice.upserted';
  invoice: {
    id: string;
    number: string;
    client: { id: string; name: string };
    issueDate: string;
    dueDate: string | null;
    currency: (typeof CURRENCIES)[number];
    subtotalCents: number;
    taxCents: number;
    totalCents: number;
    status: (typeof INVOICE_STATUSES)[number];
    url: string | null;
    /** Milliseconds since the epoch, from the RFC 3339 timestamp sent. */
    updatedAt: number;
  };
}

export interface PaymentEvent {
  type: 'payment.recorded';
  payment: {
    id: string;
    invoiceId: string;
    amountCents: number;
    date: string;
    method: (typeof PAYMENT_METHODS)[number];
    reference: string | null;
  };
}

export type WebhookEvent = InvoiceEvent | PaymentEvent;

/** Is the X-Timestamp header (unix seconds) within the tolerance of now? */
export function timestampFresh(header: unknown, nowMs: number): header is string {
  if (typeof header !== 'string' || !/^\d{1,12}$/.test(header)) return false;
  return Math.abs(nowMs / 1000 - Number(header)) <= TIMESTAMP_TOLERANCE_SECONDS;
}

/** The X-Signature header's value for this body: `sha256=` and the hex HMAC. The secret is used as the UTF-8 key, as typed. */
export function signatureFor(secret: string, timestamp: string, rawBody: Buffer): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')}`;
}

/** Does the X-Signature header match? Compared in constant time; a malformed header is a mismatch. */
export function signatureMatches(secret: string, timestamp: string, rawBody: Buffer, header: unknown): boolean {
  if (typeof header !== 'string') return false;
  const sent = /^sha256=([0-9a-fA-F]{64})$/.exec(header.trim());
  if (!sent) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();
  return timingSafeEqual(Buffer.from(sent[1], 'hex'), expected);
}

/** Why a request was refused, for the log (never the headers, the body or the secret); every one is the same 401. */
export type WebhookAuth = { ok: true } | { ok: false; reason: string };

/**
 * Is a request (its timestamp already checked fresh) the business's own? The secret is read first and the
 * profile only once the signature matches: the URL is public and each read is billed, so a request not signed
 * with the secret costs one read, not two. A business deleted in the app keeps nothing coming in, even if its
 * secret was left behind. A read that fails throws, for the caller to answer 5xx.
 */
export async function authenticateWebhook(request: {
  businessId: string;
  timestamp: string;
  rawBody: Buffer;
  signature: unknown;
  /** The stored secret's `secret` field (users/{uid}/webhookSecrets/{businessId}), or undefined. */
  readSecret: () => Promise<unknown>;
  /** The profile's `businesses` (users/{uid}), or undefined. */
  readBusinesses: () => Promise<unknown>;
}): Promise<WebhookAuth> {
  const secret = await request.readSecret();
  if (typeof secret !== 'string' || !secret) return { ok: false, reason: 'no secret' };
  if (!signatureMatches(secret, request.timestamp, request.rawBody, request.signature)) return { ok: false, reason: 'signature' };
  const businesses = await request.readBusinesses();
  if (!Array.isArray(businesses) || !businesses.some((b) => b?.id === request.businessId)) return { ok: false, reason: 'no such business' };
  return { ok: true };
}

/** A real calendar day as "YYYY-MM-DD". */
function isISODate(v: unknown): v is string {
  if (typeof v !== 'string' || !ISO_DATE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const isCents = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const oneOf = <T extends string>(values: readonly T[], v: unknown): v is T => typeof v === 'string' && (values as readonly string[]).includes(v);

type Parsed = { ok: true; event: WebhookEvent } | { ok: false; error: string };

/**
 * Check an event's JSON field by field. Only the fields below are kept: anything else the platform sends is
 * ignored rather than refused, so adding a field there doesn't break the sync. A field below that's missing
 * or of the wrong type is refused with what's wrong (the message names the field, never its value).
 */
export function parseWebhookEvent(body: unknown): Parsed {
  if (!isRecord(body)) return { ok: false, error: 'The body must be a JSON object.' };
  if (body.type === 'invoice.upserted') return parseInvoice(body.invoice);
  if (body.type === 'payment.recorded') return parsePayment(body.payment);
  return { ok: false, error: 'Unknown event type.' };
}

function parseInvoice(v: unknown): Parsed {
  const bad = (field: string): Parsed => ({ ok: false, error: `invoice.${field} is missing or invalid.` });
  if (!isRecord(v)) return { ok: false, error: 'invoice is missing or invalid.' };
  if (typeof v.id !== 'string' || !ID.test(v.id)) return bad('id');
  if (!isText(v.number, 64)) return bad('number');
  if (!isRecord(v.client)) return bad('client');
  if (typeof v.client.id !== 'string' || !ID.test(v.client.id)) return bad('client.id');
  if (!isText(v.client.name, 200)) return bad('client.name');
  if (!isISODate(v.issueDate)) return bad('issueDate');
  if (v.dueDate !== null && v.dueDate !== undefined && !isISODate(v.dueDate)) return bad('dueDate');
  if (!oneOf(CURRENCIES, v.currency)) return bad('currency');
  if (!isCents(v.subtotalCents) || v.subtotalCents < 0) return bad('subtotalCents');
  if (!isCents(v.taxCents) || v.taxCents < 0) return bad('taxCents');
  if (!isCents(v.totalCents) || v.totalCents < 0) return bad('totalCents');
  // Exact HST (Phase 8b) relies on the parts adding up.
  if (v.subtotalCents + v.taxCents !== v.totalCents) return { ok: false, error: 'invoice.totalCents must equal subtotalCents + taxCents.' };
  if (!oneOf(INVOICE_STATUSES, v.status)) return bad('status');
  if (v.url !== null && v.url !== undefined && !(typeof v.url === 'string' && v.url.length <= 2000 && /^https:\/\/[^\s]+$/.test(v.url))) return bad('url');
  const updatedAt = typeof v.updatedAt === 'string' && TIMESTAMP.test(v.updatedAt) ? Date.parse(v.updatedAt) : NaN;
  if (!Number.isFinite(updatedAt)) return bad('updatedAt');
  return {
    ok: true,
    event: {
      type: 'invoice.upserted',
      invoice: {
        id: v.id,
        number: v.number.trim(),
        client: { id: v.client.id, name: v.client.name.trim() },
        issueDate: v.issueDate,
        dueDate: (v.dueDate as string | null | undefined) ?? null,
        currency: v.currency,
        subtotalCents: v.subtotalCents,
        taxCents: v.taxCents,
        totalCents: v.totalCents,
        status: v.status,
        url: (v.url as string | null | undefined) ?? null,
        updatedAt,
      },
    },
  };
}

function parsePayment(v: unknown): Parsed {
  const bad = (field: string): Parsed => ({ ok: false, error: `payment.${field} is missing or invalid.` });
  if (!isRecord(v)) return { ok: false, error: 'payment is missing or invalid.' };
  if (typeof v.id !== 'string' || !ID.test(v.id)) return bad('id');
  if (typeof v.invoiceId !== 'string' || !ID.test(v.invoiceId)) return bad('invoiceId');
  if (!isCents(v.amountCents) || v.amountCents <= 0) return bad('amountCents');
  if (!isISODate(v.date)) return bad('date');
  if (!oneOf(PAYMENT_METHODS, v.method)) return bad('method');
  if (v.reference !== null && v.reference !== undefined && !(typeof v.reference === 'string' && v.reference.length <= 200)) return bad('reference');
  return {
    ok: true,
    event: {
      type: 'payment.recorded',
      payment: {
        id: v.id,
        invoiceId: v.invoiceId,
        amountCents: v.amountCents,
        date: v.date,
        method: v.method,
        reference: typeof v.reference === 'string' && v.reference.trim() ? v.reference.trim() : null,
      },
    },
  };
}

/**
 * What to do with an invoice event, given the stored document's updatedAt (null: none stored; the document is
 * the business's own, by storedId). An older update than the stored one is stale (events can arrive out of
 * order); the same one again is written again, which changes nothing.
 */
export function invoiceWrite(stored: { updatedAt: unknown } | null, updatedAt: number): 'write' | 'stale' {
  return stored && typeof stored.updatedAt === 'number' && stored.updatedAt > updatedAt ? 'stale' : 'write';
}
