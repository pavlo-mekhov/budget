/**
 * Firestore as the person a connection belongs to. The connector never reads or writes their money with the Admin
 * SDK, which the security rules don't apply to: it signs in as them with the same client SDK the app uses, so every
 * read and write goes through firestore.rules exactly as the app's own would. A connection can't see or change
 * anything the app couldn't. The custom token says it's a connection (the `connector` claim: its ID) and what it was
 * allowed (`connectorScopes`), and the rules hold it to that too: only transactions, written only with budget.write,
 * deleted only with budget.delete, whatever the tools' code does.
 *
 * Each connection's session is kept while this instance lives (signing in takes a few hundred milliseconds); the
 * SDK renews its ID token itself.
 */
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import { connectAuthEmulator, getAuth, signInWithCustomToken } from 'firebase/auth';
import { connectFirestoreEmulator, getFirestore, type Firestore } from 'firebase/firestore';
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

async function start(uid: string, grantId: string, scopes: readonly string[], apiKey: string, name: string): Promise<Firestore> {
  const admin = getAdminAuth();
  // Before the token: signing in with a custom token for a deleted account would make a new, empty one. Only "no such
  // user" means it's gone: any other failure (an outage, a quota) is passed on, and the connection is kept.
  const user = await admin.getUser(uid).catch((e: unknown) => {
    if ((e as { code?: unknown } | null)?.code === 'auth/user-not-found') return null;
    throw e;
  });
  if (!user || user.disabled) throw new AccountUnavailableError('The account this connection belongs to is gone or switched off.');
  const token = await admin.createCustomToken(uid, { connector: grantId, connectorScopes: [...scopes] });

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

/**
 * Firestore signed in as `uid`, for connection `grantId` with `scopes` (its access token's: a refresh may narrow them,
 * so a session is kept per connection and scopes).
 */
export function firestoreAs(uid: string, grantId: string, scopes: readonly string[], apiKey: string): Promise<Firestore> {
  const now = Date.now();
  const key = `${grantId} ${[...scopes].sort().join(' ')}`;
  const existing = sessions.get(key);
  if (existing && now - existing.at < SESSION_MS) {
    // Most recently used last, so the first in the map is the one to drop.
    sessions.delete(key);
    sessions.set(key, existing);
    return existing.db;
  }
  if (existing) dropSession(key);
  while (sessions.size >= MAX_SESSIONS) dropSession(sessions.keys().next().value as string);

  const name = `grant-${grantId}-${now}`;
  // The app is made inside start(); kept here once it's there, so drop() can delete it.
  const session: Session = { app: undefined as unknown as FirebaseApp, db: Promise.resolve(undefined as unknown as Firestore), at: now };
  session.db = start(uid, grantId, scopes, apiKey, name).then(
    (db) => {
      session.app = db.app;
      return db;
    },
    (e) => {
      sessions.delete(key);
      throw e;
    }
  );
  sessions.set(key, session);
  return session.db;
}

function dropSession(key: string): void {
  const session = sessions.get(key);
  sessions.delete(key);
  if (session?.app) deleteApp(session.app).catch(() => undefined);
}

/** Ends a connection's sessions on this instance (it was revoked). */
export function drop(grantId: string): void {
  for (const key of [...sessions.keys()]) if (key.startsWith(`${grantId} `)) dropSession(key);
}
