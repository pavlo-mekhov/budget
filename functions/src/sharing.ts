import { FieldValue, getFirestore, type DocumentReference, type Firestore, type QueryDocumentSnapshot, type WriteBatch } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { HttpsError, onCall, type CallableRequest } from 'firebase-functions/https';
import { logger } from 'firebase-functions/logger';

import { ID } from './invoice-webhook';
import { enforceAppCheck } from './params';
import { invoiceIsNewer, ownerMember, planMigration, type Doc, type MigrationSnapshot, type ProfileBusiness } from './migration-plan';
import { syncUserMirrors } from './mirror-sync';
import { BATCH_SIZE, commitAll, copyFile, deleteFile, moveAccountDocs, roleIn } from './spaces';

/**
 * Shared businesses: a business is a space of its own, businesses/{id}, with its owner and members on its document.
 * Who's a member, and which space an account is in, change only here (firestore.rules let the app write neither).
 * README, "Shared businesses", has the data model, the migration, the rollback and the deploy order.
 */

/** Next to the Firestore database (Toronto). */
const REGION = 'northamerica-northeast2';
/** The most businesses one person owns (MAX_BUSINESSES in src/lib/types.ts). */
const MAX_BUSINESSES = 10;
/** Transactions read per page while copying. */
const PAGE = 1000;
/** A migration that says it's running but hasn't moved in this long was cut off: another may start. */
const STALE_RUN_MS = 10 * 60 * 1000;
/** Storage copies at once. */
const FILE_COPIES = 5;

const MOVE_OPTIONS = { region: REGION, timeoutSeconds: 540, memory: '512MiB' as const, maxInstances: 3, enforceAppCheck };

const COLLECTIONS = ['accounts', 'transactions', 'imports', 'receipts', 'categories', 'rules', 'invoices', 'invoicePayments'] as const;

function signedIn(request: CallableRequest): string {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.');
  return uid;
}

const businessIdOf = (value: unknown): string => {
  if (typeof value !== 'string' || !ID.test(value)) throw new HttpsError('invalid-argument', 'No business given.');
  return value;
};

const asDoc = (d: QueryDocumentSnapshot): Doc => ({ id: d.id, data: d.data() });

/** Every document of a collection, read a page at a time by document ID. */
async function readAll(db: Firestore, path: string): Promise<QueryDocumentSnapshot[]> {
  const out: QueryDocumentSnapshot[] = [];
  let last: QueryDocumentSnapshot | undefined;
  for (;;) {
    let q = db.collection(path).orderBy('__name__').limit(PAGE);
    if (last) q = q.startAfter(last);
    const page = await q.get();
    out.push(...page.docs);
    if (page.size < PAGE) return out;
    last = page.docs[page.docs.length - 1];
  }
}

/** The businesses a user owns, any status. */
async function ownedBusinesses(db: Firestore, uid: string) {
  return (await db.collection('businesses').where('ownerUid', '==', uid).get()).docs;
}

/** Each of the owner's active businesses says how many their GST/HST registration covers (for a member's partial-return note). */
async function refreshRegistrationCovers(db: Firestore, uid: string) {
  const owned = (await ownedBusinesses(db, uid)).filter((d) => d.get('status') === 'active');
  await commitAll(
    db,
    owned.map((d) => (b: WriteBatch) => b.update(d.ref, { registrationCovers: owned.length }))
  );
}

/** Copies files a few at a time. */
async function copyFiles(files: { from: string; to: string }[]) {
  const bucket = getStorage().bucket();
  let copied = 0;
  for (let i = 0; i < files.length; i += FILE_COPIES) {
    const results = await Promise.all(files.slice(i, i + FILE_COPIES).map((f) => copyFile(bucket, f.from, f.to)));
    copied += results.filter(Boolean).length;
  }
  return copied;
}

/**
 * Copies business `b`'s invoices and payments from one place to another: its space (businesses/{b}), or its
 * owner's own (users/{uid}, where they're told apart by `businessId`). An invoice is copied where it's missing or
 * older, a payment where it's missing, so copying again changes nothing. The webhook stores into whichever place
 * its read of the business's status says, and a switchover changes that status only at its end: so each copies
 * again once it has, and before an old copy is deleted, or an invoice or payment stored meanwhile would be lost
 * (the platform sends each once).
 */
