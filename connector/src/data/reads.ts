/**
 * What the connector's tools read, signed in as the person (as-user.ts), so firestore.rules decide what's visible:
 * their own space (users/{uid}), the businesses they're a member of (businesses/{b}) and their shared groups
 * (groups/{g}). Shaped as the app's merged store shapes them (src/data/merged-store.ts), so the app's own
 * functions in src/lib give the same answers here as on its screens.
 *
 * Every read is from the server, or fails: the full SDK's getDocs answers from its cache, without an error, once it
 * thinks it's offline (one failed attempt to connect does it), and a session's cache holds next to nothing, so a
 * dropped connection would read as no money at all.
 */
import { collection, doc, getDocFromServer, getDocsFromServer, orderBy, query, where, type Firestore } from 'firebase/firestore';

import { legacyBusinesses } from '@/lib/business';
import type { Group, GroupExpense, Settlement } from '@/lib/groups';
import type { Account, BusinessAccess, BusinessDoc, Category, ImportBatch, Profile as StoredProfile, Transaction } from '@/lib/types';

export const PERSONAL = 'personal';

/** users/{uid} or businesses/{id}: the same collections under either. */
export const spaceBase = (uid: string, space: string) => (space === PERSONAL ? `users/${uid}` : `businesses/${space}`);

export interface Profile {
  name: string | null;
  monthlyIncomeCents: number | null;
  targets: { needs: number; wants: number; savings: number } | null;
  /**
   * Legacy mode (Profile.layout unset or 1, with businesses in the profile), as the app's FinanceProvider decides it:
   * the businesses (legacyBusinesses), all the person's own, whose accounts and money are under users/{uid} too.
   * Null on layout 2 (or with no businesses in the profile): each business is in its own space, businesses/{id}.
   */
  legacyBusinesses: BusinessAccess[] | null;
}

export async function loadProfile(db: Firestore, uid: string): Promise<Profile> {
  const snap = await getDocFromServer(doc(db, 'users', uid));
  const d = snap.data() ?? {};
  return {
    name: typeof d.displayName === 'string' ? d.displayName : typeof d.name === 'string' ? d.name : null,
    monthlyIncomeCents: typeof d.monthlyIncomeCents === 'number' ? d.monthlyIncomeCents : null,
    targets: d.targets && typeof d.targets === 'object' ? d.targets : null,
    legacyBusinesses: d.layout !== 2 && Array.isArray(d.businesses) && d.businesses.length ? legacyBusinesses(d as StoredProfile, uid) : null,
  };
}

/**
 * The businesses the person is a member of and that are in use (not mid-migration or rolled back), with their role.
 * In legacy mode, the profile's (the app never reads businesses/* then).
 */
export async function loadBusinesses(db: Firestore, uid: string, profile: Pick<Profile, 'legacyBusinesses'>): Promise<(BusinessAccess & Partial<Pick<BusinessDoc, 'status'>>)[]> {
  if (profile.legacyBusinesses) return [...profile.legacyBusinesses].sort((a, b) => a.name.localeCompare(b.name));
  const snap = await getDocsFromServer(query(collection(db, 'businesses'), where('memberUids', 'array-contains', uid)));
  return snap.docs
    .map((d) => ({ id: d.id, ...(d.data() as Omit<BusinessDoc, 'id'>) }))
    .filter((b) => b.status === 'active')
    .map((b) => ({ ...b, role: b.members?.[uid]?.role ?? 'viewer' }) as BusinessAccess & BusinessDoc)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function loadGroups(db: Firestore, uid: string): Promise<Group[]> {
  const snap = await getDocsFromServer(query(collection(db, 'groups'), where('memberUids', 'array-contains', uid)));
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Group, 'id'>) })).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * A space's accounts. A business's don't say whose they are (their space does), so they're given its ID, as the
 * merged store does: businessOf then counts their rows as the business's unless a row says otherwise.
 */
export async function loadAccounts(db: Firestore, uid: string, space: string): Promise<(Account & { space: string })[]> {
  const snap = await getDocsFromServer(collection(db, `${spaceBase(uid, space)}/accounts`));
  return snap.docs.map((d) => {
    const a = { id: d.id, ...(d.data() as Omit<Account, 'id'>) };
    return { ...a, businessId: space === PERSONAL ? (a.businessId ?? null) : space, space };
  });
}

export async function loadCategories(db: Firestore, uid: string, space: string): Promise<Category[]> {
  const snap = await getDocsFromServer(collection(db, `${spaceBase(uid, space)}/categories`));
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Category, 'id'>) })).sort((a, b) => a.order - b.order);
}

/** A space's rows dated from `from` to `to`, both "YYYY-MM-DD" and included. */
export async function loadTransactions(db: Firestore, uid: string, space: string, from: string, to: string): Promise<(Transaction & { space: string })[]> {
  const snap = await getDocsFromServer(
    query(collection(db, `${spaceBase(uid, space)}/transactions`), where('date', '>=', from), where('date', '<=', to), orderBy('date', 'desc'))
  );
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Transaction, 'id'>), space }));
}

/** A space's imports: computedBalance reads which statement a balance is from, and when it was imported. */
export async function loadImports(db: Firestore, uid: string, space: string): Promise<ImportBatch[]> {
  const snap = await getDocsFromServer(collection(db, `${spaceBase(uid, space)}/imports`));
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<ImportBatch, 'id'>) }));
}

export async function loadGroupMoney(db: Firestore, groupId: string): Promise<{ expenses: GroupExpense[]; settlements: Settlement[] }> {
  const [expenses, settlements] = await Promise.all([
    getDocsFromServer(collection(db, `groups/${groupId}/expenses`)),
    getDocsFromServer(collection(db, `groups/${groupId}/settlements`)),
  ]);
  return {
    expenses: expenses.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<GroupExpense, 'id'>) })),
    settlements: settlements.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Settlement, 'id'>) })),
  };
}
