/**
 * A shared business's members, end to end on the emulators (`npm run test:functions`): the owner invites someone, who
 * confirms their address and accepts, gets the role's access and loses it when removed; and the business handed on.
 * The callables run in the Functions emulator, as the app calls them; the rules in the Firestore emulator.
 */
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import { applyActionCode, connectAuthEmulator, createUserWithEmailAndPassword, getAuth, sendEmailVerification, type Auth } from 'firebase/auth';
import { collectionGroup, connectFirestoreEmulator, deleteDoc, deleteField, doc, getDoc, getDocs, getFirestore, query, setDoc, updateDoc, where, type Firestore } from 'firebase/firestore';
import { connectFunctionsEmulator, getFunctions, httpsCallable } from 'firebase/functions';

const PROJECT = 'demo-budget';
const REGION = 'northamerica-northeast2';

type Hosts = Record<'auth' | 'firestore' | 'functions', { host: string; port: number }>;
let hosts: Hosts;
let env: RulesTestEnvironment;
const apps: FirebaseApp[] = [];

/** Where each emulator listens, from the hub emulators:exec started (FIREBASE_EMULATOR_HUB). */
async function emulatorHosts(): Promise<Hosts> {
  const hub = process.env.FIREBASE_EMULATOR_HUB;
  if (!hub) throw new Error('Run with `npm run test:functions` (the emulators must be running).');
  const all = (await (await fetch(`http://${hub}/emulators`)).json()) as Record<string, { host: string; port: number }>;
  const at = (name: string) => ({ host: all[name].host === '::1' || all[name].host === '0.0.0.0' ? '127.0.0.1' : all[name].host, port: all[name].port });
  return { auth: at('auth'), firestore: at('firestore'), functions: at('functions') };
}

interface Person {
  uid: string;
  auth: Auth;
  db: Firestore;
  call<T = unknown>(name: string, data: object): Promise<T>;
}

/** A user of their own app instance, signed up with this address. */
async function person(name: string, email: string): Promise<Person> {
  const app = initializeApp({ projectId: PROJECT, apiKey: 'demo-key', appId: 'demo-app' }, name);
  apps.push(app);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${hosts.auth.host}:${hosts.auth.port}`, { disableWarnings: true });
  const db = getFirestore(app);
  connectFirestoreEmulator(db, hosts.firestore.host, hosts.firestore.port);
  const functions = getFunctions(app, REGION);
  connectFunctionsEmulator(functions, hosts.functions.host, hosts.functions.port);
  const { user } = await createUserWithEmailAndPassword(auth, email, 'correct horse battery');
  return { uid: user.uid, auth, db, call: async (fn, data) => (await httpsCallable(functions, fn)(data)).data as never };
}

/** Confirms the user's address as its emailed link would: the Auth emulator keeps the code it "sent". */
async function verify(p: Person) {
  const user = p.auth.currentUser!;
  await sendEmailVerification(user);
  const { oobCodes } = (await (await fetch(`http://${hosts.auth.host}:${hosts.auth.port}/emulator/v1/projects/${PROJECT}/oobCodes`)).json()) as {
    oobCodes: { email: string; requestType: string; oobCode: string }[];
  };
  const code = oobCodes.filter((c) => c.email === user.email && c.requestType === 'VERIFY_EMAIL').pop();
  await applyActionCode(p.auth, code!.oobCode);
  // As the join screen's "I've confirmed it": reload, then a new token that says so.
  await user.reload();
  await user.getIdToken(true);
}

/** The callable's error code ('functions/…'), or 'ok'. */
const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? String(e)
  );
const readable = (p: Promise<unknown>) =>
  p.then(
    () => true,
    () => false
  );