async function copyInvoices(db: Firestore, from: string, to: string, b: string) {
  const of = (base: string, c: 'invoices' | 'invoicePayments') =>
    base === `businesses/${b}` ? db.collection(`${base}/${c}`) : db.collection(`${base}/${c}`).where('businessId', '==', b);
  const [inv, pay, have, paid] = await Promise.all([of(from, 'invoices').get(), of(from, 'invoicePayments').get(), of(to, 'invoices').get(), of(to, 'invoicePayments').get()]);
  const stored = new Map(have.docs.map((d) => [d.id, d.get('updatedAt')]));
  const paidIds = new Set(paid.docs.map((d) => d.id));
  await commitAll(db, [
    ...inv.docs.filter((d) => invoiceIsNewer(stored.get(d.id), d.get('updatedAt'))).map((d) => (batch: WriteBatch) => batch.set(db.doc(`${to}/invoices/${d.id}`), d.data())),
    ...pay.docs.filter((d) => !paidIds.has(d.id)).map((d) => (batch: WriteBatch) => batch.set(db.doc(`${to}/invoicePayments/${d.id}`), d.data())),
  ]);
}

/** Deletes a business's space: its documents (recursively) and its receipt files. */
async function deleteSpace(db: Firestore, businessId: string) {
  await db.recursiveDelete(db.doc(`businesses/${businessId}`));
  await getStorage().bucket().deleteFiles({ prefix: `businesses/${businessId}/` });
}

/**
 * Empties a business's space (its collections, recursively, and its receipt files) but keeps its document. The
 * webhook finds the owner of a business that isn't active by the document's ownerUid (webhookTarget): with the
 * document gone, a URL with only ?b= would be refused, and the platform doesn't send an event again after a 401.
 */
async function emptySpace(db: Firestore, businessId: string) {
  for (const collection of await db.doc(`businesses/${businessId}`).listCollections()) await db.recursiveDelete(collection);
  await getStorage().bucket().deleteFiles({ prefix: `businesses/${businessId}/` });
}

/**
 * A new business owned by the caller, with them as its only member and their GST/HST registration copied on. A
 * user whose businesses are still in the profile moves them first (migrateToSharedBusinesses); for anyone else this
 * makes their profile layout 2. The app writes its categories next (only the owner may: firestore.rules).
 */
export const createBusiness = onCall({ region: REGION, maxInstances: 3, enforceAppCheck }, async (request) => {
  const uid = signedIn(request);
  const name: unknown = request.data?.name;
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) throw new HttpsError('invalid-argument', 'Give the business a name of up to 100 characters.');
  const db = getFirestore();
  const profileRef = db.doc(`users/${uid}`);
  const profile = await profileRef.get();
  const legacy = profile.get('layout') !== 2 && Array.isArray(profile.get('businesses')) && profile.get('businesses').length > 0;
  if (legacy) throw new HttpsError('failed-precondition', 'Move your businesses to shared businesses first (Settings → Businesses).');
  const owned = (await ownedBusinesses(db, uid)).filter((d) => d.get('status') === 'active');
  if (owned.length >= MAX_BUSINESSES) throw new HttpsError('resource-exhausted', `That’s ${MAX_BUSINESSES} businesses, the most for one person.`);

  const ref = db.collection('businesses').doc();
  const displayName = String(profile.get('displayName') ?? '');
  const ownNames: unknown = profile.get('ownNames');
  const now = Date.now();
  const batch = db.batch();
  batch.set(ref, {
    name: name.trim(),
    ownerUid: uid,
    ownerName: displayName,
    ownerNames: [displayName, ...(Array.isArray(ownNames) ? ownNames : [])].filter((n) => typeof n === 'string' && n.trim()),
    members: { [uid]: ownerMember(uid, request.auth?.token.email ?? null, displayName, now) },
    memberUids: [uid],
    hst: profile.get('hst') ?? null,
    registrationCovers: owned.length + 1,
    status: 'active',
    createdAt: now,
    schema: 1,
  });
  batch.set(profileRef, { layout: 2 }, { merge: true });
  await batch.commit();
  await refreshRegistrationCovers(db, uid);
  return { id: ref.id };
});

/**
 * Deletes a business: its accounts go back to the owner's own space with their transactions, imports and receipts
 * (moveAccountDocs), then everything else in it (invoices, categories, the secret) is deleted, with what a migration
 * left of it under the owner. Owner only.
 */
