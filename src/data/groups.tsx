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
  /** Set while some of it couldn't be read; it's tried again until it can. */
  loadError: string | null;
}

interface GroupsValue {
  store: GroupStore | null;
  uid: string | null;
  /** By name; null while loading. */
  groups: GroupData[] | null;
  error: string | null;
}

const GroupsContext = createContext<GroupsValue>({ store: null, uid: null, groups: null, error: null });

type DocKind = 'expenses' | 'settlements' | 'bills';
type Loaded = { expenses?: GroupExpense[]; settlements?: Settlement[]; bills?: Bill[]; failed?: Partial<Record<DocKind, string>> };

/** Waits before watching again after a failed read: 1s, 2s, 4s… up to 30s. */
const retryDelay = (attempt: number) => Math.min(30_000, 1000 * 2 ** attempt);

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
    let live = true;
    const stops = new Map<string, () => void>();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const set = (groupId: string, kind: DocKind, rows: Loaded[DocKind] | undefined, failed: string | undefined) =>
      setDocs((d) => {
        const byGroup = d?.store === store ? d.byGroup : {};
        const was = byGroup[groupId] ?? {};
        const patch: Loaded = { failed: { ...was.failed, [kind]: failed } };
        if (rows) Object.assign(patch, { [kind]: rows });
        return { store, byGroup: { ...byGroup, [groupId]: { ...was, ...patch } } };
      });
    // A listener the server refuses stops for good (a group made a moment ago, read before the server has it, is
    // refused by the rules), so it's watched again, with a growing wait, rather than left loading forever.
    const watch = (groupId: string, kind: DocKind, attempt: number) => {
      stops.set(
        `${groupId}/${kind}`,
        store.watchGroupDocs(
          groupId,
          kind,
          (rows) => {
            attempt = 0;
            set(groupId, kind, rows as Loaded[DocKind], undefined);
          },
          (message) => {
            if (!live) return;
            set(groupId, kind, undefined, message);
            const timer = setTimeout(() => {
              timers.delete(timer);
              if (live) watch(groupId, kind, attempt + 1);
            }, retryDelay(attempt));
            timers.add(timer);
          }
        )
      );
    };
    for (const groupId of ids.split('|')) for (const kind of ['expenses', 'settlements', 'bills'] as const) watch(groupId, kind, 0);
    return () => {
      live = false;
      timers.forEach(clearTimeout);
      stops.forEach((stop) => stop());
    };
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
            const loadError = Object.values(loaded.failed ?? {}).find(Boolean) ?? null;
            return { group, expenses, settlements, bills: loaded.bills ?? null, net: expenses && settlements ? balances(group.parties, expenses, settlements) : null, loadError };
          })
      : null;
    return { store, uid: root?.uid ?? null, groups: data, error: list?.store === store ? list.error : null };
  }, [store, root, groups, byGroup, list]);

  return <GroupsContext.Provider value={value}>{children}</GroupsContext.Provider>;
}

export function useGroups(): GroupsValue {
  return useContext(GroupsContext);
}
