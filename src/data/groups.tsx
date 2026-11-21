import { createContext, useContext, useEffect, useMemo, useState, type PropsWithChildren } from 'react';

import { balances, type Bill, type Group, type GroupExpense, type PartyId, type Settlement } from '@/lib/groups';

import { useAuth } from './auth';
import type { GroupStore } from './group-store';

/** One group with everything in it, and each party's balance. */
export interface GroupData {
  group: Group;
  /** Null while loading. */
  expenses: GroupExpense[] | null;
  settlements: Settlement[] | null;
  bills: Bill[] | null;
  /** Each party's balance (lib/groups.ts balances); null until its costs and settlements are in. */
  net: Record<PartyId, number> | null;
}

interface GroupsValue {
  store: GroupStore | null;
  uid: string | null;
  /** By name; null while loading. */
  groups: GroupData[] | null;
  error: string | null;
}

const GroupsContext = createContext<GroupsValue>({ store: null, uid: null, groups: null, error: null });

type Loaded = { expenses?: GroupExpense[]; settlements?: Settlement[]; bills?: Bill[] };

/**
 * The user's shared groups, watched once for the whole app (the Overview shows what they're owed, the Shared screen
 * the rest), with each group's costs, settlements and bills: a few groups of a few hundred documents each.
 */
export function GroupsProvider({ children }: PropsWithChildren) {
  const { root } = useAuth();
  const store = root?.groups ?? null;
  // Tagged with the store, so signing in as someone else shows "loading" rather than the last user's.
  const [list, setList] = useState<{ store: GroupStore; groups: Group[]; error: string | null } | null>(null);
  const [docs, setDocs] = useState<{ store: GroupStore; byGroup: Record<string, Loaded> } | null>(null);

  useEffect(() => {
    if (!store) return;
    let error: string | null = null;
    return store.watchGroups(
      (groups) => setList({ store, groups, error }),
      (message) => (error = message)
    );
  }, [store]);

  const groups = list?.store === store ? list.groups : null;
  // Re-watched only when the set of groups changes, not on every edit to one.
  const ids = groups ? groups.map((g) => g.id).sort().join('|') : '';
  useEffect(() => {
    if (!store || !ids) return;
    const set = (groupId: string, patch: Loaded) =>
      setDocs((d) => {
        const byGroup = d?.store === store ? d.byGroup : {};
        return { store, byGroup: { ...byGroup, [groupId]: { ...byGroup[groupId], ...patch } } };
      });
    const stops = ids.split('|').flatMap((groupId) => [
      store.watchGroupDocs(groupId, 'expenses', (expenses) => set(groupId, { expenses })),
      store.watchGroupDocs(groupId, 'settlements', (settlements) => set(groupId, { settlements })),
      store.watchGroupDocs(groupId, 'bills', (bills) => set(groupId, { bills })),
    ]);
    return () => stops.forEach((stop) => stop());
  }, [store, ids]);

  const byGroup = docs?.store === store ? docs.byGroup : null;
  const value = useMemo<GroupsValue>(() => {
    const data = groups
      ? [...groups]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((group): GroupData => {
            const loaded = byGroup?.[group.id] ?? {};
            const expenses = loaded.expenses ?? null;
            const settlements = loaded.settlements ?? null;
            return { group, expenses, settlements, bills: loaded.bills ?? null, net: expenses && settlements ? balances(group.parties, expenses, settlements) : null };
          })
      : null;
    return { store, uid: root?.uid ?? null, groups: data, error: list?.store === store ? list.error : null };
  }, [store, root, groups, byGroup, list]);

  return <GroupsContext.Provider value={value}>{children}</GroupsContext.Provider>;
}

export function useGroups(): GroupsValue {
  return useContext(GroupsContext);
}
