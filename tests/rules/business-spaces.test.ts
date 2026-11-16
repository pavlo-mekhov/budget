/**
 * Shared businesses' security rules (firestore.rules, storage.rules), on the emulators: `npm run test:rules`.
 * A business's space is open to its members as far as their role allows, and its members, owner and status change
 * only through the Cloud Functions.
 */
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, deleteDoc, doc, getDoc, getDocs, query, setDoc, updateDoc, where, type Firestore } from 'firebase/firestore';
import { getBytes, ref, uploadBytes } from 'firebase/storage';
import { readFileSync } from 'fs';

let env: RulesTestEnvironment;

const OWNER = 'owner-uid';
const EDITOR = 'editor-uid';
const VIEWER = 'viewer-uid';
const STRANGER = 'stranger-uid';
const B = 'acme';

const member = (role: string) => ({ role, email: null, name: role, since: 1, addedBy: OWNER });
const business = {
  name: 'Acme',
  ownerUid: OWNER,
  ownerName: 'Pat',
  ownerNames: ['Pat'],
  members: { [OWNER]: member('owner'), [EDITOR]: member('editor'), [VIEWER]: member('viewer') },
  memberUids: [OWNER, EDITOR, VIEWER],
  hst: null,
  registrationCovers: 1,
  status: 'active',
  createdAt: 1,
  schema: 1,
};
const tx = (patch: Record<string, unknown> = {}) => ({ accountId: 'acme-chq', date: '2026-10-01', amountCents: -100, description: 'x', categoryId: null, notes: '', source: 'csv', createdAt: 1, ...patch });

const db = (uid: string | null): Firestore => (uid ? env.authenticatedContext(uid).firestore() : env.unauthenticatedContext().firestore()) as unknown as Firestore;
const space = (uid: string | null, path: string) => doc(db(uid), `businesses/${B}/${path}`);

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-budget',
    firestore: { rules: readFileSync('firestore.rules', 'utf8') },
    storage: { rules: readFileSync('storage.rules', 'utf8') },
  });
});

afterAll(async () => {
  await env?.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const admin = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(admin, `businesses/${B}`), business);
    await setDoc(doc(admin, `businesses/${B}/transactions/t1`), tx());
    await setDoc(doc(admin, `businesses/${B}/transactions/m-${OWNER}-p1`), tx({ source: 'mirror', accountId: `paid-by:${B}:${OWNER}` }));
    await setDoc(doc(admin, `businesses/${B}/accounts/acme-chq`), { name: 'Chequing', type: 'chequing', currency: 'CAD', balanceCents: 0, createdAt: 1 });
    await setDoc(doc(admin, `businesses/${B}/categories/biz-sales`), { name: 'Sales', group: 'business', order: 1 });
    await setDoc(doc(admin, `businesses/${B}/invoices/${B}:inv1`), { id: 'inv1', businessId: B });
    await setDoc(doc(admin, `businesses/${B}/creditNotes/${B}:cn1`), { id: 'cn1', businessId: B });
    await setDoc(doc(admin, `users/${OWNER}`), { displayName: 'Pat', layout: 2 });
    await setDoc(doc(admin, `users/${OWNER}/transactions/p1`), tx({ accountId: 'chq' }));
    await setDoc(doc(admin, `users/${OWNER}/meta/migration`), { state: 'done', step: 'Done', counts: {}, updatedAt: 1 });
    await setDoc(doc(admin, `receiptReaders/${EDITOR}`), {});
    await setDoc(doc(admin, `receiptReaders/${VIEWER}`), {});
  });
});