const business = async (id: string) => {
  let data: Record<string, unknown> = {};
  await env.withSecurityRulesDisabled(async (ctx) => {
    data = (await getDoc(doc(ctx.firestore() as unknown as Firestore, `businesses/${id}`))).data() ?? {};
  });
  return data as { status?: string; mirrorsSyncedAt?: number; ownerUid: string; ownerName: string; members: Record<string, { role: string; email: string | null }>; memberUids: string[]; hst: unknown; webhookSecretAt?: number };
};

const tx = { accountId: 'acme-chq', date: '2026-10-01', amountCents: -100, description: 'Paper', categoryId: null, notes: '', source: 'manual', createdAt: 1 };

beforeAll(async () => {
  hosts = await emulatorHosts();
  env = await initializeTestEnvironment({ projectId: PROJECT, firestore: { host: hosts.firestore.host, port: hosts.firestore.port } });
  await env.clearFirestore();
  await fetch(`http://${hosts.auth.host}:${hosts.auth.port}/emulator/v1/projects/${PROJECT}/accounts`, { method: 'DELETE' });
});

afterAll(async () => {
  await Promise.all(apps.map((a) => deleteApp(a)));
  await env?.cleanup();
});

it('invites, accepts once confirmed, gives the role’s access, and takes it away again', async () => {
  const pat = await person('pat', 'pat@example.com');
  await setDoc(doc(pat.db, `users/${pat.uid}`), { displayName: 'Pat', ownNames: ['Patricia Lee'], layout: 2 });
  const { id } = await pat.call<{ id: string }>('createBusiness', { name: 'Acme' });
  await setDoc(doc(pat.db, `businesses/${id}/transactions/t1`), tx);

  // A new business has nothing to mirror yet, so it's open at once. One whose owner's personal-card expenses aren't
  // all in it yet (a migrated one, before syncMirrors) isn't, until syncMirrors has run.
  expect(typeof (await business(id)).mirrorsSyncedAt).toBe('number');
  await env.withSecurityRulesDisabled(async (ctx) => {
    await updateDoc(doc(ctx.firestore() as unknown as Firestore, `businesses/${id}`), { mirrorsSyncedAt: deleteField() });
  });
  expect(await outcome(pat.call('inviteMember', { businessId: id, email: 'sam@example.com', role: 'viewer' }))).toBe('functions/failed-precondition');
  await pat.call('syncMirrors', {});

  const sam = await person('sam', 'sam@example.com');
  await setDoc(doc(sam.db, `users/${sam.uid}`), { displayName: 'Sam', layout: 2 });
  // Only the owner invites.
  expect(await outcome(sam.call('inviteMember', { businessId: id, email: 'sam@example.com', role: 'editor' }))).toBe('functions/permission-denied');
  const invite = await pat.call<{ inviteId: string; url: string }>('inviteMember', { businessId: id, email: ' Sam@Example.com ', role: 'viewer' });
  expect(invite.url).toBe(`https://mekhov-budget.web.app/join?b=${id}&i=${invite.inviteId}`);
  // The same address again renews that invitation: a double tap makes one.
  expect((await pat.call<{ inviteId: string }>('inviteMember', { businessId: id, email: 'sam@example.com', role: 'viewer' })).inviteId).toBe(invite.inviteId);

  // Unconfirmed, Sam can neither see the invitation nor take it.
  const mine = () => getDocs(query(collectionGroup(sam.db, 'invites'), where('email', '==', 'sam@example.com')));
  expect(await readable(mine())).toBe(false);
  expect(await outcome(sam.call('acceptInvite', { businessId: id, inviteId: invite.inviteId }))).toBe('functions/failed-precondition');

  // Someone else, confirmed, with another address can't either.
  const mallory = await person('mallory', 'mallory@example.com');
  await verify(mallory);
  expect(await outcome(mallory.call('acceptInvite', { businessId: id, inviteId: invite.inviteId }))).toBe('functions/permission-denied');

  await verify(sam);
  expect((await mine()).docs.map((d) => d.id)).toEqual([invite.inviteId]);
  expect(await readable(getDoc(doc(sam.db, `businesses/${id}/transactions/t1`)))).toBe(false);
  const accepted = await sam.call<{ businessName: string; role: string }>('acceptInvite', { businessId: id, inviteId: invite.inviteId });
  expect(accepted).toEqual({ businessId: id, businessName: 'Acme', role: 'viewer' });
  // A second tap answers the same.
  expect(await outcome(sam.call('acceptInvite', { businessId: id, inviteId: invite.inviteId }))).toBe('ok');
  expect((await business(id)).members[sam.uid]).toEqual(expect.objectContaining({ role: 'viewer', email: 'sam@example.com', name: 'Sam' }));
  expect((await business(id)).memberUids).toEqual([pat.uid, sam.uid]);

  // An accountant reads, and writes nothing.
  expect(await readable(getDoc(doc(sam.db, `businesses/${id}/transactions/t1`)))).toBe(true);
  expect(await readable(setDoc(doc(sam.db, `businesses/${id}/transactions/t2`), tx))).toBe(false);
  // A bookkeeper files its money.
  await pat.call('setMemberRole', { businessId: id, uid: sam.uid, role: 'editor' });
  expect(await readable(setDoc(doc(sam.db, `businesses/${id}/transactions/t2`), tx))).toBe(true);
  // The owner's own space stays closed.
  expect(await readable(getDoc(doc(sam.db, `users/${pat.uid}`)))).toBe(false);

  // Removed: access ends at once.
  expect(await outcome(sam.call('removeMember', { businessId: id, uid: pat.uid }))).toBe('functions/permission-denied');
  await pat.call('removeMember', { businessId: id, uid: sam.uid });
  expect(await readable(getDoc(doc(sam.db, `businesses/${id}/transactions/t1`)))).toBe(false);
  expect((await business(id)).memberUids).toEqual([pat.uid]);
  // The used invitation doesn't let them back in.
  expect(await outcome(sam.call('acceptInvite', { businessId: id, inviteId: invite.inviteId }))).toBe('ok');
  expect((await business(id)).memberUids).toEqual([pat.uid]);

  // A withdrawn invitation can't be taken.
  const again = await pat.call<{ inviteId: string }>('inviteMember', { businessId: id, email: 'sam@example.com', role: 'editor' });
  await pat.call('revokeInvite', { businessId: id, inviteId: again.inviteId });
  expect(await outcome(sam.call('acceptInvite', { businessId: id, inviteId: again.inviteId }))).toBe('functions/failed-precondition');
});