export const deleteBusiness = onCall(MOVE_OPTIONS, async (request) => {
  const uid = signedIn(request);
  const businessId = businessIdOf(request.data?.businessId);
  const db = getFirestore();
  const business = await db.doc(`businesses/${businessId}`).get();
  if (roleIn(business, uid) !== 'owner') throw new HttpsError('permission-denied', 'Only the business’s owner can delete it.');
  const spaces = [null, ...(await ownedBusinesses(db, uid)).map((d) => d.id)];
  const accounts = await db.collection(`businesses/${businessId}/accounts`).get();
  for (const a of accounts.docs) await moveAccountDocs(db, getStorage().bucket(), uid, a.id, businessId, null, spaces);
  // What the migration left of it under the owner, which cleanupLegacyBusinessData won't find once it's gone. The
  // accounts moved back above say they're personal now; one still saying it's this business's was deleted from the
  // space since, and would otherwise come back as the owner's, with its rows.
  if (business.get('migratedFrom') === uid) {
    const base = `users/${uid}`;
    const ops: ((batch: WriteBatch) => void)[] = [];
    const filePaths: string[] = [];
    await legacyCopies(db, base, businessId, (_kind, ref) => ops.push((batch) => batch.delete(ref)), filePaths);
    await commitAll(db, ops);
    for (const path of filePaths) if (path.startsWith(`${base}/receipts/`)) await deleteFile(getStorage().bucket(), path);
  }
  await deleteSpace(db, businessId);
  await refreshRegistrationCovers(db, uid);
  return { accounts: accounts.size };
});

/**
 * Moves an account between the caller's own space and a business's, or between two businesses (null: their own).
 * Into a business needs its owner or a bookkeeper; out of one, its owner.
 */
export const moveAccount = onCall(MOVE_OPTIONS, async (request) => {
  const uid = signedIn(request);
  const accountId: unknown = request.data?.accountId;
  if (typeof accountId !== 'string' || !ID.test(accountId)) throw new HttpsError('invalid-argument', 'No account given.');
  const from = request.data?.from == null ? null : businessIdOf(request.data.from);
  const to = request.data?.to == null ? null : businessIdOf(request.data.to);
  if (from === to) return { moved: 0 };
  const db = getFirestore();
  const [fromDoc, toDoc] = await Promise.all([from ? db.doc(`businesses/${from}`).get() : null, to ? db.doc(`businesses/${to}`).get() : null]);
  if (from && roleIn(fromDoc, uid) !== 'owner') throw new HttpsError('permission-denied', 'Only the business’s owner can move its accounts out.');
  if (to && !['owner', 'editor'].includes(roleIn(toDoc, uid) ?? '')) throw new HttpsError('permission-denied', 'You can’t add accounts to that business.');
  if (to && toDoc?.get('status') !== 'active') throw new HttpsError('failed-precondition', 'That business isn’t ready yet.');
  const memberOf = (await db.collection('businesses').where('memberUids', 'array-contains', uid).get()).docs.filter((d) => ['owner', 'editor'].includes(roleIn(d, uid) ?? ''));
  try {
    const result = await moveAccountDocs(db, getStorage().bucket(), uid, accountId, from, to, [null, ...memberOf.map((d) => d.id)]);
    return { moved: result.transactions };
  } catch (e) {
    if (e instanceof Error && e.message.includes('isn’t there')) throw new HttpsError('not-found', e.message);
    throw e;
  }
});

/**
 * The user's rows on their own accounts filed to a business (or in part) get their mirrors in its space, now that
 * it's active: the trigger only sees a row when it changes. Counted as `mirrors`. A failure here doesn't fail the
 * migration, whose copies are done and checked: syncMirrors puts the mirrors right later.
 */
async function mirrorAfterMigration(db: Firestore, uid: string, counts: Record<string, number>) {
  try {
    counts.mirrors = (await syncUserMirrors(db, getStorage().bucket(), uid)).written;
  } catch (e) {
    logger.error('Mirroring after the migration failed', { uid, message: e instanceof Error ? e.message : String(e) });
  }
}

type MigrationState = { state: 'running' | 'done' | 'failed' | 'rolledBack'; step: string; counts: Record<string, number>; skipped?: unknown[]; error?: string; updatedAt: number };

