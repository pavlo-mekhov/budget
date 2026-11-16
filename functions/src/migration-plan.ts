/**
 * What migrateToSharedBusinesses writes: worked out from a snapshot of the user's data, so it's pure and the root
 * Jest tests it (functions/src/__tests__). index.ts reads the snapshot and applies the plan.
 *
 * Each business in the profile becomes a space of its own, businesses/{id}, with the same IDs as before: its
 * accounts (users/{uid}/accounts with that businessId), their transactions, imports and receipts, its invoices,
 * payments, credit notes and invoice sync secret, and the business and transfer categories with the rules that point
 * at them. The user's own copies stay where they are until cleanupLegacyBusinessData. Every write is a whole `set` by
 * ID, so running it again writes the same; invoices, payments and credit notes are written only where the space has
 * none or an older one (a payment's age is its last change, recorded or reversed: paymentChangedAt).
 */

import { paymentChangedAt } from './invoice-webhook';
import { ownerNamesOf } from './members';

/** A stored document: its ID and fields. */
export interface Doc {
  id: string;
  data: Record<string, unknown>;
}

export interface ProfileBusiness {
  id: string;
  name: string;
  revenueBasis?: unknown;
  revenueBasisFrom?: unknown;
  webhookSecretAt?: unknown;
}

export interface MigrationSnapshot {
  uid: string;
  /** The user's email, for their entry in each business's members. */
  email: string | null;
  profile: {
    displayName: string;
    ownNames?: string[];
    businesses: ProfileBusiness[];
    hst?: unknown;
    dismissedPaymentChecks?: string[];
    /**
     * The money put into and taken out of each business before the app (the app's Profile.moneyBeforeApp: a list of
     * `{id, putInBeforeCents, takenOutBeforeCents}`), which goes onto the business's document.
     */
    moneyBeforeApp?: unknown;
  };
  /** users/{uid}/… */
  accounts: Doc[];
  transactions: Doc[];
  imports: Doc[];
  receipts: Doc[];
  categories: Doc[];
  rules: Doc[];
  invoices: Doc[];
  payments: Doc[];
  creditNotes: Doc[];
  /** users/{uid}/webhookSecrets, by business ID. */
  secrets: Doc[];
  /**
   * What each business's space already holds, by document ID: its invoices' and credit notes' updatedAt, and its
   * payments' paymentChangedAt (null for one with none).
   */
  existing: Record<string, { invoices: Record<string, unknown>; payments: Record<string, unknown>; creditNotes: Record<string, unknown> }>;
  now: number;
}

/** One document to write whole (or, with merge, the fields given). */
export interface Write {
  path: string;
  data: Record<string, unknown>;
  merge?: boolean;
  /** What it is, for the progress counts: 'accounts', 'transactions', … */
  kind: string;
  /** The business it's for; null: the user's own space. */
  businessId: string | null;
}

export interface MigrationPlan {
  /** Each business's document, before its status ('migrating', then 'active') is set. */
  businesses: { id: string; doc: Record<string, unknown> }[];
  writes: Write[];
  /** Receipt files to copy in Storage. */
  files: { from: string; to: string }[];
  /** How many of each kind go to each business, to check against what's there once copied. */
  counts: Record<string, Record<string, number>>;
  /** Rows in a business's account the user filed to another business: copied with it as they are, and listed. */
  skipped: { transactionId: string; accountId: string; businessId: string }[];
}

const BUSINESS_GROUPS = ['business', 'transfer'];

/** Whose money a row is, given the space it ends up in (null: personal), as businessOf reads it. */
export function ownerOf(row: Record<string, unknown>, accountOwner: string | null, businesses: Set<string>): string | null {
  const id = row.businessId !== undefined ? row.businessId : accountOwner;
  return typeof id === 'string' && businesses.has(id) ? id : null;
}

/** The member entry for a business's owner. */
export function ownerMember(uid: string, email: string | null, name: string, now: number) {
  return { role: 'owner', email, name, since: now, addedBy: uid };
}

/**
 * Is the incoming invoice (or credit note, by updatedAt) newer than the one a space already has (or does it have
 * none: undefined)? Equal: no, so a second run writes nothing.
 */
export function invoiceIsNewer(stored: unknown, updatedAt: unknown): boolean {
  if (stored === undefined) return true;
  return typeof stored === 'number' && typeof updatedAt === 'number' ? stored < updatedAt : false;
}

/**
 * Is the incoming payment newer than the one a space already has (`stored`: its paymentChangedAt, null for one with
 * none, undefined for no copy)? A copy reversed (or recorded again) since the other wins over it, so a copy never
 * brings back a payment the platform reversed. Equal: no.
 */
export function paymentIsNewer(stored: unknown, incoming: Record<string, unknown>): boolean {
  return invoiceIsNewer(stored, paymentChangedAt(incoming));
}

