import { equalSplit, type Group, type GroupExpense, type GroupKind, type GroupDocs } from '@/lib/groups';

import { createMemoryGroups } from '../memory-groups';

const group: Group = {
  id: 'g',
  name: 'House',
  createdBy: 'alice',
  createdAt: 1,
  memberUids: ['alice', 'bob'],
  parties: { a: { name: 'Alice', kind: 'person', uid: 'alice' }, b: { name: 'Bob', kind: 'person', uid: 'bob' } },
  defaultSplit: equalSplit(['a', 'b']),
};

const link = (txId: string) => ({ txId, before: { categoryId: null, businessId: null, noOtherSide: false } });

const rent: GroupExpense = { id: 'rent', date: '2026-11-01', cents: 200000, description: 'Rent', category: 'Rent', paidBy: { a: 200000 }, split: group.defaultSplit, createdBy: 'alice', createdAt: 1 };

/** `uid`'s store over a group holding these costs. */
const storeOf = (uid: string, expenses: GroupExpense[]) => createMemoryGroups(uid, () => ({ groups: [group], docs: { g: { expenses, settlements: [], bills: [], joinLinks: [] } } }), false);

const read = <K extends GroupKind>(store: ReturnType<typeof createMemoryGroups>, kind: K) =>
  new Promise<GroupDocs[K][]>((resolve) => {
    const stop = store.watchGroupDocs('g', kind, (rows) => {
      stop();
      resolve(rows);
    });
  });

describe('memory groups', () => {
  it('keeps another member’s bank link when a copy read before it is saved', async () => {
    const store = storeOf('bob', [{ ...rent, bankLinks: { alice: link('t1') } }]);
    // Bob's copy is from before Alice linked hers, and links his own.
    await store.writeGroupDocs('g', [{ kind: 'expenses', put: { ...rent, description: 'Rent, Nov', bankLinks: { bob: link('t2') } } }]);
    const [saved] = await read(store, 'expenses');
    expect(saved.description).toBe('Rent, Nov');
    expect(saved.bankLinks).toEqual({ alice: link('t1'), bob: link('t2') });
    // Without his link: only his goes.
    await store.writeGroupDocs('g', [{ kind: 'expenses', put: rent }]);
    expect((await read(store, 'expenses'))[0].bankLinks).toEqual({ alice: link('t1') });
  });

  it('takes a member’s bank links away with them', async () => {
    const alice = storeOf('alice', [{ ...rent, bankLinks: { alice: link('t1'), bob: link('t2') } }]);
    await alice.removeMember(group, 'bob');
    expect((await read(alice, 'expenses'))[0].bankLinks).toEqual({ alice: link('t1') });
  });

  it('remembers who someone was when they go', async () => {
    const alice = storeOf('alice', []);
    await alice.removeMember(group, 'bob');
    const [after] = await new Promise<Group[]>((resolve) => {
      const stop = alice.watchGroups((groups) => {
        stop();
        resolve(groups);
      });
    });
    expect(after.memberUids).toEqual(['alice']);
    expect(after.parties.b.uid).toBeNull();
    expect(after.formerMembers).toEqual({ bob: 'b' });
  });
});