/**
 * Moves the caller's businesses out of their profile into spaces of their own (README, "Shared businesses"). Copies,
 * never moves: the old copies stay until cleanupLegacyBusinessData, and every write is a set by ID, so a run cut off
 * is finished by running it again. Progress goes to users/{uid}/meta/migration (the app shows it, and pauses).
 * The profile switches to layout 2 only once every business's copy is checked; until then the app reads the old ones.
 */
export const migrateToSharedBusinesses = onCall({ region: REGION, timeoutSeconds: 540, memory: '1GiB', maxInstances: 3, enforceAppCheck }, async (request) => {
  const uid = signedIn(request);
  const db = getFirestore();
  const profileRef = db.doc(`users/${uid}`);
  const metaRef = db.doc(`users/${uid}/meta/migration`);
  const counts: Record<string, number> = {};
  const progress = (state: MigrationState['state'], step: string, extra: Partial<MigrationState> = {}) =>
    metaRef.set({ state, step, counts, updatedAt: Date.now(), ...extra } satisfies MigrationState);

  // One run at a time: a second tab's click while one runs is refused. On layout 2 the switch is done, and a run
  // that failed or was cut off after it (in step 7) is finished by catching up on invoices again.
  const started = await db.runTransaction(async (tx) => {
    const [profile, meta] = await tx.getAll(profileRef, metaRef);
    const state: unknown = meta.get('state');
    if (state === 'running' && Date.now() - Number(meta.get('updatedAt') ?? 0) < STALE_RUN_MS) return 'running';
    const switched = profile.get('layout') === 2;
    if (switched && state !== 'failed' && state !== 'running') return 'done';
    tx.set(metaRef, { state: 'running', step: 'Starting', counts: switched ? (meta.get('counts') ?? {}) : {}, updatedAt: Date.now() });
    return switched ? 'catchUp' : 'started';
  });
  if (started === 'done') return (await metaRef.get()).data() ?? { state: 'done', step: 'Already done', counts: {}, updatedAt: Date.now() };
  if (started === 'running') throw new HttpsError('failed-precondition', 'The move is already running. Wait for it to finish.');
  const failed = async (e: unknown) => {
    const message = e instanceof Error ? e.message : String(e);
    logger.error('migrateToSharedBusinesses failed', { uid, message });
    await progress('failed', 'Stopped', { error: 'The move didn’t finish. Nothing was lost: try again.' }).catch(() => undefined);
    return new HttpsError('internal', 'The move didn’t finish. Nothing was lost: try again.');
  };

  if (started === 'catchUp') {
    try {
      Object.assign(counts, (await metaRef.get()).get('counts'));
      await progress('running', 'Catching up on invoices');
      const migrated = (await ownedBusinesses(db, uid)).filter((d) => d.get('status') === 'active' && d.get('migratedFrom') === uid);
      for (const d of migrated) await copyInvoices(db, `users/${uid}`, `businesses/${d.id}`, d.id);
      await refreshRegistrationCovers(db, uid);
      await mirrorAfterMigration(db, uid, counts);
      const done: MigrationState = { state: 'done', step: 'Done', counts, updatedAt: Date.now() };
      await metaRef.set(done);
      return done;
    } catch (e) {
      throw await failed(e);
    }
  }

  try {
    const profile = (await profileRef.get()).data() ?? {};
    const businesses: ProfileBusiness[] = (Array.isArray(profile.businesses) ? profile.businesses : []).filter(
      (b: unknown): b is ProfileBusiness => !!b && typeof (b as ProfileBusiness).id === 'string' && ID.test((b as ProfileBusiness).id)
    );

    // 1. A document per business, 'migrating'. One rolled back before, or left 'migrating' by a run that failed,
    // starts again from nothing: the copy only sets, so a row, import or account deleted or moved since would
    // otherwise stay in the space and come back once it's active. A rolled-back one's invoices and payments are
    // copied back first: the webhook may have stored some there while the rollback ran. Its document stays, not
    // active, until step 3 writes it again (emptySpace), so the webhook still stores into the owner's profile.
    await progress('running', 'Setting up your businesses');
    for (const b of businesses) {
      const existing = await db.doc(`businesses/${b.id}`).get();
      if (existing.exists && existing.get('ownerUid') !== uid) throw new Error(`Business ${b.id} belongs to someone else.`);
      if (existing.get('status') === 'rolledBack') await copyInvoices(db, `businesses/${b.id}`, `users/${uid}`, b.id);
      if (existing.get('status') === 'rolledBack' || existing.get('status') === 'migrating') await emptySpace(db, b.id);
    }

    // 2. Everything the user has.
    await progress('running', 'Reading your data');
    const base = `users/${uid}`;
    const [accounts, transactions, imports, receipts, categories, rules, invoices, payments, secrets] = await Promise.all(
      ['accounts', 'transactions', 'imports', 'receipts', 'categories', 'rules', 'invoices', 'invoicePayments', 'webhookSecrets'].map((c) => readAll(db, `${base}/${c}`))
    );
    const existing: MigrationSnapshot['existing'] = {};
    for (const b of businesses) {
      const [inv, pay] = await Promise.all([db.collection(`businesses/${b.id}/invoices`).get(), db.collection(`businesses/${b.id}/invoicePayments`).get()]);
      existing[b.id] = { invoices: Object.fromEntries(inv.docs.map((d) => [d.id, d.get('updatedAt')])), payments: pay.docs.map((d) => d.id) };
    }
    const plan = planMigration({
      uid,
      email: request.auth?.token.email ?? null,
      profile: {
        displayName: String(profile.displayName ?? ''),
        ownNames: Array.isArray(profile.ownNames) ? profile.ownNames : [],
        businesses,
        hst: profile.hst,
        dismissedPaymentChecks: Array.isArray(profile.dismissedPaymentChecks) ? profile.dismissedPaymentChecks : [],
      },
      accounts: accounts.map(asDoc),
      transactions: transactions.map(asDoc),
      imports: imports.map(asDoc),
      receipts: receipts.map(asDoc),
      categories: categories.map(asDoc),
      rules: rules.map(asDoc),
      invoices: invoices.map(asDoc),
      payments: payments.map(asDoc),
      secrets: secrets.map(asDoc),
      existing,
      now: Date.now(),
    });

    // 3–5. The documents, then the copies, then the receipt files.
    await commitAll(
      db,
      plan.businesses.map(({ id, doc }) => (b: WriteBatch) => b.set(db.doc(`businesses/${id}`), { ...doc, status: 'migrating' }))
    );
    const names = new Map(businesses.map((b) => [b.id, b.name]));
    for (let i = 0; i < plan.writes.length; i += BATCH_SIZE) {
      const chunk = plan.writes.slice(i, i + BATCH_SIZE);
      const batch = db.batch();
      for (const w of chunk) {
        if (w.merge) batch.set(db.doc(w.path), w.data, { merge: true });
        else batch.set(db.doc(w.path), w.data);
        counts[w.kind] = (counts[w.kind] ?? 0) + 1;
      }
      await batch.commit();
      const last = chunk[chunk.length - 1];
      await progress('running', last.businessId ? `Copying ${names.get(last.businessId) ?? 'a business'}’s ${last.kind}` : 'Linking transfers');
    }
    await progress('running', 'Copying receipt files');
    counts.files = await copyFiles(plan.files);

    // 6. Check every business has what was copied, then switch over.
    await progress('running', 'Checking the copies');
    for (const b of businesses) {
      for (const kind of ['accounts', 'transactions', 'imports', 'receipts'] as const) {
        const want = plan.counts[b.id]?.[kind] ?? 0;
        const have = (await db.collection(`businesses/${b.id}/${kind}`).count().get()).data().count;
        if (have < want) throw new Error(`${names.get(b.id)} has ${have} ${kind} of ${want} after copying.`);
      }
    }
    await commitAll(db, [
      ...plan.businesses.map(({ id }) => (b: WriteBatch) => b.update(db.doc(`businesses/${id}`), { status: 'active' })),
      (b: WriteBatch) => b.set(profileRef, { layout: 2 }, { merge: true }),
    ]);

    // 7. Invoices the webhook stored under the user while this ran (it switches to the space once it's active).
    await progress('running', 'Catching up on invoices');
    for (const b of businesses) await copyInvoices(db, base, `businesses/${b.id}`, b.id);
    await refreshRegistrationCovers(db, uid);
    await progress('running', 'Sharing your personal-card business expenses');
    await mirrorAfterMigration(db, uid, counts);
    const done: MigrationState = { state: 'done', step: 'Done', counts, skipped: plan.skipped, updatedAt: Date.now() };
    await metaRef.set(done);
    return done;
  } catch (e) {
    throw await failed(e);
  }
});