it('hands a business on to a member: the old owner stays as a bookkeeper, and its registration is cleared', async () => {
  const lee = await person('lee', 'lee@example.com');
  await setDoc(doc(lee.db, `users/${lee.uid}`), { displayName: 'Lee', layout: 2, hst: { registered: true, method: 'regular', quickRate: null, period: 'annual', registeredFrom: null } });
  const { id } = await lee.call<{ id: string }>('createBusiness', { name: 'Studio' });
  expect((await business(id)).hst).toEqual(expect.objectContaining({ registered: true }));
  const kim = await person('kim', 'kim@example.com');
  await setDoc(doc(kim.db, `users/${kim.uid}`), { displayName: 'Kim', ownNames: ['Kimberly Ho'], layout: 2 });

  // Only to a member.
  expect(await outcome(lee.call('transferOwnership', { businessId: id, uid: kim.uid }))).toBe('functions/failed-precondition');
  const { inviteId } = await lee.call<{ inviteId: string }>('inviteMember', { businessId: id, email: 'kim@example.com', role: 'viewer' });
  await verify(kim);
  await kim.call('acceptInvite', { businessId: id, inviteId });
  expect(await outcome(kim.call('leaveBusiness', { businessId: id }).then(() => kim.call('acceptInvite', { businessId: id, inviteId })))).toBe('ok');
  // Kim left, so the invitation (used) doesn't let them back in: invited again.
  const second = await lee.call<{ inviteId: string }>('inviteMember', { businessId: id, email: 'kim@example.com', role: 'viewer' });
  await kim.call('acceptInvite', { businessId: id, inviteId: second.inviteId });

  // Not while a migration's old copy of it is still under Lee: once it's Kim's, nothing would delete it, and it
  // would come back as Lee's own money when Lee leaves.
  const oldCopy = (ctx: { firestore(): unknown }) => doc(ctx.firestore() as unknown as Firestore, `users/${lee.uid}/accounts/old-studio`);
  await env.withSecurityRulesDisabled((ctx) => setDoc(oldCopy(ctx), { name: 'Studio Visa', businessId: id }));
  expect(await outcome(lee.call('transferOwnership', { businessId: id, uid: kim.uid }))).toBe('functions/failed-precondition');
  await env.withSecurityRulesDisabled((ctx) => deleteDoc(oldCopy(ctx)));

  // Not while money on its accounts is filed as Lee's own or another business's, whole or in part: it would become
  // Kim's. Rows filed to it, or following their account, don't count; each one counts once.
  const row = (ctx: { firestore(): unknown }, rowId: string) => doc(ctx.firestore() as unknown as Firestore, `businesses/${id}/transactions/${rowId}`);
  const part = (amountCents: number, businessId?: string | null) => ({ amountCents, categoryId: null, ...(businessId !== undefined && { businessId }) });
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(row(ctx, 'paper'), tx);
    await setDoc(row(ctx, 'ink'), { ...tx, businessId: id, splits: [part(-60), part(-40, id)] });
    await setDoc(row(ctx, 'rent'), { ...tx, businessId: null, splits: [part(-60), part(-40, null)] });
    await setDoc(row(ctx, 'gift'), { ...tx, businessId: 'other-business' });
    await setDoc(row(ctx, 'lunch'), { ...tx, splits: [part(-60), part(-40, null)] });
  });
  const refused = await lee.call('transferOwnership', { businessId: id, uid: kim.uid }).then(
    () => null,
    (e: { code?: string; message?: string }) => e
  );
  expect(refused).toEqual(expect.objectContaining({ code: 'functions/failed-precondition', message: expect.stringMatching(/^3 transactions on Studio’s accounts are filed/) }));
  expect((await business(id)).ownerUid).toBe(lee.uid);
  await env.withSecurityRulesDisabled(async (ctx) => {
    await updateDoc(row(ctx, 'rent'), { businessId: id, splits: deleteField() });
    await updateDoc(row(ctx, 'gift'), { businessId: id });
    await updateDoc(row(ctx, 'lunch'), { splits: [part(-60), part(-40, id)] });
  });

  // Nor while money on Lee's other businesses' accounts is filed to it, whole or in part: it would stay there, where
  // Kim can't see it. Lee's personal rows filed to it are mirrored, and stay Lee's: they don't count.
  const { id: shop } = await lee.call<{ id: string }>('createBusiness', { name: 'Shop' });
  const shopRow = (ctx: { firestore(): unknown }, rowId: string) => doc(ctx.firestore() as unknown as Firestore, `businesses/${shop}/transactions/${rowId}`);
  const own = (ctx: { firestore(): unknown }, rowId: string) => doc(ctx.firestore() as unknown as Firestore, `users/${lee.uid}/transactions/${rowId}`);
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(shopRow(ctx, 'frames'), { ...tx, accountId: 'shop-chq', businessId: id });
    await setDoc(shopRow(ctx, 'glue'), { ...tx, accountId: 'shop-chq', splits: [part(-60), part(-40, id)] });
    await setDoc(shopRow(ctx, 'tape'), { ...tx, accountId: 'shop-chq', splits: [part(-60), part(-40, shop)] });
    await setDoc(own(ctx, 'pens'), { ...tx, accountId: 'visa', businessId: id });
  });
  const refusal = () =>
    lee.call('transferOwnership', { businessId: id, uid: kim.uid }).then(
      () => null,
      (e: { code?: string; message?: string }) => e
    );
  expect(await refusal()).toEqual(expect.objectContaining({ code: 'functions/failed-precondition', message: expect.stringMatching(/^2 transactions on your other businesses’ accounts are filed/) }));
  await env.withSecurityRulesDisabled(async (ctx) => {
    await updateDoc(shopRow(ctx, 'frames'), { businessId: shop });
    await updateDoc(shopRow(ctx, 'glue'), { splits: [part(-60), part(-40)] });
  });

  // Nor while a transfer links it with Lee's own accounts or another of Lee's businesses: Kim couldn't read the other
  // side, and Kim's app would unlink it as gone. An unlinked side, and a link inside the business whose side still
  // says null (its partner re-filed since), don't count.
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(row(ctx, 'draw'), { ...tx, transferId: 'pay', transferOwner: null });
    await setDoc(own(ctx, 'pay'), { ...tx, accountId: 'chq', amountCents: 100, transferId: 'draw', transferOwner: id });
    await setDoc(row(ctx, 'float'), { ...tx, transferId: 'till', transferOwner: shop });
    await setDoc(shopRow(ctx, 'till'), { ...tx, accountId: 'shop-chq', amountCents: 100, transferId: 'float', transferOwner: id });
    await setDoc(row(ctx, 'freed'), { ...tx, transferId: null, transferOwner: null });
    await setDoc(row(ctx, 'out'), { ...tx, transferId: 'in', transferOwner: null });
    await setDoc(row(ctx, 'in'), { ...tx, amountCents: 100, transferId: 'out' });
  });
  expect(await refusal()).toEqual(expect.objectContaining({ code: 'functions/failed-precondition', message: expect.stringMatching(/^2 transfers link Studio’s accounts with your own accounts/) }));
  expect((await business(id)).ownerUid).toBe(lee.uid);
  await env.withSecurityRulesDisabled(async (ctx) => {
    for (const r of [row(ctx, 'draw'), row(ctx, 'float')]) await updateDoc(r, { transferId: null, transferOwner: null });
  });

  // Lee's invoicing platform posts into it with Lee's secret.
  const secret = (ctx: { firestore(): unknown }) => doc(ctx.firestore() as unknown as Firestore, `businesses/${id}/secrets/webhook`);
  await setDoc(doc(lee.db, `businesses/${id}/secrets/webhook`), { secret: 'a'.repeat(64), createdAt: 1 });
  await updateDoc(doc(lee.db, `businesses/${id}`), { webhookSecretAt: 1 });

  await lee.call('transferOwnership', { businessId: id, uid: kim.uid });
  const after = await business(id);
  expect(after).toEqual(expect.objectContaining({ ownerUid: kim.uid, ownerName: 'Kim', ownerNames: ['Kim', 'Kimberly Ho'], hst: null }));
  // Lee's secret goes with it: once Lee leaves, Lee's platform mustn't keep posting into Kim's business.
  expect(after.webhookSecretAt).toBeUndefined();
  await env.withSecurityRulesDisabled(async (ctx) => expect((await getDoc(secret(ctx))).exists()).toBe(false));
  expect(after.members[kim.uid].role).toBe('owner');
  expect(after.members[lee.uid].role).toBe('editor');
  // The new owner runs it now; the old one can't, and the owner can't leave.
  expect(await outcome(lee.call('removeMember', { businessId: id, uid: kim.uid }))).toBe('functions/permission-denied');
  expect(await outcome(kim.call('leaveBusiness', { businessId: id }))).toBe('functions/failed-precondition');
  expect(await readable(updateDoc(doc(kim.db, `businesses/${id}`), { name: 'Kim’s Studio' }))).toBe(true);
  expect(await readable(updateDoc(doc(lee.db, `businesses/${id}`), { name: 'Lee’s again' }))).toBe(false);
  await kim.call('removeMember', { businessId: id, uid: lee.uid });
  expect((await business(id)).memberUids).toEqual([kim.uid]);
});

