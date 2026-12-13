/**
 * What the connector's tools read, signed in as the person (as-user.ts), so firestore.rules decide what's visible:
 * their own space (users/{uid}), the businesses they're a member of (businesses/{b}) and their shared groups
 * (groups/{g}). Shaped as the app's merged store shapes them (src/data/merged-store.ts), so the app's own
 * functions in src/lib give the same answers here as on its screens.
 */
import { collection, doc, getDoc, getDocs, orderBy, query, where, type Firestore } from 'firebase/firestore/lite';

import type { Group, GroupExpense, Settlement } from '@/lib/groups';
import type { Account, BusinessAccess, BusinessDoc, Category, Transaction } from '@/lib/types';

export const PERSONAL = 'personal';

/** users/{uid} or businesses/{id}: the same collections under either. */
export const spaceBase = (uid: string, space: string) => (space === PERSONAL ? `users/${uid}` : `businesses/${space}`);

export interface Profile {
  name: string | null;
  monthlyIncomeCents: number | null;
  targets: { needs: number; wants: number; savings: number } | null;
}

export async function loadProfile(db: Firestore, uid: string): Promise<Profile> {
  const snap = await getDoc(doc(db, 'users', uid));
  const d = snap.data() ?? {};
  return {
    name: typeof d.displayName === 'string' ? d.displayName : typeof d.name === 'string' ? d.name : null,
    monthlyIncomeCents: typeof d.monthlyIncomeCents === 'number' ? d.monthlyIncomeCents : null,
    targets: d.targets && typeof d.targets === 'object' ? d.targets : null,
  };
}

/** The businesses the person is a member of and that are in use (not mid-migration or rolled back), with their role. */
export async function loadBusinesses(db: Firestore, uid: string): Promise<(BusinessAccess & Pick<BusinessDoc, 'ownerUid' | 'ownerName' | 'members' | 'hst' | 'status'>)[]> {
  const snap = await getDocs(query(collection(db, 'businesses'), where('memberUids', 'array-contains', uid)));
  return snap.docs
    .map((d) => ({ id: d.id, ...(d.data() as Omit<BusinessDoc, 'id'>) }))
    .filter((b) => b.status === 'active')
    .map((b) => ({ ...b, role: b.members?.[uid]?.role ?? 'viewer' }) as BusinessAccess & BusinessDoc)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function loadGroups(db: Firestore, uid: string): Promise<Group[]> {
  const snap = await getDocs(query(collection(db, 'groups'), where('memberUids', 'array-contains', uid)));
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Group, 'id'>) })).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * A space's accounts. A business's don't say whose they are (their space does), so they're given its ID, as the
 * merged store does: businessOf then counts their rows as the business's unless a row says otherwise.
 */
export async function loadAccounts(db: Firestore, uid: string, space: string): Promise<(Account & { space: string })[]> {
  const snap = await getDocs(collection(db, `${spaceBase(uid, space)}/accounts`));
  return snap.docs.map((d) => {
    const a = { id: d.id, ...(d.data() as Omit<Account, 'id'>) };
    return { ...a, businessId: space === PERSONAL ? (a.businessId ?? null) : space, space };
  });
}

export async function loadCategories(db: Firestore, uid: string, space: string): Promise<Category[]> {
  const snap = await getDocs(collection(db, `${spaceBase(uid, space)}/categories`));
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Category, 'id'>) })).sort((a, b) => a.order - b.order);
}

/** A space's rows dated from `from` to `to`, both "YYYY-MM-DD" and included. */
export async function loadTransactions(db: Firestore, uid: string, space: string, from: string, to: string): Promise<(Transaction & { space: string })[]> {
  const snap = await getDocs(
    query(collection(db, `${spaceBase(uid, space)}/transactions`), where('date', '>=', from), where('date', '<=', to), orderBy('date', 'desc'))
  );
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Transaction, 'id'>), space }));
}

export async function loadGroupMoney(db: Firestore, groupId: string): Promise<{ expenses: GroupExpense[]; settlements: Settlement[] }> {
  const [expenses, settlements] = await Promise.all([
    getDocs(collection(db, `groups/${groupId}/expenses`)),
    getDocs(collection(db, `groups/${groupId}/settlements`)),
  ]);
  return {
    expenses: expenses.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<GroupExpense, 'id'>) })),
    settlements: settlements.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Settlement, 'id'>) })),
  };
}