/**
 * Puts the caller's businesses back in their profile, as before the migration (README, "Shared businesses",
 * Rollback): every business space they own is copied back to users/{uid}, overwriting the old copies (so changes
 * made since are kept, and rows or a secret deleted since stay deleted), `profile.businesses` is rebuilt from the business
 * documents, and the profile goes back to layout 1. The spaces stay, 'rolledBack', until a migration starts again.
 *
 * Only on layout 2, and only the 'active' spaces: a 'migrating' one (a migration that failed) holds a partial copy,
 * and the user's own space is still the only full one. A second call (a retry once the first has finished) finds
 * layout 1 and answers what the first did, changing nothing.
 */
export const rollbackSharedBusinesses = onCall({ region: REGION, timeoutSeconds: 540, memory: '1GiB', maxInstances: 3, enforceAppCheck }, async (request) => {
  const uid = signedIn(request);
  const db = getFirestore();
  const bucket = getStorage().bucket();
  const base = `users/${uid}`;
  const profileRef = db.doc(`users/${uid}`);
  const metaRef = db.doc(`${base}/meta/migration`);
  if ((await profileRef.get()).get('layout') !== 2) {
    const meta = await metaRef.get();
    if (meta.get('state') === 'rolledBack') return { businesses: Number(meta.get('businesses') ?? 0), counts: meta.get('counts') ?? {} };
    throw new HttpsError('failed-precondition', 'Your businesses aren’t in shared businesses: there’s nothing to roll back.');
  }
  const owned = (await ownedBusinesses(db, uid)).filter((d) => d.get('status') === 'active');
  if (!owned.length) throw new HttpsError('failed-precondition', 'You own no business in a space of its own: there’s nothing to roll back.');
  const counts: Record<string, number> = {};
  const count = (kind: string, n = 1) => (counts[kind] = (counts[kind] ?? 0) + n);
  // Deletes are committed before every set (`ops`): an account or row moved since between two of the user's
  // businesses is the old copy of one ('gone', or not in its space) and a set of the other's, and the set must win.
  const deletes: ((batch: WriteBatch) => void)[] = [];
  const ops: ((batch: WriteBatch) => void)[] = [];
  const files: { from: string; to: string }[] = [];

  for (const business of owned) {
    const b = business.id;
    const space = `businesses/${b}`;
    const [accounts, transactions, imports, receipts, categories, rules, invoices, payments] = await Promise.all(COLLECTIONS.map((c) => readAll(db, `${space}/${c}`)));
    const [secret, mine, myInvoices, myPayments] = await Promise.all([
      db.doc(`${space}/secrets/webhook`).get(),
      db.collection(`${base}/accounts`).where('businessId', '==', b).get(),
      db.collection(`${base}/invoices`).where('businessId', '==', b).get(),
      db.collection(`${base}/invoicePayments`).where('businessId', '==', b).get(),
    ]);
    const accountIds = new Set(accounts.map((a) => a.id));
    for (const a of accounts) {
      ops.push((batch) => batch.set(db.doc(`${base}/accounts/${a.id}`), { ...a.data(), businessId: b }));
      count('accounts');
    }
    // Accounts the old copy still has but the business deleted since: gone, with their rows and imports.
    const gone = mine.docs.filter((a) => !accountIds.has(a.id)).map((a) => a.id);
    const kept = new Set(transactions.map((t) => t.id));
    const keptImports = new Set(imports.map((i) => i.id));
    for (const accountId of [...accountIds, ...gone]) {
      const [rows, batches] = await Promise.all([
        db.collection(`${base}/transactions`).where('accountId', '==', accountId).get(),
        db.collection(`${base}/imports`).where('accountId', '==', accountId).get(),
      ]);
      for (const d of rows.docs) if (!kept.has(d.id)) deletes.push((batch) => batch.delete(d.ref));
      for (const d of batches.docs) if (!keptImports.has(d.id)) deletes.push((batch) => batch.delete(d.ref));
    }
    for (const id of gone) deletes.push((batch) => batch.delete(db.doc(`${base}/accounts/${id}`)));
    for (const t of transactions) {
      // A mirror is a copy of someone's own row (theirs stays where it is): nothing to bring back.
      if (t.get('source') === 'mirror') continue;
      // Read only from a business's space (in legacy mode the other side is looked up), so it isn't copied back.
      const { transferOwner: _, ...data } = t.data();
      ops.push((batch) => batch.set(db.doc(`${base}/transactions/${t.id}`), data));
      count('transactions');
    }
    for (const i of imports) {
      ops.push((batch) => batch.set(db.doc(`${base}/imports/${i.id}`), i.data()));
      count('imports');
    }
    for (const r of receipts) {
      // A receipt shared with the business for a mirror is its payer's, who still has it.
      if (r.get('sharedFrom') !== undefined) continue;
      const path = `${base}/receipts/${r.id}`;
      ops.push((batch) => batch.set(db.doc(path), { ...r.data(), path }));
      if (typeof r.get('path') === 'string') files.push({ from: r.get('path'), to: path });
      count('receipts');
    }
    for (const c of categories) ops.push((batch) => batch.set(db.doc(`${base}/categories/${c.id}`), c.data()));
    for (const r of rules) ops.push((batch) => batch.set(db.doc(`${base}/rules/${r.id}`), r.data()));
    const storedInvoices = new Map(myInvoices.docs.map((d) => [d.id, d.get('updatedAt')]));
    for (const inv of invoices) if (invoiceIsNewer(storedInvoices.get(inv.id), inv.get('updatedAt'))) ops.push((batch) => batch.set(db.doc(`${base}/invoices/${inv.id}`), inv.data()));
    const paid = new Set(myPayments.docs.map((d) => d.id));
    for (const p of payments) if (!paid.has(p.id)) ops.push((batch) => batch.set(db.doc(`${base}/invoicePayments/${p.id}`), p.data()));
    // The space's secret replaces the old copy; with none (deleted since, a leaked one say), the old copy goes too,
    // or the legacy webhook would take the secret that was revoked.
    const secretRef = db.doc(`${base}/webhookSecrets/${b}`);
    if (secret.exists) ops.push((batch) => batch.set(secretRef, secret.data()!));
    else deletes.push((batch) => batch.delete(secretRef));
  }

  // transferOwner is written only on layout 2: legacy mode looks the other side up, and an account's owner changed
  // there in place would leave it stale. So it goes from the user's own rows too.
  await commitAll(db, [...deletes, ...ops]);
  const withOwner = (await readAll(db, `${base}/transactions`)).filter((d) => d.get('transferOwner') !== undefined);
  await commitAll(
    db,
    withOwner.map((d) => (batch: WriteBatch) => batch.update(d.ref, { transferOwner: FieldValue.delete() }))
  );
  for (const f of files) if (f.from !== f.to) await copyFile(bucket, f.from, f.to);

  const settings = (d: QueryDocumentSnapshot) => {
    const data = d.data();
    return Object.fromEntries(Object.entries({ id: d.id, name: data.name, revenueBasis: data.revenueBasis, revenueBasisFrom: data.revenueBasisFrom, webhookSecretAt: data.webhookSecretAt }).filter(([, v]) => v !== undefined));
  };
  const profile = (await profileRef.get()).data() ?? {};
  const dismissed = [...new Set([...(Array.isArray(profile.dismissedPaymentChecks) ? profile.dismissedPaymentChecks : []), ...owned.flatMap((d) => (Array.isArray(d.get('dismissedPaymentChecks')) ? d.get('dismissedPaymentChecks') : []))])].slice(-500);
  await commitAll(db, [
    (batch) => batch.set(profileRef, { businesses: owned.slice(0, MAX_BUSINESSES).map(settings), dismissedPaymentChecks: dismissed, layout: 1 }, { merge: true }),
    ...owned.map((d) => (batch: WriteBatch) => batch.update(d.ref, { status: 'rolledBack' })),
    (batch) => batch.set(metaRef, { state: 'rolledBack', step: 'Rolled back', counts, businesses: owned.length, updatedAt: Date.now() }),
  ]);
  // The webhook stored into the spaces until just now. What it stored since they were read above is copied too
  // (and, if this is cut off, by the next migration before it empties them).
  for (const d of owned) await copyInvoices(db, `businesses/${d.id}`, base, d.id);
  return { businesses: owned.length, counts };
});

