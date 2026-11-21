import {
  createUserWithEmailAndPassword,
  EmailAuthProvider,
  GoogleAuthProvider,
  onAuthStateChanged,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut as firebaseSignOut,
  updateProfile,
  type User,
} from 'firebase/auth';
import { waitForPendingWrites } from 'firebase/firestore';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type PropsWithChildren } from 'react';
import { Alert, Platform } from 'react-native';

import { useConfirm } from '@/components/confirm';
import { SaveErrorBanner } from '@/components/save-error';

import { buildDemoData } from './demo-data';
import { clearCacheAndReload, clearCacheAtStart, getFirebase, isFirebaseConfigured } from './firebase';
import { createFirestoreRoot } from './firestore-store';
import { createMemoryGroups } from './memory-groups';
import { clearDemoData, createMemoryRoot } from './memory-store';
import type { FinanceRoot } from './store';

export interface AppUser {
  uid: string;
  email: string | null;
  /**
   * The email address is confirmed (always, for Google; after the emailed link, for a password account) as the ID
   * token says: its email_verified claim is what firestore.rules and acceptInvite read, and the token can lag the
   * account (tokenVerified).
   */
  emailVerified: boolean;
  /** The account says the address is confirmed and the token is being checked, or a new one fetched (tokenVerified). */
  verifying?: boolean;
  displayName: string;
  /** Right after sign-up, in that tab: the name typed there, which first-time setup must keep. */
  typedName?: string;
}

type AuthStatus = 'loading' | 'signedOut' | 'signedIn';

interface AuthContextValue {
  status: AuthStatus;
  user: AppUser | null;
  mode: 'firebase' | 'demo' | null;
  /** The signed-in user's spaces and the shared-business calls; FinanceProvider merges them into one store. */
  root: FinanceRoot | null;
  firebaseReady: boolean;
  /**
   * The signed-in user's email, and whether it's confirmed (as the ID token says): an invitation to a business is
   * only for a confirmed address. `verifying`: the account says it is, and the token is being brought up to date.
   */
  email: string | null;
  emailVerified: boolean;
  verifying: boolean;
  /** Emails the link that confirms the address (a password account's: Google's is confirmed already). */
  sendVerification(): Promise<void>;
  /**
   * After the link was opened (in another tab, or on another device): reloads the user and, once it's confirmed,
   * gets a new ID token, so the server sees the address as confirmed. Resolves with whether it now is.
   */
  refreshToken(): Promise<boolean>;
  signInWithEmail(email: string, password: string): Promise<void>;
  signUpWithEmail(name: string, email: string, password: string): Promise<void>;
  signInWithGoogle(): Promise<void>;
  resetPassword(email: string): Promise<void>;
  enterDemo(): void;
  signOut(): Promise<void>;
  /**
   * How deleteMyData has the user sign in again: with their password, or Google's popup. Null in the demo, which
   * needs neither.
   */
  reauthWith: 'password' | 'google' | null;
  /**
   * Delete the account and everything stored for it, then sign out; in the demo, clear its data and exit. Signs in
   * again first (with `password`, or Google's popup), as the function asks for a recent sign-in. Can't be undone.
   */
  deleteMyData(password: string): Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const DEMO_FLAG = 'budget-demo-mode';
const DEMO_USER: AppUser = { uid: 'demo', email: null, emailVerified: false, displayName: 'Demo' };

/** The user as the app sees it; a confirmed address counts once its token says so too (tokenVerified, run after). */
function toAppUser(u: User): AppUser {
  return { uid: u.uid, email: u.email, emailVerified: false, verifying: u.emailVerified, displayName: u.displayName ?? u.email?.split('@')[0] ?? '' };
}

/**
 * Whether the user's ID token says their address is confirmed, getting a new token when the account says so and the
 * one held doesn't. Firebase reloads the account as the app starts, so once the emailed link was opened elsewhere the
 * account says confirmed while the token kept from before still says not, until it expires (up to an hour): the rules
 * would hide the invitation and acceptInvite refuse it, with nothing on screen to set it right.
 */
export async function tokenVerified(u: Pick<User, 'emailVerified' | 'getIdTokenResult'>): Promise<boolean> {
  if (!u.emailVerified) return false;
  if ((await u.getIdTokenResult()).claims.email_verified === true) return true;
  return (await u.getIdTokenResult(true)).claims.email_verified === true;
}

function readDemoFlag() {
  try {
    return globalThis.localStorage?.getItem(DEMO_FLAG) === '1';
  } catch {
    return false;
  }
}

function writeDemoFlag(on: boolean) {
  try {
    if (on) globalThis.localStorage?.setItem(DEMO_FLAG, '1');
    else globalThis.localStorage?.removeItem(DEMO_FLAG);
  } catch {
    // ignore
  }
}

/** Turn Firebase's error codes into something a person can act on. */
export function authErrorMessage(error: unknown): string {
  const code = (error as { code?: string })?.code ?? '';
  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'That email and password don’t match an account.';
    case 'auth/email-already-in-use':
      return 'An account with that email already exists. Try signing in.';
    case 'auth/weak-password':
      return 'Use at least 8 characters for your password.';
    case 'auth/invalid-email':
      return 'That email address doesn’t look right.';
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return 'Google sign-in was closed before it finished.';
    case 'auth/user-mismatch':
      return 'That’s another Google account, not the one you’re signed in with.';
    case 'auth/operation-not-allowed':
      return 'This sign-in method isn’t enabled in your Firebase project yet (Authentication → Sign-in method).';
    case 'auth/too-many-requests':
      return 'Too many attempts. Wait a minute and try again.';
    case 'auth/network-request-failed':
      return 'Couldn’t reach the server. Check your connection.';
    default:
      return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
  }
}

