import type { Invoice } from './types';

/**
 * Invoice sync's set-up: the secret the invoicing platform signs with, and the address it sends to. The
 * invoiceWebhook function (functions/src/index.ts) checks the signature; the README has the platform's side.
 */

/** 32 random bytes as 64 lowercase hex characters: firestore.rules accepts only that. */
export const WEBHOOK_SECRET = /^[0-9a-f]{64}$/;

/**
 * A new secret from the platform's cryptographic random numbers. Throws where there are none: Hermes
 * (iOS/Android) has no Web Crypto, and Math.random() isn't fit for a secret.
 */
export function newWebhookSecret(random: Pick<Crypto, 'getRandomValues'> | null = globalThis.crypto ?? null): string {
  if (!random?.getRandomValues) throw new Error('This device can’t make a secure secret. Set up invoice sync in a web browser.');
  const bytes = random.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The address the platform posts to. Firebase prints a 2nd-gen HTTPS function's address at deploy, and its
 * docs show this cloudfunctions.net form; such a function also gets a Cloud Run address (…a.run.app). We
 * believe both reach it, but haven't confirmed it on this project: if `firebase deploy` prints another URL,
 * use that one with the same ?b=… (and ?u=…) on the end (README, "Invoice sync").
 *
 * A business in a space of its own (shared businesses) is found by its ID alone. One still in the profile (legacy
 * mode) needs whose it is too, `uid`; that address keeps working after the migration.
 */
export function webhookUrl(projectId: string, businessId: string, region: string, uid?: string): string {
  const user = uid === undefined ? '' : `u=${encodeURIComponent(uid)}&`;
  return `https://${region}-${projectId}.cloudfunctions.net/invoiceWebhook?${user}b=${encodeURIComponent(businessId)}`;
}

/** What sync has brought in for a business: how many invoices, and the latest one's last change (ms; null: none yet). */
export function syncStatus(invoices: Pick<Invoice, 'businessId' | 'updatedAt'>[], businessId: string): { count: number; latestUpdatedAt: number | null } {
  const own = invoices.filter((i) => i.businessId === businessId);
  return { count: own.length, latestUpdatedAt: own.length ? Math.max(...own.map((i) => i.updatedAt)) : null };
}