/**
 * What the migration left of business `b` under the user (`base`), each passed to `del` to be deleted: the accounts
 * there that still say they're its, with their transactions, imports and receipts (their files go in `filePaths`),
 * and its invoices, payments and secret.
 */
async function legacyCopies(db: Firestore, base: string, b: string, del: (kind: string, ref: DocumentReference) => void, filePaths: string[]) {
  const accounts = await db.collection(`${base}/accounts`).where('businessId', '==', b).get();
  for (const a of accounts.docs) {
    const [rows, imports] = await Promise.all([
      db.collection(`${base}/transactions`).where('accountId', '==', a.id).get(),
      db.collection(`${base}/imports`).where('accountId', '==', a.id).get(),
    ]);
    const ids = rows.docs.map((d) => d.id);
    for (let i = 0; i < ids.length; i += 30) {
      const receipts = await db.collection(`${base}/receipts`).where('transactionId', 'in', ids.slice(i, i + 30)).get();
      for (const r of receipts.docs) {
        del('receipts', r.ref);
        if (typeof r.get('path') === 'string') filePaths.push(r.get('path'));
      }
    }
    rows.docs.forEach((d) => del('transactions', d.ref));
    imports.docs.forEach((d) => del('imports', d.ref));
    del('accounts', a.ref);
  }
  const [invoices, payments] = await Promise.all([
    db.collection(`${base}/invoices`).where('businessId', '==', b).get(),
    db.collection(`${base}/invoicePayments`).where('businessId', '==', b).get(),
  ]);
  invoices.docs.forEach((d) => del('invoices', d.ref));
  payments.docs.forEach((d) => del('payments', d.ref));
  del('secrets', db.doc(`${base}/webhookSecrets/${b}`));
}

