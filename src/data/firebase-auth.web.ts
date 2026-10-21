import type { FirebaseApp } from 'firebase/app';
import { getAuth, type Auth } from 'firebase/auth';

/** Web: getAuth keeps the signed-in user in IndexedDB. */
export function createAuth(app: FirebaseApp): Auth {
  return getAuth(app);
}
