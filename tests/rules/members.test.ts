/**
 * Members of a shared business (firestore.rules), on the emulators: `npm run test:rules`. Who's a member changes only
 * through the Cloud Functions; an invitation is seen by its business's owner and by the person it's for, signed in
 * with that address, confirmed.
 */
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, collectionGroup, deleteDoc, doc, getDoc, getDocs, query, setDoc, updateDoc, where, type Firestore } from 'firebase/firestore';
import { readFileSync } from 'fs';

// A project of its own: Jest runs the rules' test files side by side, and each clears its project's data before every test.
let env: RulesTestEnvironment;

const OWNER = 'owner-uid';
const EDITOR = 'editor-uid';
const VIEWER = 'viewer-uid';
const INVITEE = 'invitee-uid';
const B = 'acme';
const EMAIL = 'sam@example.com';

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
const invite = { email: EMAIL, role: 'viewer', businessName: 'Acme', invitedBy: OWNER, invitedByName: 'Pat', createdAt: 1, expiresAt: 9e12, status: 'pending' };
const tx = { accountId: 'acme-chq', date: '2026-10-01', amountCents: -100, description: 'x', categoryId: null, notes: '', source: 'csv', createdAt: 1 };

/** A signed-in user, with the token's email and whether it's confirmed. */
const db = (uid: string, token: { email?: string; email_verified?: boolean } = {}): Firestore => env.authenticatedContext(uid, token).firestore() as unknown as Firestore;
const sam = (token: { email?: string; email_verified?: boolean } = { email: EMAIL, email_verified: true }) => db(INVITEE, token);
const myInvites = (fs: Firestore, email = EMAIL) => getDocs(query(collectionGroup(fs, 'invites'), where('email', '==', email)));

beforeAll(async () => {
  env = await initializeTestEnvironment({ projectId: 'demo-budget-members', firestore: { rules: readFileSync('firestore.rules', 'utf8') } });
});

afterAll(async () => {
  await env?.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const admin = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(admin, `businesses/${B}`), business);
    await setDoc(doc(admin, `businesses/${B}/invites/i1`), invite);
    await setDoc(doc(admin, `businesses/${B}/invites/i2`), { ...invite, email: 'other@example.com' });
    await setDoc(doc(admin, `businesses/${B}/transactions/t1`), tx);
    await setDoc(doc(admin, `users/${OWNER}`), { displayName: 'Pat', layout: 2 });
    await setDoc(doc(admin, `users/${OWNER}/accounts/chq`), { name: 'Chequing', type: 'chequing', currency: 'CAD', balanceCents: 0, createdAt: 1 });
  });
});

describe('invitations', () => {
  it('are listed and withdrawn by the business’s owner only', async () => {
    await assertSucceeds(getDocs(collection(db(OWNER), `businesses/${B}/invites`)));
    await assertFails(getDocs(collection(db(EDITOR), `businesses/${B}/invites`)));
    await assertFails(getDocs(collection(db(VIEWER), `businesses/${B}/invites`)));
    await assertFails(deleteDoc(doc(db(EDITOR), `businesses/${B}/invites/i1`)));
    await assertSucceeds(deleteDoc(doc(db(OWNER), `businesses/${B}/invites/i2`)));
  });

  it('are never written from the app, by the owner or the person invited', async () => {
    await assertFails(setDoc(doc(db(OWNER), `businesses/${B}/invites/i3`), invite));
    await assertFails(updateDoc(doc(db(OWNER), `businesses/${B}/invites/i1`), { role: 'editor' }));
    await assertFails(updateDoc(doc(sam(), `businesses/${B}/invites/i1`), { status: 'accepted', acceptedBy: INVITEE }));
  });

  it('are read by the person invited, signed in with that address confirmed, through the collection group', async () => {
    const found = await assertSucceeds(myInvites(sam()));
    expect(found.docs.map((d) => d.id)).toEqual(['i1']);
    await assertSucceeds(getDoc(doc(sam(), `businesses/${B}/invites/i1`)));
    // The token's address in another case is the same address.
    await assertSucceeds(myInvites(sam({ email: 'Sam@Example.com', email_verified: true })));
  });

  it('aren’t read with the address unconfirmed, another address, or a query not limited to the user’s own', async () => {
    await assertFails(myInvites(sam({ email: EMAIL, email_verified: false })));
    await assertFails(myInvites(sam({ email: EMAIL })));
    await assertFails(getDoc(doc(sam({ email: EMAIL, email_verified: false }), `businesses/${B}/invites/i1`)));
    await assertFails(myInvites(sam({ email: 'mallory@example.com', email_verified: true })));
    await assertFails(getDoc(doc(sam({ email: 'mallory@example.com', email_verified: true }), `businesses/${B}/invites/i1`)));
    await assertFails(getDocs(collectionGroup(sam(), 'invites')));
    await assertFails(myInvites(sam(), 'other@example.com'));
  });

  it('don’t open the business to the person invited until they’ve accepted', async () => {
    await assertFails(getDoc(doc(sam(), `businesses/${B}`)));
    await assertFails(getDoc(doc(sam(), `businesses/${B}/transactions/t1`)));
  });
});

describe('members', () => {
  it('can’t add themselves, or change their own role, from the app', async () => {
    await assertFails(updateDoc(doc(sam(), `businesses/${B}`), { [`members.${INVITEE}`]: member('editor'), memberUids: [...business.memberUids, INVITEE] }));
    await assertFails(updateDoc(doc(db(VIEWER), `businesses/${B}`), { [`members.${VIEWER}.role`]: 'editor' }));
    await assertFails(updateDoc(doc(db(EDITOR), `businesses/${B}`), { [`members.${EDITOR}.role`]: 'owner' }));
    await assertFails(updateDoc(doc(db(EDITOR), `businesses/${B}`), { ownerUid: EDITOR }));
  });

  it('lose access once removed: the role is read from the business on every request', async () => {
    await assertSucceeds(getDoc(doc(db(VIEWER), `businesses/${B}/transactions/t1`)));
    await env.withSecurityRulesDisabled(async (ctx) => {
      const { [VIEWER]: _, ...rest } = business.members;
      await setDoc(doc(ctx.firestore() as unknown as Firestore, `businesses/${B}`), { ...business, members: rest, memberUids: [OWNER, EDITOR] });
    });
    await assertFails(getDoc(doc(db(VIEWER), `businesses/${B}/transactions/t1`)));
    await assertFails(getDoc(doc(db(VIEWER), `businesses/${B}`)));
  });

  it('never see the owner’s own space', async () => {
    await assertFails(getDoc(doc(db(EDITOR), `users/${OWNER}`)));
    await assertFails(getDocs(collection(db(EDITOR), `users/${OWNER}/accounts`)));
    await assertFails(getDocs(collection(db(VIEWER), `users/${OWNER}/transactions`)));
    await assertFails(setDoc(doc(db(EDITOR), `users/${OWNER}/transactions/x`), tx));
  });
});
