import { addMonths, monthKey, todayISO } from '@/lib/dates';
import {
  billExpense,
  equalSplit,
  GROUP_VALIDATORS,
  isValidGroup,
  myParty,
  newGroupDocId,
  type Bill,
  type Group,
  type GroupDocs,
  type GroupExpense,
  type GroupKind,
  type JoinLink,
  type Settlement,
} from '@/lib/groups';

import type { GroupStore } from './group-store';

const STORAGE_KEY = 'budget-demo-groups-v1';
const NOT_IN_DEMO = 'Not available in the demo: inviting people needs real accounts.';

interface State {
  groups: Group[];
  docs: Record<string, { expenses: GroupExpense[]; settlements: Settlement[]; bills: Bill[]; joinLinks: JoinLink[] }>;
}

const EMPTY_DOCS = { expenses: [], settlements: [], bills: [], joinLinks: [] };

function load(): State | null {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as State) : null;
  } catch {
    return null;
  }
}

function persist(state: State) {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Private mode or storage full: the demo still works, it just won't survive a reload.
  }
}

export function clearDemoGroups() {
  try {
    globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

/**
 * The demo's groups: a shared house (rent and internet as bills, groceries, a roommate who's paid some back) and the
 * demo business's start-up costs, paid from the founders' own pockets, as loans it owes them.
 */
export function demoGroups(uid: string, now = new Date()): State {
  const created = now.getTime() - 90 * 24 * 60 * 60 * 1000;
  const month = monthKey(now);
  const last = addMonths(month, -1);
  const today = todayISO(now);
  const day = (m: string, d: number) => `${m}-${String(d).padStart(2, '0')}`;
  const upTo = (date: string) => (date <= today ? date : today);

  const house: Group = {
    id: 'demo-house',
    name: 'House',
    createdBy: uid,
    createdAt: created,
    memberUids: [uid],
    parties: { me: { name: 'You', kind: 'person', uid }, alex: { name: 'Alex', kind: 'person', uid: null } },
    defaultSplit: equalSplit(['me', 'alex']),
  };
  const rent: Bill = { id: 'rent', name: 'Rent', cents: 240000, day: 1, payer: 'me', split: null, category: 'Rent', from: addMonths(month, -3), until: null, createdBy: uid, createdAt: created };
  const internet: Bill = { id: 'internet', name: 'Internet', cents: 9000, day: 15, payer: 'alex', split: null, category: 'Utilities', from: addMonths(month, -3), until: null, createdBy: uid, createdAt: created };
  const houseExpenses: GroupExpense[] = [
    billExpense(rent, last, house, uid, created),
    billExpense(internet, last, house, uid, created, 8975),
    billExpense(rent, month, house, uid, created),
    { id: 'demo-groceries-1', date: upTo(day(month, 3)), cents: 13240, description: 'Costco run', category: 'Groceries', paidBy: { alex: 13240 }, split: house.defaultSplit, createdBy: uid, createdAt: created },
    { id: 'demo-cleaning', date: upTo(day(last, 20)), cents: 4599, description: 'Cleaning supplies', category: 'Household', paidBy: { me: 4599 }, split: house.defaultSplit, createdBy: uid, createdAt: created },
  ];
  const houseSettlements: Settlement[] = [{ id: 'demo-alex-paid', date: day(last, 3), cents: 120000, from: 'alex', to: 'me', note: 'E-Transfer', createdBy: uid, createdAt: created }];

  const startup: Group = {
    id: 'demo-startup',
    name: 'Demo Studio development',
    createdBy: uid,
    createdAt: created,
    memberUids: [uid],
    parties: {
      me: { name: 'You', kind: 'person', uid },
      sam: { name: 'Sam', kind: 'person', uid: null },
      studio: { name: 'Demo Studio', kind: 'business', uid: null, actingUid: uid, businessId: 'demo-studio' },
    },
    defaultSplit: equalSplit(['studio']),
  };
  const startupExpenses: GroupExpense[] = [
    { id: 'demo-laptop', date: day(addMonths(month, -2), 8), cents: 189900, description: 'Laptop', category: 'Equipment', paidBy: { me: 189900 }, split: startup.defaultSplit, createdBy: uid, createdAt: created },
    { id: 'demo-hosting', date: day(last, 12), cents: 36000, description: 'Hosting, a year', category: 'Software', paidBy: { sam: 36000 }, split: startup.defaultSplit, createdBy: uid, createdAt: created },
    { id: 'demo-design', date: day(last, 25), cents: 75000, description: 'Logo and brand', category: 'Design', paidBy: { sam: 75000 }, split: startup.defaultSplit, createdBy: uid, createdAt: created },
  ];

  return {
    groups: [house, startup],
    docs: {
      [house.id]: { expenses: houseExpenses, settlements: houseSettlements, bills: [rent, internet], joinLinks: [] },
      [startup.id]: { expenses: startupExpenses, settlements: [], bills: [], joinLinks: [] },
    },
  };
}

/** Groups in memory (the demo, and tests), kept in the browser's storage so a reload keeps them. */
export function createMemoryGroups(uid: string, seed: () => State = () => demoGroups(uid), persistIt = true): GroupStore {
  let state: State = (persistIt ? load() : null) ?? seed();
  const listeners = new Set<() => void>();
  const commit = (next: State) => {
    state = next;
    if (persistIt) persist(state);
    queueMicrotask(() => listeners.forEach((l) => l()));
  };
  function watch<T>(select: () => T, cb: (value: T) => void) {
    const listener = () => cb(select());
    listeners.add(listener);
    queueMicrotask(listener);
    return () => {
      listeners.delete(listener);
    };
  }
  const docsOf = (groupId: string) => state.docs[groupId] ?? EMPTY_DOCS;
  const setGroup = (groupId: string, change: (g: Group) => Group) => commit({ ...state, groups: state.groups.map((g) => (g.id === groupId ? change(g) : g)) });
  const setDocs = (groupId: string, change: (d: State['docs'][string]) => State['docs'][string]) => commit({ ...state, docs: { ...state.docs, [groupId]: change(docsOf(groupId)) } });

  return {
    watchGroups: (cb) => watch(() => state.groups.filter((g) => g.memberUids.includes(uid)), cb),
    watchGroupDocs: <K extends GroupKind>(groupId: string, kind: K, cb: (rows: GroupDocs[K][]) => void) => watch(() => docsOf(groupId)[kind] as GroupDocs[K][], cb),

    async createGroup(group) {
      const id = newGroupDocId();
      const data: Group = { ...group, id, name: group.name.trim(), createdBy: uid, createdAt: Date.now(), memberUids: [uid] };
      if (!isValidGroup(data)) throw new Error('That group can’t be saved: check its name and who’s in it.');
      commit({ ...state, groups: [...state.groups, data], docs: { ...state.docs, [id]: { ...EMPTY_DOCS } } });
      return id;
    },
    async updateGroup(groupId, patch) {
      setGroup(groupId, (g) => ({ ...g, ...patch }));
    },
    async addParty(groupId, partyId, party) {
      setGroup(groupId, (g) => ({ ...g, parties: { ...g.parties, [partyId]: party } }));
    },
    async updateParty(groupId, partyId, patch) {
      setGroup(groupId, (g) => (g.parties[partyId] ? { ...g, parties: { ...g.parties, [partyId]: { ...g.parties[partyId], ...patch } } } : g));
    },
    async removeMember(group, member) {
      // As in Firestore: their bank links go with them.
      const unlinked = <T extends { bankLinks?: GroupExpense['bankLinks'] }>(d: T): T => {
        if (!d.bankLinks?.[member]) return d;
        const { [member]: _, ...bankLinks } = d.bankLinks;
        return { ...d, bankLinks };
      };
      setDocs(group.id, (d) => ({ ...d, expenses: d.expenses.map(unlinked), settlements: d.settlements.map(unlinked) }));
      // As in Firestore: who they were stays on the group, the only person they can come back as.
      setGroup(group.id, (g) => {
        const was = myParty(g, member);
        return {
          ...g,
          memberUids: g.memberUids.filter((m) => m !== member),
          parties: Object.fromEntries(Object.entries(g.parties).map(([id, p]) => [id, p.uid === member ? { ...p, uid: null } : p])),
          ...(was ? { formerMembers: { ...g.formerMembers, [member]: was } } : {}),
        };
      });
      // As in Firestore: someone taken out can't come back through a link still open.
      if (member !== uid) setDocs(group.id, (d) => ({ ...d, joinLinks: d.joinLinks.map((l) => (l.status === 'open' ? { ...l, status: 'revoked' as const } : l)) }));
    },
    async deleteGroup(groupId) {
      const { [groupId]: _, ...docs } = state.docs;
      commit({ groups: state.groups.filter((g) => g.id !== groupId), docs });
    },
    async writeGroupDocs(groupId, writes) {
      for (const w of writes) {
        if ('put' in w && !(GROUP_VALIDATORS[w.kind] as (d: unknown) => boolean)(w.put)) throw new Error('That can’t be saved: check the amounts, the day and who’s in it.');
      }
      setDocs(groupId, (d) => {
        const next = { ...d };
        for (const w of writes) {
          const list = next[w.kind] as { id: string; bankLinks?: GroupExpense['bankLinks'] }[];
          const id = 'put' in w ? w.put.id : w.delete;
          const rest = list.filter((x) => x.id !== id);
          let put: { id: string; bankLinks?: GroupExpense['bankLinks'] } | null = 'put' in w ? w.put : null;
          if ('put' in w && (w.kind === 'expenses' || w.kind === 'settlements')) {
            // As in Firestore: of the bank links, only the user's own is written; the others' stay as stored.
            const { [uid]: _, ...others } = list.find((x) => x.id === id)?.bankLinks ?? {};
            const own = w.put.bankLinks?.[uid];
            const bankLinks = { ...others, ...(own ? { [uid]: own } : {}) };
            const { bankLinks: __, ...fields } = w.put;
            put = Object.keys(bankLinks).length ? { ...fields, bankLinks } : fields;
          }
          (next as Record<GroupKind, { id: string }[]>)[w.kind] = put ? [...rest, put] : rest;
        }
        return next;
      });
    },
    async createJoinLink() {
      throw new Error(NOT_IN_DEMO);
    },
    watchJoinLinks: (groupId, cb) => watch(() => docsOf(groupId).joinLinks, cb),
    async revokeJoinLink(groupId, token) {
      setDocs(groupId, (d) => ({ ...d, joinLinks: d.joinLinks.map((l) => (l.id === token ? { ...l, status: 'revoked' as const } : l)) }));
    },
    async getJoinLink() {
      return null;
    },
    async joinGroup() {
      throw new Error(NOT_IN_DEMO);
    },
    async uploadReceipt() {
      throw new Error('Not available in the demo: receipts need a real account.');
    },
    async receiptUrl() {
      return null;
    },
    async canUploadReceipts() {
      return false;
    },
  };
}