describe('the business document', () => {
  it('is read by its members only', async () => {
    for (const uid of [OWNER, EDITOR, VIEWER]) await assertSucceeds(getDoc(doc(db(uid), `businesses/${B}`)));
    await assertFails(getDoc(doc(db(STRANGER), `businesses/${B}`)));
    await assertFails(getDoc(doc(db(null), `businesses/${B}`)));
  });

  it('is listed only by a query for the user’s own', async () => {
    await assertSucceeds(getDocs(query(collection(db(VIEWER), 'businesses'), where('memberUids', 'array-contains', VIEWER))));
    await assertFails(getDocs(collection(db(VIEWER), 'businesses')));
    await assertFails(getDocs(query(collection(db(STRANGER), 'businesses'), where('memberUids', 'array-contains', VIEWER))));
  });

  it('takes the owner’s settings, checked, but never their members, owner or status', async () => {
    const owner = doc(db(OWNER), `businesses/${B}`);
    await assertSucceeds(updateDoc(owner, { name: 'Acme Ltd.', revenueBasis: 'invoices', revenueBasisFrom: '2026-01-01', webhookSecretAt: 5 }));
    await assertSucceeds(updateDoc(owner, { hst: { registered: true, method: 'quick', quickRate: 'services', period: 'annual', registeredFrom: null } }));
    await assertSucceeds(updateDoc(owner, { dismissedPaymentChecks: [`${B}:p1`] }));
    // Their names, copied from their profile when they change them (FinanceProvider), for the members' imports.
    await assertSucceeds(updateDoc(owner, { ownerName: 'Pat Lee', ownerNames: ['Pat Lee', 'Patricia Lee'] }));
    await assertFails(updateDoc(owner, { ownerNames: Array.from({ length: 12 }, (_, i) => `Pat ${i}`) }));
    // The money put in and taken out before the app: whole cents, 0 to $100,000,000.00, or cleared.
    await assertSucceeds(updateDoc(owner, { putInBeforeCents: 1250000, takenOutBeforeCents: 0 }));
    await assertSucceeds(updateDoc(owner, { putInBeforeCents: 10_000_000_000, takenOutBeforeCents: null }));
    await assertFails(updateDoc(owner, { putInBeforeCents: 10_000_000_001 }));
    await assertFails(updateDoc(owner, { putInBeforeCents: 12.5 }));
    await assertFails(updateDoc(owner, { takenOutBeforeCents: -1 }));
    await assertFails(updateDoc(owner, { takenOutBeforeCents: '500' }));
    await assertFails(updateDoc(owner, { revenueBasis: 'accrual' }));
    await assertFails(updateDoc(owner, { revenueBasisFrom: '2026-03-01' }));
    await assertFails(updateDoc(owner, { hst: { registered: 'yes' } }));
    await assertFails(updateDoc(owner, { name: '' }));
    await assertFails(updateDoc(owner, { [`members.${STRANGER}`]: member('editor') }));
    await assertFails(updateDoc(owner, { memberUids: [OWNER, STRANGER] }));
    await assertFails(updateDoc(owner, { ownerUid: STRANGER }));
    await assertFails(updateDoc(owner, { status: 'rolledBack' }));
  });

  it('takes only a bookkeeper’s dismissed payment checks, and nothing from an accountant', async () => {
    await assertSucceeds(updateDoc(doc(db(EDITOR), `businesses/${B}`), { dismissedPaymentChecks: [`${B}:p1`] }));
    await assertFails(updateDoc(doc(db(EDITOR), `businesses/${B}`), { name: 'Mine now' }));
    await assertFails(updateDoc(doc(db(EDITOR), `businesses/${B}`), { ownerNames: ['Pat', 'Kim Ho'] }));
    // The owner's money put in before the app is theirs to say: a bookkeeper or accountant sees it, never changes it.
    await assertFails(updateDoc(doc(db(EDITOR), `businesses/${B}`), { putInBeforeCents: 100 }));
    await assertFails(updateDoc(doc(db(VIEWER), `businesses/${B}`), { takenOutBeforeCents: 100 }));
    await assertFails(updateDoc(doc(db(VIEWER), `businesses/${B}`), { dismissedPaymentChecks: [`${B}:p1`] }));
    await assertFails(updateDoc(doc(db(STRANGER), `businesses/${B}`), { dismissedPaymentChecks: [] }));
  });

  it('is made and deleted by the functions only', async () => {
    await assertFails(setDoc(doc(db(OWNER), 'businesses/new'), { ...business, name: 'New' }));
    await assertFails(deleteDoc(doc(db(OWNER), `businesses/${B}`)));
  });
});

