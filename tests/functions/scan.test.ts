/**
 * scanReceipts' gatekeeping, end to end on the emulators (`npm run test:functions`): who may scan, what it takes, and
 * which scans it claims. None of these reach the model: every case is turned away, or claims nothing, first. Nothing
 * here clears the emulators, as members.test.ts may be running beside it.
 */
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';
import { doc, setDoc } from 'firebase/firestore';
import { connectFunctionsEmulator, getFunctions, httpsCallable } from 'firebase/functions';

const PROJECT = 'demo-budget';
const REGION = 'northamerica-northeast2';

let env: RulesTestEnvironment;
const apps: FirebaseApp[] = [];
let hosts: Record<'auth' | 'firestore' | 'functions', { host: string; port: number }>;

beforeAll(async () => {
  const hub = process.env.FIREBASE_EMULATOR_HUB;
  if (!hub) throw new Error('Run with `npm run test:functions` (the emulators must be running).');
  const all = (await (await fetch(`http://${hub}/emulators`)).json()) as Record<string, { host: string; port: number }>;
  const at = (name: string) => ({ host: all[name].host === '::1' || all[name].host === '0.0.0.0' ? '127.0.0.1' : all[name].host, port: all[name].port });
  hosts = { auth: at('auth'), firestore: at('firestore'), functions: at('functions') };
  env = await initializeTestEnvironment({ projectId: PROJECT, firestore: { host: hosts.firestore.host, port: hosts.firestore.port } });
});

afterAll(async () => {
  await Promise.all(apps.map((a) => deleteApp(a)));
  await env?.cleanup();
});

/** A signed-up user who calls scanReceipts. */
async function user(name: string) {
  const app = initializeApp({ projectId: PROJECT, apiKey: 'demo-key', appId: 'demo-app' }, name);
  apps.push(app);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${hosts.auth.host}:${hosts.auth.port}`, { disableWarnings: true });
  const functions = getFunctions(app, REGION);
  connectFunctionsEmulator(functions, hosts.functions.host, hosts.functions.port);
  const { user: u } = await createUserWithEmailAndPassword(auth, `${name}-${Date.now()}@example.com`, 'correct horse battery');
  return { uid: u.uid, scan: (data: object) => httpsCallable(functions, 'scanReceipts')(data) };
}

const seed = (path: string, data: object) => env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), path), data));
const HASH = 'a'.repeat(64);

it('turns away anyone not signed in, or not on the receipt readers list', async () => {
  const stranger = await user('stranger');
  await expect(stranger.scan({ scanIds: [HASH] })).rejects.toMatchObject({ code: 'functions/permission-denied' });
});

it('refuses scans that aren’t file hashes, unknown models, and more than one scan live', async () => {
  const reader = await user('reader');
  await seed(`receiptReaders/${reader.uid}`, {});
  await expect(reader.scan({ scanIds: ['not-a-hash'] })).rejects.toMatchObject({ code: 'functions/invalid-argument' });
  await expect(reader.scan({ scanIds: [HASH], model: 'opus' })).rejects.toMatchObject({ code: 'functions/invalid-argument' });
  await expect(reader.scan({ scanIds: [HASH, 'b'.repeat(64)], mode: 'live' })).rejects.toMatchObject({ code: 'functions/invalid-argument' });
  await expect(reader.scan({ scanIds: [HASH], mode: 'later' })).rejects.toMatchObject({ code: 'functions/invalid-argument' });
});

it('claims nothing that isn’t the caller’s own uploaded scan, or that is being read', async () => {
  const reader = await user('owner');
  await seed(`receiptReaders/${reader.uid}`, {});
  // A scan whose file is someone else's, and one already being read.
  await seed(`users/${reader.uid}/receiptScans/${'c'.repeat(64)}`, { path: `users/someone/receiptScans/${'c'.repeat(64)}`, contentType: 'image/jpeg', status: 'uploaded' });
  await seed(`users/${reader.uid}/receiptScans/${'d'.repeat(64)}`, { path: `users/${reader.uid}/receiptScans/${'d'.repeat(64)}`, contentType: 'image/jpeg', status: 'reading', claimedAt: Date.now() });
  for (const id of [HASH, 'c'.repeat(64), 'd'.repeat(64)]) {
    const { data } = await reader.scan({ scanIds: [id], mode: 'live' });
    expect(data).toEqual({ results: [], skipped: [id] });
  }
});
