/**
 * Mirrors' security rules (firestore.rules, storage.rules), on the emulators: `npm run test:rules`. A mirror is a
 * business's read-only copy of a member's personal-card expense, and the receipt shared with it; only the Cloud
 * Functions write either, every member reads them, and the payer's own row and receipt stay theirs alone.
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
const MIRROR = `m-${EDITOR}-p1`;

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
const mirror = (patch: Record<string, unknown> = {}) =>
  tx({ accountId: `paid-by:${B}:${EDITOR}:CAD`, source: 'mirror', mirrorOf: { uid: EDITOR, transactionId: 'p1' }, currency: 'CAD', businessId: B, categoryId: 'biz-office', receiptId: 'r1', ...patch });
const sharedReceipt = { transactionId: MIRROR, path: `businesses/${B}/receipts/r1`, contentType: 'image/jpeg', status: 'read', result: { taxCents: 13 }, readAt: 2, createdAt: 1, sharedFrom: { uid: EDITOR, receiptId: 'r1' } };

const db = (uid: string | null): Firestore => (uid ? env.authenticatedContext(uid).firestore() : env.unauthenticatedContext().firestore()) as unknown as Firestore;
const space = (uid: string | null, path: string) => doc(db(uid), `businesses/${B}/${path}`);
const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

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
  await env.clearStorage();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const admin = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(admin, `businesses/${B}`), business);
    await setDoc(doc(admin, `businesses/${B}/transactions/t1`), tx());
    await setDoc(doc(admin, `businesses/${B}/transactions/${MIRROR}`), mirror());
    await setDoc(doc(admin, `businesses/${B}/receipts/r1`), sharedReceipt);
    await setDoc(doc(admin, `users/${EDITOR}/transactions/p1`), tx({ accountId: 'visa', businessId: B, notes: 'personal', receiptId: 'r1' }));
    await setDoc(doc(admin, `users/${EDITOR}/receipts/r1`), { ...sharedReceipt, transactionId: 'p1', path: `users/${EDITOR}/receipts/r1`, sharedFrom: null });
    await setDoc(doc(admin, `receiptReaders/${EDITOR}`), {});
    const storage = ctx.storage();
    await uploadBytes(ref(storage, `businesses/${B}/receipts/r1`), bytes, { contentType: 'image/jpeg' });
    await uploadBytes(ref(storage, `users/${EDITOR}/receipts/r1`), bytes, { contentType: 'image/jpeg' });
  });
});

describe('a mirror', () => {
  it('is read by every member of the business, and nobody else', async () => {
    for (const uid of [OWNER, EDITOR, VIEWER]) await assertSucceeds(getDoc(space(uid, `transactions/${MIRROR}`)));
    await assertSucceeds(getDocs(query(collection(db(VIEWER), `businesses/${B}/transactions`), where('date', '>=', '2026-01-01'))));
    await assertFails(getDoc(space(STRANGER, `transactions/${MIRROR}`)));
    await assertFails(getDoc(space(null, `transactions/${MIRROR}`)));
  });

  it('is written by the functions only: not even the owner, nor its payer, changes or deletes one', async () => {
    for (const uid of [OWNER, EDITOR]) {
      await assertFails(updateDoc(space(uid, `transactions/${MIRROR}`), { categoryId: 'biz-supplies' }));
      await assertFails(setDoc(space(uid, `transactions/${MIRROR}`), tx()));
      await assertFails(deleteDoc(space(uid, `transactions/${MIRROR}`)));
    }
  });

  it('can’t be made by a member: not with a mirror’s ID, nor by marking a row a mirror', async () => {
    for (const uid of [OWNER, EDITOR]) {
      await assertFails(setDoc(space(uid, `transactions/m-${uid}-p2`), tx()));
      await assertFails(setDoc(space(uid, 'transactions/t2'), mirror()));
      await assertFails(updateDoc(space(uid, 'transactions/t1'), { source: 'mirror' }));
    }
    // A row of the business's own is still theirs to write.
    await assertSucceeds(updateDoc(space(OWNER, 'transactions/t1'), { categoryId: 'biz-office' }));
  });

  it('can’t be faked by its fields: no client sets mirrorOf, currency or the mirror source on any row', async () => {
    await assertFails(updateDoc(space(OWNER, 'transactions/t1'), { mirrorOf: { uid: EDITOR, transactionId: 'p1' } }));
    await assertFails(setDoc(space(EDITOR, 'transactions/t2'), tx({ currency: 'USD' })));
    const own = doc(db(EDITOR), `users/${EDITOR}/transactions/p1`);
    await assertFails(updateDoc(own, { mirrorOf: { uid: OWNER, transactionId: 'x' } }));
    await assertFails(updateDoc(own, { source: 'mirror' }));
    await assertFails(updateDoc(own, { currency: 'USD' }));
    await assertSucceeds(updateDoc(own, { notes: 'still theirs to edit' }));
  });

  it('leaves the payer’s own row closed to the business’s other members', async () => {
    await assertSucceeds(getDoc(doc(db(EDITOR), `users/${EDITOR}/transactions/p1`)));
    for (const uid of [OWNER, VIEWER]) await assertFails(getDoc(doc(db(uid), `users/${EDITOR}/transactions/p1`)));
  });
});

describe('a receipt shared for a mirror', () => {
  it('is read, record and file, by every member of the business, and nobody else', async () => {
    for (const uid of [OWNER, EDITOR, VIEWER]) {
      await assertSucceeds(getDoc(space(uid, 'receipts/r1')));
      await assertSucceeds(getBytes(ref(env.authenticatedContext(uid).storage(), `businesses/${B}/receipts/r1`)));
    }
    await assertFails(getDoc(space(STRANGER, 'receipts/r1')));
    await assertFails(getBytes(ref(env.authenticatedContext(STRANGER).storage(), `businesses/${B}/receipts/r1`)));
  });

  it('isn’t written by a member, who also can’t read the payer’s own copy', async () => {
    await assertFails(updateDoc(space(OWNER, 'receipts/r1'), { status: 'pending' }));
    await assertFails(setDoc(space(EDITOR, 'receipts/r2'), { ...sharedReceipt, path: `businesses/${B}/receipts/r2` }));
    for (const uid of [OWNER, VIEWER]) {
      await assertFails(getDoc(doc(db(uid), `users/${EDITOR}/receipts/r1`)));
      await assertFails(getBytes(ref(env.authenticatedContext(uid).storage(), `users/${EDITOR}/receipts/r1`)));
    }
    await assertSucceeds(getBytes(ref(env.authenticatedContext(EDITOR).storage(), `users/${EDITOR}/receipts/r1`)));
  });
});
