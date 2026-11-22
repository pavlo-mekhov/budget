/**
 * Shared groups (firestore.rules), on the emulators: `npm run test:rules`. Members read and write everything in a
 * group; nobody is added from the app (only joinGroup does that); a member may leave, its maker may remove others and
 * delete it; a join link is read by whoever has its token.
 */
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { arrayRemove, arrayUnion, collection, deleteDoc, deleteField, doc, FieldPath, getDoc, getDocs, query, setDoc, updateDoc, where, writeBatch, type Firestore } from 'firebase/firestore';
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

  it('is made with up to 12 people and businesses, each as the app makes them', async () => {
    const people = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`person-${i}-abcdefgh`, { name: `Person ${i}`, kind: 'person', uid: null }]));
    const firms = Object.fromEntries(Array.from({ length: 3 }, (_, i) => [`business-${i}-abcdefgh`, { name: `Studio ${i}`, kind: 'business', uid: null, actingUid: STRANGER, businessId: `biz-${i}-xxxxxxxxxxxxxxxx` }]));
    const parties = { me: { name: 'Me', kind: 'person', uid: STRANGER }, ...people, ...firms };
    const mine = { ...group, createdBy: STRANGER, memberUids: [STRANGER], parties, defaultSplit: { mode: 'equal', parts: Object.fromEntries(Object.keys(parties).map((k) => [k, 1])) } };
    expect(Object.keys(parties)).toHaveLength(12);
    await assertSucceeds(setDoc(doc(db(STRANGER), 'groups/big'), mine));
    // Only the app's shapes, still: anyone else in the app, another's business, more or less than a party is, and
    // IDs out of shape.
    const p = 'person-7-abcdefgh';
    const b = 'business-2-abcdefgh';
    const made = (id: string, changes: Record<string, unknown>) => setDoc(doc(db(STRANGER), `groups/${id}`), { ...mine, parties: { ...parties, ...changes } });
    await assertFails(made('bad1', { [p]: { name: 'Alex', kind: 'person', uid: ROOMIE } }));
    await assertFails(made('bad2', { [p]: { name: 'Alex', kind: 'person', uid: null, joinedAt: 5 } }));
    await assertFails(made('bad3', { [p]: { name: 'Alex', kind: 'person', joinedAt: 5 } }));
    await assertFails(made('bad4', { [p]: { name: 'Alex', kind: 'robot', uid: null } }));
    await assertFails(made('bad5', { [p]: { name: '  ', kind: 'person', uid: null } }));
    await assertFails(made('bad6', { [p]: { name: 'x'.repeat(101), kind: 'person', uid: null } }));
    await assertFails(made('bad7', { [p]: { name: 7, kind: 'person', uid: null } }));
    await assertFails(made('bad8', { [p]: null }));
    await assertFails(made('bad9', { [b]: { ...firms[b], actingUid: MAKER } }));
    await assertFails(made('bad10', { [b]: { ...firms[b], uid: STRANGER } }));
    await assertFails(made('bad11', { [b]: { ...firms[b], businessId: '' } }));
    await assertFails(made('bad12', { [b]: { ...firms[b], businessId: null } }));
    await assertFails(made('bad13', { [b]: { ...firms[b], kind: 'person' } }));
    await assertFails(made('bad14', { [b]: { name: 'Studio', kind: 'business', uid: null, actingUid: STRANGER, extra: 1 } }));
    await assertFails(setDoc(doc(db(STRANGER), 'groups/bad15'), { ...mine, parties: { ...people, ...firms, 'me/you': parties.me } }));
    await assertFails(setDoc(doc(db(STRANGER), 'groups/bad16'), { ...mine, parties: { ...people, ...firms, 'me.too': parties.me } }));
  });

  it('takes every change the app makes to a group of 12', async () => {
    const MEMBERS = Array.from({ length: 6 }, (_, i) => (i === 0 ? MAKER : `member-${i}-uid`));
    const ids = Array.from({ length: 12 }, (_, i) => `party-${i}-abcdefgh`);
    const big = (n: number) => {
      const parties = Object.fromEntries(
        ids.slice(0, n).map((id, i) => [id, i === 11 ? { name: 'Studio', kind: 'business', uid: null, actingUid: MAKER, businessId: 'b1' } : { name: `Person ${i}`, kind: 'person', uid: MEMBERS[i] ?? null, ...(i > 0 && i < MEMBERS.length ? { joinedAt: 5 } : {}) }])
      );
      return { ...group, memberUids: MEMBERS, parties, defaultSplit: { mode: 'equal', parts: Object.fromEntries(ids.slice(0, n).map((id) => [id, 1])) } };
    };
    const reset = (n = 12) => env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore() as unknown as Firestore, `groups/${G}`), big(n)));
    const g = (uid: string) => doc(db(uid), `groups/${G}`);
    const leaver = MEMBERS[5];
    await reset(11);
    await assertSucceeds(updateDoc(g(MEMBERS[1]), { [`parties.${ids[11]}`]: { name: 'Kim', kind: 'person', uid: null } }));
    await reset();
    await assertSucceeds(updateDoc(g(MEMBERS[1]), { [`parties.${ids[7]}.name`]: 'Samantha' }));
    await assertSucceeds(updateDoc(g(MEMBERS[1]), { [`parties.${ids[7]}.name`]: 'Samantha', [`parties.${ids[7]}.inactive`]: true, [`parties.${ids[7]}.until`]: '2026-11-15' }));
    await assertSucceeds(updateDoc(g(MEMBERS[1]), { [`parties.${ids[11]}.name`]: 'Studio Inc.', [`parties.${ids[11]}.inactive`]: true, [`parties.${ids[11]}.until`]: null }));
    await assertSucceeds(updateDoc(g(leaver), { memberUids: arrayRemove(leaver), [`parties.${ids[5]}.uid`]: null, [`formerMembers.${leaver}`]: ids[5] }));
    await reset();
    await assertSucceeds(updateDoc(g(MAKER), { memberUids: arrayRemove(leaver), [`parties.${ids[5]}.uid`]: null, [`formerMembers.${leaver}`]: ids[5] }));
    await reset();
    await assertSucceeds(updateDoc(g(MEMBERS[1]), { archived: true }));
    await assertSucceeds(updateDoc(g(MEMBERS[1]), { name: 'Our house', defaultSplit: { mode: 'shares', parts: { [ids[0]]: 2, [ids[1]]: 1 } } }));
  });

  it('refuses a forbidden change to any party of 12, beside an allowed one or with the rest written as they were', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `party-${i}-abcdefgh`);
    const parties: Record<string, Record<string, unknown>> = Object.fromEntries(ids.map((id, i) => [id, { name: `Person ${i}`, kind: 'person', uid: i === 0 ? MAKER : i === 1 ? ROOMIE : null }]));
    parties[ids[11]] = { name: 'Studio', kind: 'business', uid: null, actingUid: MAKER };
    await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore() as unknown as Firestore, `groups/${G}`), { ...group, parties, defaultSplit: { mode: 'equal', parts: { [ids[0]]: 1 } } }));
    const g = doc(db(ROOMIE), `groups/${G}`);
    const rename = { [`parties.${ids[3]}.name`]: 'Kim' };
    await assertFails(updateDoc(g, { ...rename, [`parties.${ids[9]}.uid`]: ROOMIE }));
    await assertFails(updateDoc(g, { ...rename, [`parties.${ids[0]}.uid`]: null }));
    await assertFails(updateDoc(g, { ...rename, [`parties.${ids[10]}.kind`]: 'business' }));
    await assertFails(updateDoc(g, { ...rename, [`parties.${ids[10]}.joinedAt`]: 5 }));
    await assertFails(updateDoc(g, { ...rename, [`parties.${ids[11]}.actingUid`]: ROOMIE }));
    await assertFails(updateDoc(g, { ...rename, [`parties.${ids[11]}.businessId`]: 'b2' }));
    await assertFails(updateDoc(g, { ...rename, [`parties.${ids[8]}`]: deleteField() }));
    await assertFails(updateDoc(g, { ...rename, [`parties.${ids[8]}.name`]: '' }));
    // The whole map written back, every party as stored but one.
    await assertFails(updateDoc(g, { parties: { ...parties, [ids[6]]: { ...parties[ids[6]], uid: ROOMIE } } }));
    await assertSucceeds(updateDoc(g, { parties: { ...parties, [ids[6]]: { ...parties[ids[6]], name: 'Kim' } } }));
    await assertSucceeds(updateDoc(g, rename));
  });

  it('takes a member out in one batch with their bank links, as removeMember writes it', async () => {
    const link = { txId: 't1', before: { categoryId: 'housing', businessId: null, noOtherSide: false } };
    for (const by of [ROOMIE, MAKER]) {
      await env.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore() as unknown as Firestore, `groups/${G}`), group);
        await setDoc(doc(ctx.firestore() as unknown as Firestore, `groups/${G}/expenses/e1`), { ...expense, bankLinks: { [ROOMIE]: link } });
      });
      const fs = db(by);
      const batch = writeBatch(fs);
      batch.update(doc(fs, `groups/${G}/expenses/e1`), new FieldPath('bankLinks', ROOMIE), deleteField());
      batch.update(doc(fs, `groups/${G}`), { memberUids: arrayRemove(ROOMIE), 'parties.rm.uid': null, [`formerMembers.${ROOMIE}`]: 'rm' });
      await assertSucceeds(batch.commit());
      await env.withSecurityRulesDisabled(async (ctx) => {
        expect((await getDoc(doc(ctx.firestore() as unknown as Firestore, `groups/${G}/expenses/e1`))).get('bankLinks')).toEqual({});
      });
    }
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

  it('keeps the recorded payments a repayment took in, a short list', async () => {
    await assertSucceeds(setDoc(doc(db(ROOMIE), `groups/${G}/settlements/s2`), { ...settlement, covers: ['s1'] }));
    await assertFails(setDoc(doc(db(ROOMIE), `groups/${G}/settlements/s3`), { ...settlement, covers: 's1' }));
    await assertFails(setDoc(doc(db(ROOMIE), `groups/${G}/settlements/s3`), { ...settlement, covers: Array.from({ length: 51 }, (_, i) => `s${i}`) }));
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

  it('keeps a cost’s or payment’s money as it is while another member has it linked to their bank', async () => {
    const link = { txId: 't1', before: { categoryId: 'housing', businessId: null, noOtherSide: false } };
    await env.withSecurityRulesDisabled(async (ctx) => {
      const admin = ctx.firestore() as unknown as Firestore;
      await setDoc(doc(admin, `groups/${G}/expenses/e1`), { ...expense, bankLinks: { [MAKER]: link } });
      await setDoc(doc(admin, `groups/${G}/settlements/s1`), { ...settlement, bankLinks: { [MAKER]: link } });
      await setDoc(doc(admin, `groups/${G}/expenses/e2`), expense);
      // A link left by someone no longer in it holds nothing back.
      await setDoc(doc(admin, `groups/${G}/expenses/e3`), { ...expense, bankLinks: { [STRANGER]: link } });
    });
    // As firestore-groups.ts writes one: every field but the links whole, and of the links the saver's alone.
    const save = (uid: string, path: string, fields: object, mine: unknown = deleteField()) =>
      setDoc(doc(db(uid), `groups/${G}/${path}`), { ...fields, bankLinks: { [uid]: mine } }, { mergeFields: [...Object.keys(fields), new FieldPath('bankLinks', uid)] });
    // Another member's money changed: the bill marked paid again by someone else, a stale edit.
    await assertFails(save(ROOMIE, 'expenses/e1', { ...expense, cents: 9000, paidBy: { rm: 9000 } }));
    await assertFails(save(ROOMIE, 'expenses/e1', { ...expense, paidBy: { rm: 200000 } }));
    await assertFails(save(ROOMIE, 'expenses/e1', { ...expense, split: { mode: 'equal', parts: { me: 1 } } }));
    await assertFails(save(ROOMIE, 'settlements/s1', { ...settlement, cents: 5000 }));
    await assertFails(save(ROOMIE, 'settlements/s1', { ...settlement, to: 'x' }));
    // What it's for and its day still change, and the saver links and unlinks their own row.
    const renamed = { ...expense, description: 'Rent, Nov', date: '2026-11-02' };
    await assertSucceeds(save(ROOMIE, 'expenses/e1', renamed));
    await assertSucceeds(save(ROOMIE, 'expenses/e1', renamed, link));
    await assertSucceeds(save(ROOMIE, 'expenses/e1', renamed, deleteField()));
    await assertSucceeds(save(ROOMIE, 'settlements/s1', { ...settlement, note: 'e-Transfer' }, link));
    // The same change on a cost nobody else linked, and the linker changing their own.
    await assertSucceeds(save(ROOMIE, 'expenses/e2', { ...expense, cents: 9000, paidBy: { rm: 9000 } }));
    await assertSucceeds(save(ROOMIE, 'expenses/e3', { ...expense, cents: 9000, paidBy: { rm: 9000 } }));
    await assertSucceeds(save(MAKER, 'expenses/e1', { ...renamed, cents: 9000, paidBy: { me: 9000 } }, link));
    // Deleting is the app's to hold back (deleteProblem), and Undo's put back a new one.
    await assertSucceeds(deleteDoc(doc(db(ROOMIE), `groups/${G}/settlements/s1`)));
    await assertSucceeds(save(ROOMIE, 'settlements/s1', { ...settlement, cents: 5000 }));
  });

  it('keeps the money of a cost all 12 members linked, but its other fields still change', async () => {
    const members = Array.from({ length: 12 }, (_, i) => (i === 0 ? MAKER : `member-${i}-uid`));
    const link = { txId: 't1', before: { categoryId: 'housing', businessId: null, noOtherSide: false } };
    await env.withSecurityRulesDisabled(async (ctx) => {
      const admin = ctx.firestore() as unknown as Firestore;
      await setDoc(doc(admin, `groups/${G}`), { ...group, memberUids: members });
      await setDoc(doc(admin, `groups/${G}/expenses/e1`), { ...expense, bankLinks: Object.fromEntries(members.map((u) => [u, link])) });
    });
    const by = members[11];
    const e1 = doc(db(by), `groups/${G}/expenses/e1`);
    await assertFails(updateDoc(e1, { cents: 9000, paidBy: { me: 9000 } }));
    await assertSucceeds(updateDoc(e1, { description: 'Rent, Nov' }));
    await assertSucceeds(updateDoc(e1, new FieldPath('bankLinks', by), deleteField()));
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
