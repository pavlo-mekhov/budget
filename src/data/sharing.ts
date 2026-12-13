import type { FirebaseApp } from 'firebase/app';
import { collection, collectionGroup, doc, getDoc, onSnapshot, query, updateDoc, where, writeBatch, type DocumentSnapshot, type Firestore } from 'firebase/firestore';

import type { BusinessDoc, Invite } from '@/lib/types';
import { rejectedWriteMessage } from '@/lib/write-errors';

import { loadFunctions } from './firebase-lazy';
import type { WriteNotices } from './firestore-store';
import type { LegacyResult, MigrationStatus, MirrorSync, SharingStore } from './store';

/** Where the Cloud Functions run (functions/src/index.ts), next to the database. */
const FUNCTIONS_REGION = 'northamerica-northeast2';

/** The migration copies every row the user has; a big history takes minutes. Longer than the function's own limit. */
const MIGRATION_TIMEOUT_MS = 545_000;
/** Moving an account copies its rows and receipts; deleting a business moves all of its accounts. */
const MOVE_TIMEOUT_MS = 545_000;
/** The member calls read and write a document or two. */
const MEMBER_TIMEOUT_MS = 60_000;
const MEMBER_FALLBACK = 'Couldn’t reach the server. Check your connection and try again.';

/** An invitation as stored, with its ID and its business's (the document's parent's parent). */
function inviteOf(d: DocumentSnapshot): Invite {
  return { ...(d.data() as Omit<Invite, 'id' | 'businessId'>), id: d.id, businessId: d.ref.parent.parent?.id ?? '' };
}

/** A callable's error as a sentence: the functions word theirs for the user (HttpsError's message). */
export function callableMessage(e: unknown, fallback: string): string {
  const code = (e as { code?: string })?.code ?? '';
  if (code === 'functions/unavailable' || code === 'functions/deadline-exceeded' || code === 'functions/internal') return fallback;
  return e instanceof Error && e.message ? e.message : fallback;
}

/**
 * The shared-business calls against Firestore and the Cloud Functions. Creating and deleting a business, moving an
 * account between spaces and the migration change who can see what, so only the functions do them; the owner's
 * settings on a business are a plain write the rules check.
 */
