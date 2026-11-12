import { initializeApp, type FirebaseApp } from 'firebase/app';
import type { Auth } from 'firebase/auth';
import {
  clearIndexedDbPersistence,
  initializeFirestore,
  memoryLocalCache,
  persistentLocalCache,
  persistentMultipleTabManager,
  terminate,
  type Firestore,
} from 'firebase/firestore';
import { Platform } from 'react-native';

import { startAppCheck } from './app-check';
import { createAuth } from './firebase-auth';

// EXPO_PUBLIC_ variables are inlined at build time, so they must be read with
// static `process.env.X` access. These values identify the Firebase project and
// are safe to ship to the browser — security comes from firestore.rules.
const config = {
  apiKey: process.env.EXPO_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID,
  storageBucket: process.env.EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.EXPO_PUBLIC_FIREBASE_APP_ID,
};

export const isFirebaseConfigured = Boolean(config.apiKey && config.projectId && config.appId);

let services: { app: FirebaseApp; auth: Auth; db: Firestore } | null = null;

export function getFirebase() {
  if (!isFirebaseConfigured) throw new Error('Firebase is not configured. Copy .env.example to .env and fill it in.');
  if (!services) {
    const app = initializeApp(config);
    // Before the other services, so their first requests already carry a token. Off until the key is set.
    startAppCheck(app, process.env.EXPO_PUBLIC_APPCHECK_SITE_KEY);
    const auth = createAuth(app);
    const db = initializeFirestore(app, {
      localCache:
        Platform.OS === 'web'
          ? persistentLocalCache({ tabManager: persistentMultipleTabManager() })
          : memoryLocalCache(),
    });
    services = { app, auth, db };
  }
  return services;
}

/**
 * Web only: the persistent cache keeps the user's data in IndexedDB, where it would outlive the session.
 * Run once this tab sees the sign-out (its own or another tab's). Deletes the cache, then reloads, since
 * a terminated Firestore can't be used again and the reload starts a fresh one. Native caches in memory.
 */
export async function clearCacheAndReload() {
  if (Platform.OS !== 'web' || !services) return;
  const { db } = services;
  const cleared = terminate(db)
    .then(() => clearIndexedDbPersistence(db))
    .catch((e) => console.error('Couldn’t clear the offline cache', e));
  // The delete waits until every other tab has closed the database, which Firestore does when asked.
  // A tab that doesn't mustn't hold up the sign-out.
  await Promise.race([cleared, new Promise((resolve) => setTimeout(resolve, 3000))]);
  window.location.reload();
}

/**
 * Web only: run when this tab starts with nobody signed in. A session that ended with no tab open (password
 * reset, revoked tokens, disabled or deleted account) only shows as signed out at the next start, so
 * clearCacheAndReload never ran for it. Firestore hasn't started yet, and when sign-in starts it, it queues
 * behind this delete. A failure leaves the cache as it was rather than holding up the sign-in screen.
 */
export function clearCacheAtStart() {
  if (Platform.OS !== 'web' || !services) return;
  try {
    clearIndexedDbPersistence(services.db).catch((e) => console.error('Couldn’t clear the offline cache', e));
  } catch (e) {
    // Throws if Firestore has started.
    console.error('Couldn’t clear the offline cache', e);
  }
}