describe('a business’s space', () => {
  it('is closed to someone who isn’t a member', async () => {
    await assertFails(getDoc(space(STRANGER, 'transactions/t1')));
    await assertFails(getDoc(space(STRANGER, `creditNotes/${B}:cn1`)));
    await assertFails(getDocs(collection(db(STRANGER), `businesses/${B}/transactions`)));
    await assertFails(setDoc(space(STRANGER, 'transactions/t2'), tx()));
    await assertFails(getDoc(space(STRANGER, 'accounts/acme-chq')));
    await assertFails(getDoc(space(null, 'transactions/t1')));
  });

  it('is read-only to an accountant', async () => {
    await assertSucceeds(getDocs(query(collection(db(VIEWER), `businesses/${B}/transactions`), where('date', '>=', '2026-01-01'))));
    await assertSucceeds(getDoc(space(VIEWER, `invoices/${B}:inv1`)));
    await assertSucceeds(getDoc(space(VIEWER, `creditNotes/${B}:cn1`)));
    await assertSucceeds(getDoc(space(VIEWER, 'categories/biz-sales')));
    await assertFails(setDoc(space(VIEWER, 'transactions/t2'), tx()));
    await assertFails(updateDoc(space(VIEWER, 'transactions/t1'), { categoryId: 'biz-sales' }));
    await assertFails(deleteDoc(space(VIEWER, 'transactions/t1')));
    await assertFails(updateDoc(space(VIEWER, 'accounts/acme-chq'), { name: 'x' }));
    await assertFails(updateDoc(space(VIEWER, 'accounts/acme-chq'), { autoTransfers: [] }));
    await assertFails(setDoc(space(VIEWER, 'rules/r1'), { pattern: 'X', categoryId: 'biz-sales', createdAt: 1 }));
  });

  it('lets a bookkeeper file the money, but not touch mirrors, categories, secrets or invoices', async () => {
    await assertSucceeds(setDoc(space(EDITOR, 'transactions/t2'), tx()));
    await assertSucceeds(updateDoc(space(EDITOR, 'transactions/t1'), { categoryId: 'biz-sales', transferId: 'x', transferOwner: null }));
    await assertSucceeds(setDoc(space(EDITOR, 'transactions/t3'), tx({ businessId: null })));
    await assertSucceeds(setDoc(space(EDITOR, 'rules/r1'), { pattern: 'X', categoryId: 'biz-sales', createdAt: 1 }));
    await assertSucceeds(updateDoc(space(EDITOR, 'accounts/acme-chq'), { name: 'Main' }));
    // "Do this every time" on a business's transfer: kept on its account, in its space.
    await assertSucceeds(updateDoc(space(EDITOR, 'accounts/acme-chq'), { autoTransfers: [{ pattern: 'TRANSFER TO SAVINGS', toAccountId: 'acme-sav', direction: 'out', createdAt: 1 }] }));
    await assertSucceeds(setDoc(space(EDITOR, 'imports/i1'), { accountId: 'acme-chq', format: 'csv', fileName: 'oct.csv', count: 1, from: '2026-10-01', to: '2026-10-01', createdAt: 1 }));
    await assertSucceeds(deleteDoc(space(EDITOR, 'transactions/t1')));
    // Mirrors are the functions'.
    await assertFails(setDoc(space(EDITOR, `transactions/m-${EDITOR}-x`), tx()));
    await assertFails(setDoc(space(EDITOR, 'transactions/t4'), tx({ source: 'mirror' })));
    await assertFails(updateDoc(space(EDITOR, `transactions/m-${OWNER}-p1`), { categoryId: 'biz-sales' }));
    await assertFails(deleteDoc(space(EDITOR, `transactions/m-${OWNER}-p1`)));
    // A row of this business, or the owner's own: not another business's.
    await assertFails(setDoc(space(EDITOR, 'transactions/t5'), tx({ businessId: 'other' })));
    // Checked as a user's rows are.
    await assertFails(setDoc(space(EDITOR, 'transactions/t6'), tx({ transferOwner: 5 })));
    await assertFails(setDoc(space(EDITOR, 'transactions/t7'), tx({ amountCents: 1.5 })));
    await assertFails(setDoc(space(EDITOR, 'categories/biz-x'), { name: 'X', group: 'business', order: 2 }));
    await assertFails(deleteDoc(space(EDITOR, 'categories/biz-sales')));
    await assertFails(setDoc(space(EDITOR, 'secrets/webhook'), { secret: 'a'.repeat(64), createdAt: 1 }));
    await assertFails(setDoc(space(EDITOR, `invoices/${B}:inv2`), { id: 'inv2', businessId: B }));
    await assertFails(setDoc(space(EDITOR, `creditNotes/${B}:cn2`), { id: 'cn2', businessId: B }));
    await assertFails(updateDoc(space(EDITOR, `creditNotes/${B}:cn1`), { status: 'void' }));
    await assertFails(deleteDoc(space(EDITOR, 'accounts/acme-chq')));
  });

  it('lets the owner define categories and set the invoice sync secret, which no one reads back', async () => {
    await assertSucceeds(setDoc(space(OWNER, 'categories/biz-x'), { name: 'X', group: 'business', order: 2, hst: 'exempt' }));
    await assertFails(setDoc(space(OWNER, 'categories/biz-y'), { name: 'Y', group: 'business', order: 3, hst: 'maybe' }));
    await assertSucceeds(setDoc(space(OWNER, 'secrets/webhook'), { secret: 'a'.repeat(64), createdAt: 1 }));
    await assertFails(setDoc(space(OWNER, 'secrets/other'), { secret: 'a'.repeat(64), createdAt: 1 }));
    await assertFails(setDoc(space(OWNER, 'secrets/webhook'), { secret: 'short', createdAt: 1 }));
    await assertFails(getDoc(space(OWNER, 'secrets/webhook')));
    await assertSucceeds(deleteDoc(space(OWNER, 'accounts/acme-chq')));
  });

  it('lets the owner say a row is another of their businesses’, as before shared businesses, but not a bookkeeper', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      // As the migration copies one tagged "Belongs to: Beta" on Acme's account.
      await setDoc(doc(ctx.firestore() as unknown as Firestore, `businesses/${B}/transactions/tagged`), tx({ businessId: 'beta' }));
    });
    await assertSucceeds(setDoc(space(OWNER, 'transactions/t2'), tx({ businessId: 'beta' })));
    await assertSucceeds(updateDoc(space(OWNER, 'transactions/tagged'), { categoryId: 'biz-sales' }));
    await assertSucceeds(updateDoc(space(OWNER, 'transactions/t1'), { businessId: 'beta' }));
    await assertFails(setDoc(space(OWNER, 'transactions/t3'), tx({ businessId: 5 })));
    await assertFails(setDoc(space(OWNER, 'transactions/t4'), tx({ businessId: 'beta', source: 'mirror' })));
    await assertFails(updateDoc(space(EDITOR, 'transactions/tagged'), { categoryId: 'biz-sales' }));
    await assertFails(updateDoc(space(EDITOR, 'transactions/t2'), { businessId: 'gamma' }));
  });

  it('takes a receipt record only for its own folder, pending', async () => {
    const receipt = (id: string, patch: Record<string, unknown> = {}) => ({ transactionId: 't1', path: `businesses/${B}/receipts/${id}`, contentType: 'image/jpeg', status: 'pending', createdAt: 1, ...patch });
    await assertSucceeds(setDoc(space(EDITOR, 'receipts/r1'), receipt('r1')));
    await assertFails(setDoc(space(EDITOR, 'receipts/r2'), receipt('r2', { path: `users/${EDITOR}/receipts/r2` })));
    await assertFails(setDoc(space(EDITOR, 'receipts/r3'), receipt('r3', { status: 'read' })));
    await assertFails(setDoc(space(VIEWER, 'receipts/r4'), receipt('r4')));
    await assertSucceeds(getDoc(space(VIEWER, 'receipts/r1')));
  });
});