it('lets an invitation only bring someone in: never change a member’s role, or bring back someone removed', async () => {
  const joe = await person('joe', 'joe@example.com');
  await setDoc(doc(joe.db, `users/${joe.uid}`), { displayName: 'Joe', layout: 2 });
  const { id } = await joe.call<{ id: string }>('createBusiness', { name: 'Garage' });
  const eve = await person('eve', 'eve@example.com');
  await setDoc(doc(eve.db, `users/${eve.uid}`), { displayName: 'Eve', layout: 2 });
  await verify(eve);

  // Two calls at once make one invitation.
  const both = await Promise.all([0, 1].map(() => joe.call<{ inviteId: string }>('inviteMember', { businessId: id, email: 'eve@example.com', role: 'editor' })));
  expect(both[1].inviteId).toBe(both[0].inviteId);
  // A second one still waiting for the address all the same (one that got past that, or made before it).
  const invite = (ctx: { firestore(): unknown }, inviteId: string) => doc(ctx.firestore() as unknown as Firestore, `businesses/${id}/invites/${inviteId}`);
  const stray = (inviteId: string, role: string) =>
    env.withSecurityRulesDisabled((ctx) =>
      setDoc(invite(ctx, inviteId), { email: 'eve@example.com', role, businessName: 'Garage', invitedBy: joe.uid, invitedByName: 'Joe', expiresAt: Date.now() + 86400000, createdAt: 1, status: 'pending' })
    );
  const statusOf = async (inviteId: string) => {
    let status: unknown;
    await env.withSecurityRulesDisabled(async (ctx) => {
      status = (await getDoc(invite(ctx, inviteId))).get('status');
    });
    return status;
  };
  await stray('second', 'editor');

  // Accepting one uses the other up.
  await eve.call('acceptInvite', { businessId: id, inviteId: both[0].inviteId });
  expect(await statusOf('second')).toBe('accepted');
  await joe.call('setMemberRole', { businessId: id, uid: eve.uid, role: 'viewer' });
  expect(await eve.call('acceptInvite', { businessId: id, inviteId: 'second' })).toEqual({ businessId: id, businessName: 'Garage', role: 'viewer' });
  expect((await business(id)).members[eve.uid].role).toBe('viewer');

  // One still waiting doesn't change the role the owner gave them.
  await stray('third', 'editor');
  expect(await eve.call('acceptInvite', { businessId: id, inviteId: 'third' })).toEqual({ businessId: id, businessName: 'Garage', role: 'viewer' });
  expect((await business(id)).members[eve.uid].role).toBe('viewer');

  // Removed, the ones waiting are withdrawn with them.
  await stray('fourth', 'editor');
  await joe.call('removeMember', { businessId: id, uid: eve.uid });
  expect(await statusOf('fourth')).toBe('revoked');
  expect(await outcome(eve.call('acceptInvite', { businessId: id, inviteId: 'fourth' }))).toBe('functions/failed-precondition');
  for (const used of [both[0].inviteId, 'second', 'third']) expect(await outcome(eve.call('acceptInvite', { businessId: id, inviteId: used }))).toBe('ok');
  expect((await business(id)).memberUids).toEqual([joe.uid]);
});

