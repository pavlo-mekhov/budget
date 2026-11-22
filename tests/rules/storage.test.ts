/**
 * storage.rules against the Storage emulator, with the Firestore one beside it for the receiptReaders check
 * (`npm run test:rules`).
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';

import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, setDoc } from 'firebase/firestore';
import { deleteObject, getBytes, listAll, ref, uploadBytes, type FirebaseStorage } from 'firebase/storage';

let env: RulesTestEnvironment;

const UID = 'alice';
const OTHER = 'mallory';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);

const receipt = (storage: FirebaseStorage, uid = UID, id = 'r1') => ref(storage, `users/${uid}/receipts/${id}`);

async function allowReceipts(uid: string) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), `receiptReaders/${uid}`), {});
  });
}

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-budget',
    firestore: { rules: readFileSync(resolve(__dirname, '../../firestore.rules'), 'utf8') },
    storage: { rules: readFileSync(resolve(__dirname, '../../storage.rules'), 'utf8') },
  });
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.clearStorage();
});

afterAll(async () => {
  await env.cleanup();
});

test('a receipt reader uploads a photo or a PDF of a receipt, then reads and deletes it', async () => {
  await allowReceipts(UID);
  const storage = env.authenticatedContext(UID).storage();
  await assertSucceeds(uploadBytes(receipt(storage), JPEG, { contentType: 'image/jpeg' }));
  await assertSucceeds(uploadBytes(receipt(storage, UID, 'r2'), JPEG, { contentType: 'application/pdf' }));
  await assertSucceeds(getBytes(receipt(storage)));
  await assertSucceeds(deleteObject(receipt(storage)));
});

test('without a receiptReaders document, nobody can upload (sign-up is open)', async () => {
  const storage = env.authenticatedContext(UID).storage();
  await assertFails(uploadBytes(receipt(storage), JPEG, { contentType: 'image/jpeg' }));
});

test('a receipt reader can’t upload another type of file', async () => {
  await allowReceipts(UID);
  const storage = env.authenticatedContext(UID).storage();
  await assertFails(uploadBytes(receipt(storage), JPEG, { contentType: 'text/html' }));
  await assertFails(uploadBytes(receipt(storage), JPEG, { contentType: 'image/heic' }));
  await assertSucceeds(uploadBytes(receipt(storage), JPEG, { contentType: 'image/png' }));
});

test('a receipt reader uploads a scan named by its hash; others can’t read it', async () => {
  await allowReceipts(UID);
  const id = 'c'.repeat(64);
  const storage = env.authenticatedContext(UID).storage();
  await assertSucceeds(uploadBytes(ref(storage, `users/${UID}/receiptScans/${id}`), JPEG, { contentType: 'image/jpeg' }));
  await assertSucceeds(getBytes(ref(storage, `users/${UID}/receiptScans/${id}`)));
  await assertFails(uploadBytes(ref(storage, `users/${UID}/receiptScans/not-a-hash`), JPEG, { contentType: 'image/jpeg' }));
  const other = env.authenticatedContext(OTHER).storage();
  await assertFails(getBytes(ref(other, `users/${UID}/receiptScans/${id}`)));
  await allowReceipts(OTHER);
  await assertFails(uploadBytes(ref(other, `users/${UID}/receiptScans/${'d'.repeat(64)}`), JPEG, { contentType: 'image/jpeg' }));
});

test('without a receiptReaders document, nobody can upload a scan', async () => {
  const storage = env.authenticatedContext(UID).storage();
  await assertFails(uploadBytes(ref(storage, `users/${UID}/receiptScans/${'c'.repeat(64)}`), JPEG, { contentType: 'image/jpeg' }));
});

test('a file over 10 MB is refused', async () => {
  await allowReceipts(UID);
  const storage = env.authenticatedContext(UID).storage();
  await assertFails(uploadBytes(receipt(storage), new Uint8Array(10 * 1024 * 1024), { contentType: 'image/jpeg' }));
});

test('nobody else reads, writes or deletes a user’s receipts, nor anything outside them', async () => {
  await allowReceipts(UID);
  await allowReceipts(OTHER);
  await assertSucceeds(uploadBytes(receipt(env.authenticatedContext(UID).storage()), JPEG, { contentType: 'image/jpeg' }));
  const other = env.authenticatedContext(OTHER).storage();
  await assertFails(getBytes(receipt(other)));
  await assertFails(deleteObject(receipt(other)));
  await assertFails(uploadBytes(receipt(other, UID, 'r2'), JPEG, { contentType: 'image/jpeg' }));
  await assertFails(getBytes(receipt(env.unauthenticatedContext().storage())));
  await assertFails(uploadBytes(ref(env.authenticatedContext(UID).storage(), `users/${UID}/other/x`), JPEG, { contentType: 'image/jpeg' }));
});

test('a shared group’s members add, read and delete its costs’ receipts; nobody else can', async () => {
  await allowReceipts(UID);
  await allowReceipts(OTHER);
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'groups/house'), { memberUids: [UID, 'roomie'] });
  });
  const groupReceipt = (storage: FirebaseStorage) => ref(storage, 'groups/house/receipts/e1');
  const mine = env.authenticatedContext(UID).storage();
  await assertSucceeds(uploadBytes(groupReceipt(mine), JPEG, { contentType: 'image/jpeg' }));
  await assertSucceeds(getBytes(groupReceipt(env.authenticatedContext('roomie').storage())));
  // A member not on the reader list reads but can't add; someone not in the group can't even read.
  await assertFails(uploadBytes(groupReceipt(env.authenticatedContext('roomie').storage()), JPEG, { contentType: 'image/jpeg' }));
  await assertFails(getBytes(groupReceipt(env.authenticatedContext(OTHER).storage())));
  await assertFails(uploadBytes(groupReceipt(env.authenticatedContext(OTHER).storage()), JPEG, { contentType: 'image/jpeg' }));
  await assertFails(uploadBytes(groupReceipt(mine), JPEG, { contentType: 'text/html' }));
  // Deleting the group lists every file in its folder, a deleted cost's too: its members can, nobody else.
  const folder = (storage: FirebaseStorage) => ref(storage, 'groups/house/receipts');
  expect((await assertSucceeds(listAll(folder(env.authenticatedContext('roomie').storage())))).items.map((i) => i.name)).toEqual(['e1']);
  await assertFails(listAll(folder(env.authenticatedContext(OTHER).storage())));
  await assertSucceeds(deleteObject(groupReceipt(mine)));
});