describe('a member’s own space', () => {
  it('stays closed to the business’s other members', async () => {
    await assertFails(getDoc(doc(db(EDITOR), `users/${OWNER}/transactions/p1`)));
    await assertFails(getDoc(doc(db(VIEWER), `users/${OWNER}`)));
    await assertSucceeds(getDoc(doc(db(OWNER), `users/${OWNER}/transactions/p1`)));
  });

  it('takes transferOwner on a user’s rows as a business ID or null', async () => {
    const own = doc(db(OWNER), `users/${OWNER}/transactions/p1`);
    await assertSucceeds(updateDoc(own, { transferId: 't1', transferOwner: B }));
    await assertSucceeds(updateDoc(own, { transferOwner: null }));
    await assertFails(updateDoc(own, { transferOwner: true }));
  });

  it('shows the user the migration’s progress, and only them, and lets nobody write it', async () => {
    await assertSucceeds(getDoc(doc(db(OWNER), `users/${OWNER}/meta/migration`)));
    await assertFails(getDoc(doc(db(EDITOR), `users/${OWNER}/meta/migration`)));
    await assertFails(setDoc(doc(db(OWNER), `users/${OWNER}/meta/migration`), { state: 'done' }));
    await assertFails(getDoc(doc(db(OWNER), `users/${OWNER}/meta/receiptReads`)));
  });
});

describe('a business’s receipt files', () => {
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  const path = `businesses/${B}/receipts/r1`;
  const storage = (uid: string) => env.authenticatedContext(uid).storage();

  beforeEach(async () => {
    await env.clearStorage();
  });

  it('are added by a bookkeeper who may read receipts, and read by every member', async () => {
    await assertSucceeds(uploadBytes(ref(storage(EDITOR), path), bytes, { contentType: 'image/jpeg' }));
    for (const uid of [OWNER, EDITOR, VIEWER]) await assertSucceeds(getBytes(ref(storage(uid), path)));
    await assertFails(getBytes(ref(storage(STRANGER), path)));
  });

  it('aren’t added by an accountant, someone not on the reader list, or anything but a receipt', async () => {
    // The viewer is on the reader list, but can't add to the business.
    await assertFails(uploadBytes(ref(storage(VIEWER), path), bytes, { contentType: 'image/jpeg' }));
    // The owner can add, but isn't on the reader list here.
    await assertFails(uploadBytes(ref(storage(OWNER), path), bytes, { contentType: 'image/jpeg' }));
    await assertFails(uploadBytes(ref(storage(STRANGER), path), bytes, { contentType: 'image/jpeg' }));
    await assertFails(uploadBytes(ref(storage(EDITOR), path), bytes, { contentType: 'text/html' }));
  });
});
