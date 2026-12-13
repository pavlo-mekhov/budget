/**
 * Firestore as the person a connection belongs to. The connector never reads or writes their money with the Admin
 * SDK, which the security rules don't apply to: it signs in as them (a custom token, with the connection's ID as
 * the `connector` claim) with the same client SDK the app uses, so every read and write goes through
 * firestore.rules exactly as the app's own would. A connection can't see or change anything the app couldn't.
 *
 * Each connection's session is kept while this instance lives (signing in takes a few hundred milliseconds); the
 * SDK renews its ID token itself.
 */
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import { connectAuthEmulator, getAuth, signInWithCustomToken } from 'firebase/auth';
import { connectFirestoreEmulator, getFirestore, type Firestore } from 'firebase/firestore/lite';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';

/** The account behind a connection is gone or switched off: the connection can't be used. */
export class AccountUnavailableError extends Error {}

interface Session {
  app: FirebaseApp;
  db: Promise<Firestore>;
  at: number;
}

const sessions = new Map<string, Session>();
/** Sessions kept at once on one instance; the least recently used goes first. */
const MAX_SESSIONS = 50;
/** A session is started again after this long, so an account switched off since is noticed. */
const SESSION_MS = 30 * 60_000;

function projectId(): string {
  const id = process.env.GCLOUD_PROJECT ?? process.env.GCP_PROJECT ?? JSON.parse(process.env.FIREBASE_CONFIG ?? '{}').projectId;
  if (!id) throw new Error('No project ID in the environment.');
  return id;
}

async function start(uid: string, grantId: string, apiKey: string, name: string): Promise<Firestore> {
  const admin = getAdminAuth();
  // Before the token: signing in with a custom token for a deleted account would make a new, empty one. Only "no such
  // user" means it's gone: any other failure (an outage, a quota) is passed on, and the connection is kept.
  const user = await admin.getUser(uid).catch((e: unknown) => {
    if ((e as { code?: unknown } | null)?.code === 'auth/user-not-found') return null;
    throw e;
  });
  if (!user || user.disabled) throw new AccountUnavailableError('The account this connection belongs to is gone or switched off.');
  const token = await admin.createCustomToken(uid, { connector: grantId });

  const app = initializeApp({ apiKey, projectId: projectId() }, name);
  const auth = getAuth(app);
  const firestore = getFirestore(app);
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  if (authHost) connectAuthEmulator(auth, `http://${authHost}`, { disableWarnings: true });
  const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
  if (firestoreHost) {
    const [host, port] = firestoreHost.split(':');
    connectFirestoreEmulator(firestore, host, Number(port));
  }
  await signInWithCustomToken(auth, token);
  return firestore;
}

/** Firestore signed in as `uid`, for connection `grantId`. */
export function firestoreAs(uid: string, grantId: string, apiKey: string): Promise<Firestore> {
  const now = Date.now();
  const existing = sessions.get(grantId);
  if (existing && now - existing.at < SESSION_MS) {
    // Most recently used last, so the first in the map is the one to drop.
    sessions.delete(grantId);
    sessions.set(grantId, existing);
    return existing.db;
  }
  if (existing) drop(grantId);
  while (sessions.size >= MAX_SESSIONS) drop(sessions.keys().next().value as string);

  const name = `grant-${grantId}-${now}`;
  // The app is made inside start(); kept here once it's there, so drop() can delete it.
  const session: Session = { app: undefined as unknown as FirebaseApp, db: Promise.resolve(undefined as unknown as Firestore), at: now };
  session.db = start(uid, grantId, apiKey, name).then(
    (db) => {
      session.app = db.app;
      return db;
    },
    (e) => {
      sessions.delete(grantId);
      throw e;
    }
  );
  sessions.set(grantId, session);
  return session.db;
}

/** Ends a connection's session on this instance (it was revoked, or it's being started again). */
export function drop(grantId: string): void {
  const session = sessions.get(grantId);
  sessions.delete(grantId);
  if (session?.app) deleteApp(session.app).catch(() => undefined);
}