export function planMigration(s: MigrationSnapshot): MigrationPlan {
  const { uid } = s;
  const ids = new Set(s.profile.businesses.map((b) => b.id));
  const writes: Write[] = [];
  const files: MigrationPlan['files'] = [];
  const counts: MigrationPlan['counts'] = {};
  const skipped: MigrationPlan['skipped'] = [];
  const add = (w: Write) => {
    writes.push(w);
    if (w.businessId && !w.merge) {
      const c = (counts[w.businessId] ??= {});
      c[w.kind] = (c[w.kind] ?? 0) + 1;
    }
  };

  // Where each account ends up: its business's space, or the user's own.
  const accountOwner = new Map<string, string | null>();
  for (const a of s.accounts) {
    const b = a.data.businessId;
    accountOwner.set(a.id, typeof b === 'string' && ids.has(b) ? b : null);
  }
  const spaceOfRow = (row: Doc) => accountOwner.get(String(row.data.accountId)) ?? null;
  const rowById = new Map(s.transactions.map((t) => [t.id, t]));

  // Linked pairs whose sides end up in different spaces: each side says whose the other is.
  const transferOwner = new Map<string, string | null>();
  for (const t of s.transactions) {
    const otherId = t.data.transferId;
    const other = typeof otherId === 'string' ? rowById.get(otherId) : undefined;
    if (!other || spaceOfRow(t) === spaceOfRow(other)) continue;
    transferOwner.set(t.id, ownerOf(other.data, spaceOfRow(other), ids));
  }

  const categoryIds = new Set(s.categories.filter((c) => BUSINESS_GROUPS.includes(String(c.data.group))).map((c) => c.id));
  const ownerNames = ownerNamesOf(s.profile.displayName, s.profile.ownNames);
  const moneyBefore = (Array.isArray(s.profile.moneyBeforeApp) ? s.profile.moneyBeforeApp : []) as { id?: unknown; putInBeforeCents?: unknown; takenOutBeforeCents?: unknown }[];
  const businesses: MigrationPlan['businesses'] = [];

  for (const business of s.profile.businesses) {
    const b = business.id;
    const base = `businesses/${b}`;
    const settings = Object.fromEntries(
      (['revenueBasis', 'revenueBasisFrom', 'webhookSecretAt'] as const).filter((k) => business[k] !== undefined).map((k) => [k, business[k]])
    );
    const before = moneyBefore.find((m) => m.id === b);
    const money = Object.fromEntries(
      (['putInBeforeCents', 'takenOutBeforeCents'] as const).filter((k) => typeof before?.[k] === 'number').map((k) => [k, before![k]])
    );
    businesses.push({
      id: b,
      doc: {
        name: business.name,
        ...settings,
        ...money,
        ownerUid: uid,
        ownerName: s.profile.displayName,
        ownerNames,
        members: { [uid]: ownerMember(uid, s.email, s.profile.displayName, s.now) },
        memberUids: [uid],
        hst: s.profile.hst ?? null,
        registrationCovers: s.profile.businesses.length,
        dismissedPaymentChecks: (s.profile.dismissedPaymentChecks ?? []).filter((k) => typeof k === 'string' && k.startsWith(`${b}:`)),
        createdAt: s.now,
        migratedFrom: uid,
        schema: 1,
      },
    });

    for (const c of s.categories) if (categoryIds.has(c.id)) add({ path: `${base}/categories/${c.id}`, data: c.data, kind: 'categories', businessId: b });
    for (const r of s.rules) if (categoryIds.has(String(r.data.categoryId))) add({ path: `${base}/rules/${r.id}`, data: r.data, kind: 'rules', businessId: b });

    const accounts = s.accounts.filter((a) => accountOwner.get(a.id) === b);
    const accountIds = new Set(accounts.map((a) => a.id));
    for (const a of accounts) {
      const { businessId: _, ...data } = a.data;
      add({ path: `${base}/accounts/${a.id}`, data, kind: 'accounts', businessId: b });
    }
    const moved = new Set<string>();
    for (const t of s.transactions) {
      if (!accountIds.has(String(t.data.accountId))) continue;
      moved.add(t.id);
      const tag = t.data.businessId;
      if (typeof tag === 'string' && tag !== b && ids.has(tag)) skipped.push({ transactionId: t.id, accountId: String(t.data.accountId), businessId: tag });
      const data = transferOwner.has(t.id) ? { ...t.data, transferOwner: transferOwner.get(t.id) } : t.data;
      add({ path: `${base}/transactions/${t.id}`, data, kind: 'transactions', businessId: b });
    }
    for (const i of s.imports) if (accountIds.has(String(i.data.accountId))) add({ path: `${base}/imports/${i.id}`, data: i.data, kind: 'imports', businessId: b });
    for (const r of s.receipts) {
      if (!moved.has(String(r.data.transactionId))) continue;
      const path = `${base}/receipts/${r.id}`;
      add({ path, data: { ...r.data, path }, kind: 'receipts', businessId: b });
      if (typeof r.data.path === 'string') files.push({ from: r.data.path, to: path });
    }

    const existing = s.existing[b] ?? { invoices: {}, payments: {}, creditNotes: {} };
    for (const inv of s.invoices) {
      if (inv.data.businessId !== b || !invoiceIsNewer(existing.invoices[inv.id], inv.data.updatedAt)) continue;
      add({ path: `${base}/invoices/${inv.id}`, data: inv.data, kind: 'invoices', businessId: b });
    }
    for (const p of s.payments) {
      if (p.data.businessId !== b || !paymentIsNewer(existing.payments[p.id], p.data)) continue;
      add({ path: `${base}/invoicePayments/${p.id}`, data: p.data, kind: 'payments', businessId: b });
    }
    for (const cn of s.creditNotes) {
      if (cn.data.businessId !== b || !invoiceIsNewer(existing.creditNotes[cn.id], cn.data.updatedAt)) continue;
      add({ path: `${base}/creditNotes/${cn.id}`, data: cn.data, kind: 'credit notes', businessId: b });
    }
    const secret = s.secrets.find((x) => x.id === b);
    if (secret) add({ path: `${base}/secrets/webhook`, data: secret.data, kind: 'secrets', businessId: b });
  }

  // The user's own rows on the other side of a pair the move splits.
  for (const t of s.transactions) {
    if (spaceOfRow(t) !== null || !transferOwner.has(t.id)) continue;
    add({ path: `users/${uid}/transactions/${t.id}`, data: { transferOwner: transferOwner.get(t.id) }, merge: true, kind: 'transfers', businessId: null });
  }

  return { businesses, writes, files, counts, skipped };
}