/**
 * After the owner has compared the numbers: deletes the old copies the migration left under users/{uid} (the moved
 * accounts with their transactions, imports and receipts, the invoices, payments and secrets, the business
 * categories and their rules) and the profile's `businesses`. Rows on personal accounts filed to a business stay.
 * Any of those invoices or payments the space lacks is copied there first.
 */
export const cleanupLegacyBusinessData = onCall({ region: REGION, timeoutSeconds: 540, memory: '512MiB', maxInstances: 3, enforceAppCheck }, async (request) => {
  const uid = signedIn(request);
  const db = getFirestore();
  const bucket = getStorage().bucket();
  const base = `users/${uid}`;
  const profileRef = db.doc(base);
  const profile = await profileRef.get();
  if (profile.get('layout') !== 2) throw new HttpsError('failed-precondition', 'Move to shared businesses first.');
  const migrated = (await ownedBusinesses(db, uid)).filter((d) => d.get('status') === 'active' && d.get('migratedFrom') === uid).map((d) => d.id);
  const counts: Record<string, number> = {};
  const ops: ((batch: WriteBatch) => void)[] = [];
  const del = (kind: string, ref: DocumentReference) => {
    ops.push((batch) => batch.delete(ref));
    counts[kind] = (counts[kind] ?? 0) + 1;
  };
  const filePaths: string[] = [];
  // Invoices and payments the webhook stored under the user that the migration didn't catch up on go to the space
  // before the user's copies are deleted.
  for (const b of migrated) await copyInvoices(db, base, `businesses/${b}`, b);
  for (const b of migrated) await legacyCopies(db, base, b, del, filePaths);
  if (migrated.length) {
    const businessCategories = await db.collection(`${base}/categories`).where('group', '==', 'business').get();
    const ids = businessCategories.docs.map((d) => d.id);
    for (let i = 0; i < ids.length; i += 30) {
      const rules = await db.collection(`${base}/rules`).where('categoryId', 'in', ids.slice(i, i + 30)).get();
      rules.docs.forEach((d) => del('rules', d.ref));
    }
    businessCategories.docs.forEach((d) => del('categories', d.ref));
  }
  ops.push((batch) => batch.update(profileRef, { businesses: FieldValue.delete(), dismissedPaymentChecks: FieldValue.delete() }));
  await commitAll(db, ops);
  for (const path of filePaths) if (path.startsWith(`${base}/receipts/`)) await deleteFile(bucket, path);
  return { businesses: migrated.length, counts };
});