it('rolls back only once no one else is in the owner’s businesses or invited to them', async () => {
  const ola = await person('ola', 'ola@example.com');
  await setDoc(doc(ola.db, `users/${ola.uid}`), { displayName: 'Ola', layout: 2 });
  const { id } = await ola.call<{ id: string }>('createBusiness', { name: 'Shop' });
  const max = await person('max', 'max@example.com');
  await setDoc(doc(max.db, `users/${max.uid}`), { displayName: 'Max', layout: 2 });
  const status = async () => [(await business(id)).status, (await getDoc(doc(ola.db, `users/${ola.uid}`))).get('layout')];

  // Invited, then a member: refused, and nothing changed (they'd lose the business without being told).
  const { inviteId } = await ola.call<{ inviteId: string }>('inviteMember', { businessId: id, email: 'max@example.com', role: 'viewer' });
  expect(await outcome(ola.call('rollbackSharedBusinesses', {}))).toBe('functions/failed-precondition');
  expect(await status()).toEqual(['active', 2]);
  await verify(max);
  await max.call('acceptInvite', { businessId: id, inviteId });
  expect(await outcome(ola.call('rollbackSharedBusinesses', {}))).toBe('functions/failed-precondition');
  expect(await status()).toEqual(['active', 2]);

  // Removed, with only an expired invitation left: it rolls back.
  await ola.call('removeMember', { businessId: id, uid: max.uid });
  const again = await ola.call<{ inviteId: string }>('inviteMember', { businessId: id, email: 'max@example.com', role: 'viewer' });
  await env.withSecurityRulesDisabled((ctx) => updateDoc(doc(ctx.firestore() as unknown as Firestore, `businesses/${id}/invites/${again.inviteId}`), { expiresAt: Date.now() - 1 }));
  expect(await outcome(ola.call('rollbackSharedBusinesses', {}))).toBe('ok');
  expect(await status()).toEqual(['rolledBack', 1]);
});

