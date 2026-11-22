/**
 * Shared groups (firestore.rules), on the emulators: `npm run test:rules`. Members read and write everything in a
 * group; nobody is added from the app (only joinGroup does that); a member may leave, its maker may remove others and
 * delete it; a join link is read by whoever has its token.
 */
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { arrayRemove, arrayUnion, collection, deleteDoc, deleteField, doc, FieldPath, getDoc, getDocs, query, setDoc, updateDoc, where, type Firestore } from 'firebase/firestore';
import { readFileSync } from 'fs';

let env: RulesTestEnvironment;

const MAKER = 'maker-uid';
const ROOMIE = 'roomie-uid';
const STRANGER = 'stranger-uid';
const G = 'house';
const TOKEN = 'a'.repeat(32);

const split = { mode: 'equal', parts: { me: 1, rm: 1 } };
const group = {
  name: 'House',
  createdBy: MAKER,
  createdAt: 1,
  memberUids: [MAKER, ROOMIE],
  parties: { me: { name: 'Pavlo', kind: 'person', uid: MAKER }, rm: { name: 'Alex', kind: 'person', uid: ROOMIE }, x: { name: 'Sam', kind: 'person', uid: null } },
  defaultSplit: split,
};
const expense = { date: '2026-11-01', cents: 200000, description: 'Rent', category: 'Rent', paidBy: { me: 200000 }, split, createdBy: MAKER, createdAt: 1 };
const settlement = { date: '2026-11-03', cents: 100000, from: 'rm', to: 'me', note: '', createdBy: ROOMIE, createdAt: 2 };
const bill = { name: 'Rent', cents: 200000, day: 1, payer: 'me', split: null, category: 'Rent', from: '2026-09', until: null, createdBy: MAKER, createdAt: 1 };
const link = { partyId: 'x', groupName: 'House', partyName: 'Sam', invitedByName: 'Pavlo', createdBy: MAKER, createdAt: 1, expiresAt: 9e12, status: 'open' };

const db = (uid: string): Firestore => env.authenticatedContext(uid).firestore() as unknown as Firestore;

beforeAll(async () => {
  env = await initializeTestEnvironment({ projectId: 'demo-budget-groups', firestore: { rules: readFileSync('firestore.rules', 'utf8') } });
});

afterAll(async () => {
  await env?.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const admin = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(admin, `groups/${G}`), group);
    await setDoc(doc(admin, `groups/${G}/expenses/e1`), expense);
    await setDoc(doc(admin, `groups/${G}/joinLinks/${TOKEN}`), link);
  });
});