export function AuthProvider({ children }: PropsWithChildren) {
  const [demo, setDemo] = useState(readDemoFlag);
  const [firebaseUser, setFirebaseUser] = useState<AppUser | null>(null);
  const [firebaseLoading, setFirebaseLoading] = useState(isFirebaseConfigured);
  // Sign-up creates the user before its name is saved. Holding the new user
  // back until then means first-time setup stores the real name, not the email.
  const signingUp = useRef(false);
  const [confirmDialog, confirm] = useConfirm();
  // Web: the latest write the server turned down (SaveErrorBanner).
  const [rejected, setRejected] = useState<string | null>(null);

  useEffect(() => {
    if (!isFirebaseConfigured) return;
    const { auth } = getFirebase();
    let signedIn: boolean | null = null; // null until the first state
    return onAuthStateChanged(auth, (u) => {
      // Signed out, here or in another tab: on web the cache still holds the user's data.
      if (!u && signedIn) clearCacheAndReload();
      // Signed out at start-up, maybe by Firebase dropping an invalid session: the cache may hold the last user's data.
      if (!u && signedIn === null) clearCacheAtStart();
      signedIn = !!u;
      if (u && signingUp.current) return;
      setFirebaseUser(u ? toAppUser(u) : null);
      setFirebaseLoading(false);
      if (!u?.emailVerified) return;
      // Unconfirmed where it can't be checked (offline): the join screen's "I've confirmed it" asks again.
      void tokenVerified(u)
        .catch(() => false)
        .then((verified) => setFirebaseUser((cur) => (cur && cur.uid === u.uid ? { ...cur, emailVerified: verified, verifying: false } : cur)));
    });
  }, []);

  const user = demo ? DEMO_USER : firebaseUser;
  const mode: AuthContextValue['mode'] = demo ? 'demo' : firebaseUser ? 'firebase' : null;
  const status: AuthStatus = demo ? 'signedIn' : firebaseLoading ? 'loading' : firebaseUser ? 'signedIn' : 'signedOut';

  const uid = user?.uid;
  const root = useMemo<FinanceRoot | null>(() => {
    if (!uid) return null;
    if (demo) return createMemoryRoot(() => buildDemoData(), uid, createMemoryGroups(uid));
    // Not once signed out: the writes then wait for this user to sign in again.
    const stillSignedIn = () => getFirebase().auth.currentUser?.uid === uid;
    // On iOS and Android, Firestore queues writes in memory only (the web keeps them in IndexedDB), so closing
    // the app before they sync loses them. Say so once they're held up. Alert, unlike useConfirm, shows over an open Sheet.
    const onUnsynced =
      Platform.OS === 'web'
        ? undefined
        : () => {
            if (!stillSignedIn()) return;
            Alert.alert(
              'Not synced yet',
              'Your changes are saved on this device but haven’t reached the server yet. They’ll sync when you’re back online. Keep the app open until then: closing it now will discard them.'
            );
          };
    // A write the server turned down, after the screen that made it had moved on. Alert does nothing on web: a banner there.
    const onRejected = (message: string) => {
      if (!stillSignedIn()) return;
      if (Platform.OS === 'web') setRejected(message);
      else Alert.alert('Not saved', message);
    };
    return createFirestoreRoot(getFirebase().db, uid, { onUnsynced, onRejected }, getFirebase().app);
  }, [uid, demo]);

  const signInWithEmail = useCallback(async (email: string, password: string) => {
    await signInWithEmailAndPassword(getFirebase().auth, email.trim(), password);
  }, []);

  const signUpWithEmail = useCallback(async (name: string, email: string, password: string) => {
    signingUp.current = true;
    let created: User | null = null;
    try {
      created = (await createUserWithEmailAndPassword(getFirebase().auth, email.trim(), password)).user;
      if (name.trim()) await updateProfile(created, { displayName: name.trim() });
    } finally {
      signingUp.current = false;
      // Sign in even if saving the name failed; the account exists either way.
      if (created) setFirebaseUser({ ...toAppUser(created), typedName: name.trim() || undefined });
    }
  }, []);

  const signInWithGoogle = useCallback(async () => {
    await signInWithPopup(getFirebase().auth, new GoogleAuthProvider());
  }, []);

  const resetPassword = useCallback(async (email: string) => {
    await sendPasswordResetEmail(getFirebase().auth, email.trim());
  }, []);

  const sendVerification = useCallback(async () => {
    const current = getFirebase().auth.currentUser;
    if (!current) throw new Error('Sign in first.');
    await sendEmailVerification(current);
  }, []);

  const refreshToken = useCallback(async () => {
    const current = getFirebase().auth.currentUser;
    if (!current) return false;
    await current.reload();
    // A new token carries email_verified, which the rules and acceptInvite read; Firestore picks it up too.
    const verified = current.emailVerified && (await current.getIdTokenResult(true)).claims.email_verified === true;
    // Kept: the name typed at sign-up, which first-time setup may not have stored yet.
    setFirebaseUser((u) => (u && u.uid === current.uid ? { ...u, emailVerified: verified, verifying: false } : u));
    return verified;
  }, []);

  const enterDemo = useCallback(() => {
    writeDemoFlag(true);
    setDemo(true);
  }, []);

  const signOut = useCallback(async () => {
    if (demo) {
      writeDemoFlag(false);
      clearDemoData();
      setDemo(false);
      return;
    }
    const { auth, db } = getFirebase();
    // Writes go out in the background, and signing out stops them: on web it deletes the cache that queues them,
    // and on iOS and Android they wait in memory for this user to sign in again, so closing the app loses them.
    // Give any still on their way a moment to land; if they don't (offline they never will), ask first.
    let synced = false;
    try {
      synced = await Promise.race([waitForPendingWrites(db).then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000))]);
    } catch {
      // Can't tell, so ask.
    }
    const ok =
      synced ||
      (await confirm({
        title: 'Sign out anyway?',
        message: 'Some changes haven’t synced yet. Signing out now will discard them.',
        confirmLabel: 'Sign out anyway',
        destructive: true,
      }));
    if (!ok) return;
    await firebaseSignOut(auth);
  }, [demo, confirm]);

  // Email and password where the account has one (it may have Google too); otherwise Google's popup.
  const reauthWith: AuthContextValue['reauthWith'] = useMemo(() => {
    if (demo || !firebaseUser) return null;
    const providers = getFirebase().auth.currentUser?.providerData.map((p) => p.providerId) ?? [];
    return providers.includes('password') || !providers.includes('google.com') ? 'password' : 'google';
  }, [demo, firebaseUser]);

  const deleteMyData = useCallback(
    async (password: string) => {
      if (!root) return;
      if (demo) {
        await root.personal.deleteMyData();
        writeDemoFlag(false);
        setDemo(false);
        return;
      }
      const { auth, db } = getFirebase();
      const current = auth.currentUser;
      if (!current) throw new Error('Sign in again, then try again.');
      if (reauthWith === 'google') await reauthenticateWithPopup(current, new GoogleAuthProvider());
      else await reauthenticateWithCredential(current, EmailAuthProvider.credential(current.email ?? '', password));
      // A write still on its way could land after the deletion and leave that much behind: give it a moment first.
      await Promise.race([waitForPendingWrites(db), new Promise((resolve) => setTimeout(resolve, 5000))]).catch(() => undefined);
      await root.personal.deleteMyData();
      // Straight out, without signOut's question about unsynced changes: there's nothing left to sync them to.
      await firebaseSignOut(auth);
    },
    [root, demo, reauthWith]
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      user,
      mode,
      root,
      firebaseReady: isFirebaseConfigured,
      email: user?.email ?? null,
      emailVerified: !!user?.emailVerified,
      verifying: !!user?.verifying,
      sendVerification,
      refreshToken,
      signInWithEmail,
      signUpWithEmail,
      signInWithGoogle,
      resetPassword,
      enterDemo,
      signOut,
      reauthWith,
      deleteMyData,
    }),
    [status, user, mode, root, sendVerification, refreshToken, signInWithEmail, signUpWithEmail, signInWithGoogle, resetPassword, enterDemo, signOut, reauthWith, deleteMyData]
  );

  return (
    <AuthContext.Provider value={value}>
      {children}
      {confirmDialog}
      <SaveErrorBanner message={rejected} onDismiss={() => setRejected(null)} />
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