it('doesn’t roll back someone still in another person’s business', async () => {
  const una = await person('una', 'una@example.com');
  await setDoc(doc(una.db, `users/${una.uid}`), { displayName: 'Una', layout: 2 });
  const { id } = await una.call<{ id: string }>('createBusiness', { name: 'Cafe' });
  const vic = await person('vic', 'vic@example.com');
  await setDoc(doc(vic.db, `users/${vic.uid}`), { displayName: 'Vic', layout: 2 });
  const own = await vic.call<{ id: string }>('createBusiness', { name: 'Studio' });
  const layout = async () => (await getDoc(doc(vic.db, `users/${vic.uid}`))).get('layout');

  // No one else is in Vic's own business, but rolled back, Cafe would vanish from his app: refused, nothing changed.
  const { inviteId } = await una.call<{ inviteId: string }>('inviteMember', { businessId: id, email: 'vic@example.com', role: 'editor' });
  await verify(vic);
  await vic.call('acceptInvite', { businessId: id, inviteId });
  expect(await outcome(vic.call('rollbackSharedBusinesses', {}))).toBe('functions/failed-precondition');
  expect([(await business(own.id)).status, await layout()]).toEqual(['active', 2]);

  // Once he's left it, it rolls back.
  await vic.call('leaveBusiness', { businessId: id });
  expect(await outcome(vic.call('rollbackSharedBusinesses', {}))).toBe('ok');
  expect([(await business(own.id)).status, await layout()]).toEqual(['rolledBack', 1]);
});

it('takes someone who deletes their account out of the businesses shared with them, which stay their owners’', async () => {
  const ann = await person('ann', 'ann@example.com');
  await setDoc(doc(ann.db, `users/${ann.uid}`), { displayName: 'Ann', layout: 2 });
  const { id } = await ann.call<{ id: string }>('createBusiness', { name: 'Bakery' });
  const ben = await person('ben', 'ben@example.com');
  await setDoc(doc(ben.db, `users/${ben.uid}`), { displayName: 'Ben', layout: 2 });
  const { inviteId } = await ann.call<{ inviteId: string }>('inviteMember', { businessId: id, email: 'ben@example.com', role: 'viewer' });
  await verify(ben);
  await ben.call('acceptInvite', { businessId: id, inviteId });
  expect((await business(id)).memberUids).toEqual([ann.uid, ben.uid]);

  await ben.call('deleteMyData', {});
  const after = await business(id);
  expect(after.memberUids).toEqual([ann.uid]);
  expect(Object.keys(after.members)).toEqual([ann.uid]);
  expect(after.ownerUid).toBe(ann.uid);
});
