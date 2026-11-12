/**
 * The rules behind cleaning up receipts and the "Your data" functions (exportMyData, deleteMyData): pure, so the
 * root Jest runs their tests (functions/src/__tests__). index.ts does the reading, writing and deleting.
 */

/** Firebase Auth UIDs (as invoice-webhook.ts) and receipt IDs (randomId, as readReceipt checks them). */
const UID = /^[A-Za-z0-9_-]{1,128}$/;
const RECEIPT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * How old a receipt file or document must be before the daily sweep may take it as left behind. Long past any
 * upload, read (300 s at most) or retry, so nothing still in use is swept.
 */
export const ORPHAN_AFTER_MS = 24 * 60 * 60 * 1000;

/** How recently deleteMyData needs the user to have signed in (the token's auth_time): the app asks again first. */
export const RECENT_SIGN_IN_SECONDS = 5 * 60;

/** A receipt file's user and receipt ID, from its path in Storage (users/{uid}/receipts/{receiptId}), or null. */
export function receiptFileOf(name: string): { uid: string; receiptId: string } | null {
  const parts = name.split('/');
  if (parts.length !== 4 || parts[0] !== 'users' || parts[2] !== 'receipts') return null;
  const [, uid, , receiptId] = parts;
  return UID.test(uid) && RECEIPT_ID.test(receiptId) ? { uid, receiptId } : null;
}

/** Is a file or document made at `createdAt` (ms, or an RFC 3339 time as Storage gives it) old enough to sweep? */
export function oldEnough(createdAt: unknown, nowMs: number): boolean {
  const at = typeof createdAt === 'number' ? createdAt : typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
  // A time that can't be read is old: nothing the app or the functions write lacks one.
  return !Number.isFinite(at) || nowMs - at > ORPHAN_AFTER_MS;
}

/**
 * Should a receipt document go, along with its file? Only when the transaction it was for is gone and no other
 * row links it (a transaction's `receiptId`): firestore.rules let the app write a row's receiptId, so a copy of
 * the field on another row would otherwise lose that row its receipt.
 */
export function receiptLeftBehind(receipt: { transactionExists: boolean; linkedElsewhere: boolean }): boolean {
  return !receipt.transactionExists && !receipt.linkedElsewhere;
}

/** Did the user sign in (or sign in again) recently enough to delete everything? `authTime` is in unix seconds. */
export function signedInRecently(authTime: unknown, nowMs: number): boolean {
  return typeof authTime === 'number' && Number.isFinite(authTime) && nowMs / 1000 - authTime <= RECENT_SIGN_IN_SECONDS;
}

/**
 * A stored value as plain JSON for the export. The app stores numbers, strings, booleans, lists and maps; a
 * Firestore Timestamp becomes its ISO time, a document reference its path, bytes base64, anything else its string.
 */
export function exportValue(v: unknown): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  if (Array.isArray(v)) return v.map(exportValue);
  if (typeof v === 'object') {
    const o = v as { toDate?: unknown; path?: unknown; firestore?: unknown; toBase64?: unknown; latitude?: unknown; longitude?: unknown };
    if (typeof o.toDate === 'function') return (o.toDate as () => Date).call(v).toISOString();
    if (typeof o.path === 'string' && o.firestore) return o.path;
    if (typeof o.toBase64 === 'function') return (o.toBase64 as () => string).call(v);
    if (Buffer.isBuffer(v)) return v.toString('base64');
    if (Object.getPrototypeOf(v) === Object.prototype) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, exportValue(x)]));
    if (typeof o.latitude === 'number' && typeof o.longitude === 'number') return { latitude: o.latitude, longitude: o.longitude };
  }
  return v === undefined ? null : String(v);
}

/**
 * One document's fields for the export. A business's invoice sync secret is left out (createdAt stays): the
 * app never shows it again after setting it up, so a download shouldn't be a way to read it back.
 */
export function exportFields(collection: string, data: Record<string, unknown>): Record<string, unknown> {
  const { secret: _secret, ...rest } = data;
  return exportValue(collection === 'webhookSecrets' ? rest : data) as Record<string, unknown>;
}