export function createFirestoreSharing(db: Firestore, uid: string, notices: WriteNotices = {}, app?: FirebaseApp): SharingStore {
  const call = async <T>(name: string, data: object, timeout: number, fallback: string): Promise<T> => {
    if (!app) throw new Error('This needs a signed-in account.');
    try {
      const { getFunctions, httpsCallable } = await loadFunctions();
      const { data: result } = await httpsCallable(getFunctions(app, FUNCTIONS_REGION), name, { timeout })(data);
      return result as T;
    } catch (e) {
      throw new Error(callableMessage(e, fallback));
    }
  };

  return {
    watchBusinesses(cb) {
      // The rules let a user list only the businesses they're a member of, so the query must say so.
      return onSnapshot(
        query(collection(db, 'businesses'), where('memberUids', 'array-contains', uid)),
        (s) => cb(s.docs.map((d) => ({ ...(d.data() as Omit<BusinessDoc, 'id'>), id: d.id }))),
        (e) => {
          console.error('Watching businesses failed', e);
          cb([]);
        }
      );
    },

    async createBusiness(name, categories) {
      const { id } = await call<{ id: string }>('createBusiness', { name }, 60_000, 'Couldn’t add the business. Check your connection and try again.');
      // The owner writes its categories (the rules allow only them): the functions don't carry the app's defaults.
      const batch = writeBatch(db);
      for (const { id: categoryId, ...data } of categories) batch.set(doc(db, 'businesses', id, 'categories', categoryId), Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)));
      await batch.commit();
      return id;
    },

    async updateBusiness(id, patch) {
      const data = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      // updateDoc: a business deleted meanwhile stays deleted. Resolves at once, like the stores' background writes.
      updateDoc(doc(db, 'businesses', id), data).catch((e) => {
        console.error('Write failed', e);
        const message = rejectedWriteMessage(e, 'save the business');
        if (message) notices.onRejected?.(message);
      });
    },

    async deleteBusiness(id) {
      await call('deleteBusiness', { businessId: id }, MOVE_TIMEOUT_MS, 'Couldn’t delete the business. Check your connection and try again.');
    },

    async moveAccount(accountId, from, to) {
      await call('moveAccount', { accountId, from, to }, MOVE_TIMEOUT_MS, 'Couldn’t move the account. Check your connection and try again.');
    },

    async migrate() {
      return call<MigrationStatus>('migrateToSharedBusinesses', {}, MIGRATION_TIMEOUT_MS, 'The move to shared businesses didn’t finish. Nothing was lost: try again.');
    },
    cleanupLegacy: () => call<LegacyResult>('cleanupLegacyBusinessData', {}, MIGRATION_TIMEOUT_MS, 'Couldn’t clear the old copies. Check your connection and try again.'),
    rollback: () => call<LegacyResult>('rollbackSharedBusinesses', {}, MIGRATION_TIMEOUT_MS, 'The move back didn’t finish. Check your connection and try again.'),

    watchInvites(businessId, cb) {
      return onSnapshot(
        collection(db, 'businesses', businessId, 'invites'),
        (s) => cb(s.docs.map(inviteOf)),
        (e) => {
          console.error('Watching invitations failed', e);
          cb([]);
        }
      );
    },

    watchMyInvites(email, cb) {
      // The rules show an invitation only to its own address, so the query must ask for exactly that.
      return onSnapshot(
        query(collectionGroup(db, 'invites'), where('email', '==', email.trim().toLowerCase())),
        (s) => cb(s.docs.map(inviteOf)),
        (e) => {
          console.error('Watching your invitations failed', e);
          cb([]);
        }
      );
    },

    async getInvite(businessId, inviteId) {
      try {
        const d = await getDoc(doc(db, 'businesses', businessId, 'invites', inviteId));
        return d.exists() ? inviteOf(d) : null;
      } catch (e) {
        // Not the user's to see (another address, or not confirmed yet): as if there were none.
        console.error('Reading the invitation failed', e);
        return null;
      }
    },

    inviteMember: (businessId, email, role) => call('inviteMember', { businessId, email, role }, MEMBER_TIMEOUT_MS, MEMBER_FALLBACK),
    async revokeInvite(businessId, inviteId) {
      await call('revokeInvite', { businessId, inviteId }, MEMBER_TIMEOUT_MS, MEMBER_FALLBACK);
    },
    acceptInvite: (businessId, inviteId) => call('acceptInvite', { businessId, inviteId }, MEMBER_TIMEOUT_MS, MEMBER_FALLBACK),
    async removeMember(businessId, memberUid) {
      await call('removeMember', { businessId, uid: memberUid }, MEMBER_TIMEOUT_MS, MEMBER_FALLBACK);
    },
    async setMemberRole(businessId, memberUid, role) {
      await call('setMemberRole', { businessId, uid: memberUid, role }, MEMBER_TIMEOUT_MS, MEMBER_FALLBACK);
    },
    async leaveBusiness(businessId) {
      await call('leaveBusiness', { businessId }, MEMBER_TIMEOUT_MS, MEMBER_FALLBACK);
    },
    async transferOwnership(businessId, memberUid) {
      await call('transferOwnership', { businessId, uid: memberUid }, MEMBER_TIMEOUT_MS, MEMBER_FALLBACK);
    },
    async syncMirrors() {
      return call<MirrorSync>('syncMirrors', {}, MIGRATION_TIMEOUT_MS, 'Couldn’t bring the businesses up to date. Check your connection and try again.');
    },

    watchMigration(cb) {
      return onSnapshot(
        doc(db, 'users', uid, 'meta', 'migration'),
        (s) => cb(s.exists() ? (s.data() as MigrationStatus) : null),
        (e) => {
          console.error('Watching the migration failed', e);
          cb(null);
        }
      );
    },
  };
}