describe('a group', () => {
  it('is read by its members, listed only by asking for theirs, and hidden from anyone else', async () => {
    await assertSucceeds(getDoc(doc(db(ROOMIE), `groups/${G}`)));
    await assertSucceeds(getDocs(query(collection(db(ROOMIE), 'groups'), where('memberUids', 'array-contains', ROOMIE))));
    await assertFails(getDocs(collection(db(ROOMIE), 'groups')));
    await assertFails(getDoc(doc(db(STRANGER), `groups/${G}`)));
  });

  it('is made by someone as its only member', async () => {
    const mine = { ...group, createdBy: STRANGER, memberUids: [STRANGER], parties: { me: { name: 'Me', kind: 'person', uid: STRANGER } }, defaultSplit: { mode: 'equal', parts: { me: 1 } } };
    await assertSucceeds(setDoc(doc(db(STRANGER), 'groups/new'), mine));
    await assertFails(setDoc(doc(db(STRANGER), 'groups/new2'), { ...mine, memberUids: [STRANGER, MAKER] }));
    await assertFails(setDoc(doc(db(STRANGER), 'groups/new3'), { ...mine, createdBy: MAKER }));
    await assertFails(setDoc(doc(db(STRANGER), 'groups/new4'), { ...mine, extra: true }));
  });

  it('is changed by any member, but nobody is added from the app', async () => {
    await assertSucceeds(updateDoc(doc(db(ROOMIE), `groups/${G}`), { name: 'Our house', 'parties.y': { name: 'Studio', kind: 'business', uid: null, actingUid: ROOMIE } }));
    await assertFails(updateDoc(doc(db(ROOMIE), `groups/${G}`), { memberUids: arrayUnion(STRANGER) }));
    await assertFails(updateDoc(doc(db(STRANGER), `groups/${G}`), { name: 'Mine now' }));
    await assertFails(updateDoc(doc(db(ROOMIE), `groups/${G}`), { createdBy: ROOMIE }));
  });

  it('lets a member leave, its maker remove others, and nobody remove its maker', async () => {
    await assertSucceeds(updateDoc(doc(db(ROOMIE), `groups/${G}`), { memberUids: arrayRemove(ROOMIE), 'parties.rm.uid': null, [`formerMembers.${ROOMIE}`]: 'rm' }));
    await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore() as unknown as Firestore, `groups/${G}`), group));
    await assertSucceeds(updateDoc(doc(db(MAKER), `groups/${G}`), { memberUids: arrayRemove(ROOMIE), [`formerMembers.${ROOMIE}`]: 'rm' }));
    await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore() as unknown as Firestore, `groups/${G}`), group));
    await assertFails(updateDoc(doc(db(ROOMIE), `groups/${G}`), { memberUids: arrayRemove(MAKER), [`formerMembers.${MAKER}`]: 'me' }));
    await assertFails(updateDoc(doc(db(MAKER), `groups/${G}`), { memberUids: arrayRemove(MAKER), [`formerMembers.${MAKER}`]: 'me' }));
  });

  it('keeps who someone was when they go, so they can come back only as them', async () => {
    const g = doc(db(ROOMIE), `groups/${G}`);
    // Not without it, nor as someone else (the person whose link they'd take), nor with anyone else's.
    await assertFails(updateDoc(g, { memberUids: arrayRemove(ROOMIE), 'parties.rm.uid': null }));
    await assertFails(updateDoc(g, { memberUids: arrayRemove(ROOMIE), 'parties.rm.uid': null, [`formerMembers.${ROOMIE}`]: 'x' }));
    await assertFails(updateDoc(g, { memberUids: arrayRemove(ROOMIE), 'parties.rm.uid': null, [`formerMembers.${ROOMIE}`]: 'rm', [`formerMembers.${STRANGER}`]: 'x' }));
    // Nobody still in it, or never in it, is written in.
    await assertFails(updateDoc(g, { [`formerMembers.${STRANGER}`]: 'x' }));
    await assertFails(updateDoc(doc(db(MAKER), `groups/${G}`), { [`formerMembers.${ROOMIE}`]: 'rm' }));
    await assertSucceeds(updateDoc(g, { memberUids: arrayRemove(ROOMIE), 'parties.rm.uid': null, [`formerMembers.${ROOMIE}`]: 'rm' }));
    // Never changed or taken away after.
    await assertFails(updateDoc(doc(db(MAKER), `groups/${G}`), { [`formerMembers.${ROOMIE}`]: 'x' }));
    await assertFails(updateDoc(doc(db(MAKER), `groups/${G}`), { [`formerMembers.${ROOMIE}`]: deleteField() }));
    await assertSucceeds(updateDoc(doc(db(MAKER), `groups/${G}`), { name: 'Our house' }));
  });

  it('is made with the maker as their own person, and nobody else in the app', async () => {
    const mine = {
      ...group,
      createdBy: STRANGER,
      memberUids: [STRANGER],
      parties: { me: { name: 'Me', kind: 'person', uid: STRANGER }, rm: { name: 'Alex', kind: 'person', uid: null }, biz: { name: 'Studio', kind: 'business', uid: null, actingUid: STRANGER, businessId: 'b1' } },
    };
    await assertSucceeds(setDoc(doc(db(STRANGER), 'groups/new'), mine));
    await assertFails(setDoc(doc(db(STRANGER), 'groups/new2'), { ...mine, parties: { ...mine.parties, rm: { name: 'Alex', kind: 'person', uid: ROOMIE } } }));
    await assertFails(setDoc(doc(db(STRANGER), 'groups/new3'), { ...mine, parties: { ...mine.parties, biz: { ...mine.parties.biz, actingUid: MAKER } } }));
    await assertFails(setDoc(doc(db(STRANGER), 'groups/new4'), { ...mine, parties: { ...mine.parties, me: { ...mine.parties.me, joinedAt: 5 } } }));
    await assertFails(setDoc(doc(db(STRANGER), 'groups/new5'), { ...mine, parties: { ...mine.parties, z: null } }));
  });

  it('takes the app’s changes to who’s in it: adding, renaming, moving out and back, taking someone out', async () => {
    const g = doc(db(ROOMIE), `groups/${G}`);
    await assertSucceeds(updateDoc(g, { 'parties.y': { name: 'Kim', kind: 'person', uid: null } }));
    await assertSucceeds(updateDoc(g, { 'parties.x.name': 'Samantha', 'parties.x.inactive': true, 'parties.x.until': '2026-11-15' }));
    await assertSucceeds(updateDoc(g, { 'parties.x.name': 'Samantha', 'parties.x.inactive': false, 'parties.x.until': null }));
    // removeMember, by the maker: out of memberUids, their person a name again, who they were kept.
    await assertSucceeds(updateDoc(doc(db(MAKER), `groups/${G}`), { memberUids: arrayRemove(ROOMIE), 'parties.rm.uid': null, [`formerMembers.${ROOMIE}`]: 'rm' }));
  });

  it('refuses a party out of shape, which would break every member’s app', async () => {
    const g = doc(db(ROOMIE), `groups/${G}`);
    await assertFails(updateDoc(g, { 'parties.z': null }));
    await assertFails(updateDoc(g, { 'parties.z': 'Sam' }));
    await assertFails(updateDoc(g, { 'parties.z': { kind: 'person', uid: null } }));
    await assertFails(updateDoc(g, { 'parties.z': { name: '  ', kind: 'person', uid: null } }));
    await assertFails(updateDoc(g, { 'parties.z': { name: 'Kim', kind: 'robot', uid: null } }));
    await assertFails(updateDoc(g, { 'parties.z': { name: 'Kim', kind: 'person', uid: null, extra: 1 } }));
    await assertFails(updateDoc(g, { 'parties.x.name': 7 }));
    await assertFails(updateDoc(g, { 'parties.x.until': 'soon' }));
    await assertFails(updateDoc(g, { parties: { me: group.parties.me, rm: group.parties.rm, x: null } }));
  });

  it('keeps who each person is: nobody takes another’s place, unsets someone still in it, or takes a party away', async () => {
    const g = doc(db(ROOMIE), `groups/${G}`);
    // Becoming Sam, who hasn't joined yet (whose own link would then fail), and leaving Alex behind.
    await assertFails(updateDoc(g, { 'parties.x.uid': ROOMIE, 'parties.rm.uid': null }));
    await assertFails(updateDoc(g, { 'parties.x.uid': ROOMIE }));
    await assertFails(updateDoc(g, { 'parties.x.uid': STRANGER }));
    // The maker's share dropped from their budget.
    await assertFails(updateDoc(g, { 'parties.me.uid': null }));
    await assertFails(updateDoc(g, { 'parties.me.kind': 'business' }));
    await assertFails(updateDoc(g, { 'parties.me.joinedAt': 5 }));
    await assertFails(updateDoc(g, { 'parties.z': { name: 'Kim', kind: 'person', uid: STRANGER } }));
    await assertFails(updateDoc(g, { 'parties.z': { name: 'Studio', kind: 'business', uid: null, actingUid: MAKER } }));
    await assertFails(updateDoc(g, { 'parties.x': deleteField() }));
    await env.withSecurityRulesDisabled((ctx) =>
      setDoc(doc(ctx.firestore() as unknown as Firestore, `groups/${G}`), { ...group, parties: { ...group.parties, biz: { name: 'Studio', kind: 'business', uid: null, actingUid: MAKER } } })
    );
    await assertFails(updateDoc(g, { 'parties.biz.actingUid': ROOMIE }));
    await assertSucceeds(updateDoc(g, { 'parties.biz.name': 'Studio Inc.' }));
  });

  it('is deleted only by its maker', async () => {
    await assertFails(deleteDoc(doc(db(ROOMIE), `groups/${G}`)));
    await assertSucceeds(deleteDoc(doc(db(MAKER), `groups/${G}`)));
  });
});

describe('what’s in it', () => {
  it('is written by any member, in shape', async () => {
    await assertSucceeds(setDoc(doc(db(ROOMIE), `groups/${G}/expenses/e2`), { ...expense, createdBy: ROOMIE }));
    await assertSucceeds(setDoc(doc(db(ROOMIE), `groups/${G}/settlements/s1`), settlement));
    await assertSucceeds(setDoc(doc(db(ROOMIE), `groups/${G}/bills/b1`), bill));
    await assertSucceeds(setDoc(doc(db(ROOMIE), `groups/${G}/expenses/e1`), { ...expense, cents: 210000, paidBy: { me: 210000 }, updatedBy: ROOMIE, updatedAt: 3 }));
    await assertSucceeds(deleteDoc(doc(db(ROOMIE), `groups/${G}/expenses/e1`)));
  });

  it('is closed to anyone not in it', async () => {
    await assertFails(getDocs(collection(db(STRANGER), `groups/${G}/expenses`)));
    await assertFails(setDoc(doc(db(STRANGER), `groups/${G}/expenses/e2`), expense));
    await assertFails(deleteDoc(doc(db(STRANGER), `groups/${G}/expenses/e1`)));
  });

  it('keeps each member’s bank link and a receipt on a cost, and a bank link on a payment', async () => {
    const link = { txId: 't1', before: { categoryId: 'housing', businessId: null, noOtherSide: false } };
    const receipt = { contentType: 'image/jpeg', addedBy: MAKER, addedAt: 5 };
    await assertSucceeds(setDoc(doc(db(MAKER), `groups/${G}/expenses/e1`), { ...expense, bankLinks: { [MAKER]: link }, receipt }));
    await assertSucceeds(setDoc(doc(db(ROOMIE), `groups/${G}/settlements/s1`), { ...settlement, bankLinks: { [ROOMIE]: link } }));
    await assertFails(setDoc(doc(db(MAKER), `groups/${G}/expenses/e1`), { ...expense, receipt: { ...receipt, contentType: 'text/html' } }));
    await assertFails(setDoc(doc(db(MAKER), `groups/${G}/expenses/e1`), { ...expense, bankLinks: 'nope' }));
  });

  it('takes a save that writes only the saver’s own link, and a member’s link taken away with them', async () => {
    const link = { txId: 't1', before: { categoryId: 'housing', businessId: null, noOtherSide: false } };
    await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore() as unknown as Firestore, `groups/${G}/expenses/e1`), { ...expense, bankLinks: { [MAKER]: link } }));
    // As firestore-groups.ts writes a cost: every field but the links whole, and of the links the saver's alone.
    const fields = { ...expense, description: 'Rent, Nov' };
    const save = (uid: string, mine: unknown, id = 'e1') => setDoc(doc(db(uid), `groups/${G}/expenses/${id}`), { ...fields, bankLinks: { [uid]: mine } }, { mergeFields: [...Object.keys(fields), new FieldPath('bankLinks', uid)] });
    await assertSucceeds(save(ROOMIE, { ...link, txId: 't2' }));
    await assertSucceeds(save(ROOMIE, deleteField()));
    await assertSucceeds(save(ROOMIE, deleteField(), 'new'));
    const kept = await getDoc(doc(db(ROOMIE), `groups/${G}/expenses/e1`));
    expect(kept.get('bankLinks')).toEqual({ [MAKER]: link });
    expect(kept.get('description')).toBe('Rent, Nov');
    // Leaving or being taken out (removeMember), while still in it.
    await assertSucceeds(updateDoc(doc(db(MAKER), `groups/${G}/expenses/e1`), new FieldPath('bankLinks', MAKER), deleteField()));
  });

  it('lets only a member add or change their own bank link, and anyone in it take one away', async () => {
    const link = { txId: 't1', before: { categoryId: 'housing', businessId: null, noOtherSide: false } };
    const evil = { txId: 't9', before: { categoryId: 'x', businessId: null, noOtherSide: true } };
    const e1 = doc(db(ROOMIE), `groups/${G}/expenses/e1`);
    await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore() as unknown as Firestore, `groups/${G}/expenses/e1`), { ...expense, bankLinks: { [MAKER]: link } }));
    // Another member's link: not changed, nor added, on a cost or a payment, new or not.
    await assertFails(updateDoc(e1, new FieldPath('bankLinks', MAKER), evil));
    await assertFails(setDoc(e1, { ...expense, bankLinks: { [MAKER]: evil, [ROOMIE]: link } }));
    await assertFails(setDoc(doc(db(ROOMIE), `groups/${G}/expenses/e2`), { ...expense, bankLinks: { [MAKER]: evil } }));
    await assertFails(setDoc(doc(db(ROOMIE), `groups/${G}/settlements/s1`), { ...settlement, bankLinks: { [MAKER]: evil } }));
    // Their own: added and changed, kept to a link's shape; another's left as it is.
    await assertSucceeds(updateDoc(e1, new FieldPath('bankLinks', ROOMIE), link));
    await assertSucceeds(updateDoc(e1, new FieldPath('bankLinks', ROOMIE), { ...link, txId: 't2' }));
    await assertFails(updateDoc(e1, new FieldPath('bankLinks', ROOMIE), { txId: 't2' }));
    await assertFails(updateDoc(e1, new FieldPath('bankLinks', ROOMIE), { ...link, extra: 1 }));
    await assertSucceeds(setDoc(e1, { ...expense, description: 'Rent, Nov', bankLinks: { [MAKER]: link, [ROOMIE]: link } }));
    await assertSucceeds(setDoc(doc(db(ROOMIE), `groups/${G}/expenses/e3`), { ...expense, bankLinks: { [ROOMIE]: link } }));
    await assertSucceeds(setDoc(doc(db(ROOMIE), `groups/${G}/settlements/s2`), { ...settlement, bankLinks: { [ROOMIE]: link } }));
    // Anyone's taken away: removeMember, by the maker taking someone out.
    await assertSucceeds(updateDoc(doc(db(MAKER), `groups/${G}/expenses/e1`), new FieldPath('bankLinks', ROOMIE), deleteField()));
    await assertSucceeds(updateDoc(e1, new FieldPath('bankLinks', MAKER), deleteField()));
  });

  it('refuses documents out of shape', async () => {
    await assertFails(setDoc(doc(db(ROOMIE), `groups/${G}/expenses/e2`), { ...expense, cents: 0 }));
    await assertFails(setDoc(doc(db(ROOMIE), `groups/${G}/expenses/e2`), { ...expense, date: 'today' }));
    await assertFails(setDoc(doc(db(ROOMIE), `groups/${G}/expenses/e2`), { ...expense, split: { mode: 'magic', parts: { me: 1 } } }));
    await assertFails(setDoc(doc(db(ROOMIE), `groups/${G}/expenses/e2`), { ...expense, secret: 'x' }));
    await assertFails(setDoc(doc(db(ROOMIE), `groups/${G}/settlements/s1`), { ...settlement, to: 'rm' }));
    await assertFails(setDoc(doc(db(ROOMIE), `groups/${G}/bills/b1`), { ...bill, day: 32 }));
    await assertFails(setDoc(doc(db(ROOMIE), `groups/${G}/bills/b1`), { ...bill, until: '2026-01' }));
  });
});

describe('join links', () => {
  it('are read by whoever has the token, and listed only by members', async () => {
    await assertSucceeds(getDoc(doc(db(STRANGER), `groups/${G}/joinLinks/${TOKEN}`)));
    await assertFails(getDocs(collection(db(STRANGER), `groups/${G}/joinLinks`)));
    await assertSucceeds(getDocs(collection(db(ROOMIE), `groups/${G}/joinLinks`)));
  });

  it('are made only by the function, and only withdrawn by a member', async () => {
    await assertFails(setDoc(doc(db(MAKER), `groups/${G}/joinLinks/${'b'.repeat(32)}`), link));
    await assertFails(updateDoc(doc(db(STRANGER), `groups/${G}/joinLinks/${TOKEN}`), { status: 'revoked' }));
    await assertFails(updateDoc(doc(db(ROOMIE), `groups/${G}/joinLinks/${TOKEN}`), { status: 'used', usedBy: STRANGER }));
    await assertSucceeds(updateDoc(doc(db(ROOMIE), `groups/${G}/joinLinks/${TOKEN}`), { status: 'revoked' }));
  });
});
