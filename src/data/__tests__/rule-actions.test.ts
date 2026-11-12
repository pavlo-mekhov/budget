import { defaultCategories } from '@/lib/defaults';
import type { Account, Rule, Transaction } from '@/lib/types';

import { createMemoryStore } from '../memory-store';
import { undoRule } from '../rule-actions';

const account: Account = { id: 'chq', name: 'chq', institution: '', type: 'chequing', currency: 'CAD', balanceCents: 0, balanceUpdatedAt: null, createdAt: 0 };
const row = (id: string, categoryId: string | null) => ({ id, accountId: 'chq', date: '2026-10-01', amountCents: -500, description: `BLUE DOOR ${id}`, categoryId, notes: '', source: 'csv' as const });

function latest<T>(watch: (cb: (v: T) => void) => () => void): Promise<T> {
  return new Promise((resolve) => {
    const unsubscribe = watch((value) => {
      unsubscribe();
      resolve(value);
    });
  });
}

async function setup(rules: Rule[]) {
  const store = createMemoryStore(() => ({ accounts: [account], categories: defaultCategories(), rules, transactions: [] }));
  await store.ensureSetup('Test');
  await store.addTransactions([row('a', null), row('b', 'groceries')]);
  const rows = async () => new Map((await latest<Transaction[]>((cb) => store.watchTransactions({ from: '2026-01-01', to: '2026-12-31' }, cb))).map((t) => [t.id, t.categoryId]));
  const allRules = () => latest<Rule[]>((cb) => store.watchRules(cb));
  return { store, rows, allRules };
}

describe('undoRule', () => {
  it('deletes a new rule and puts the rows it re-filed back', async () => {
    const { store, rows, allRules } = await setup([]);
    await store.saveRule('BLUE DOOR', 'dining', 'personal');
    await store.recategorize(['a', 'b'], 'dining');
    await undoRule(store, 'BLUE DOOR', 'personal', undefined, [
      { id: 'a', categoryId: null },
      { id: 'b', categoryId: 'groceries' },
    ]);
    expect(await allRules()).toEqual([]);
    const after = await rows();
    expect([after.get('a'), after.get('b')]).toEqual([null, 'groceries']);
  });

  it('brings back the rule it replaced', async () => {
    const { store, allRules } = await setup([]);
    await store.saveRule('BLUE DOOR', 'groceries', 'personal');
    const [replaced] = await allRules();
    await store.saveRule('BLUE DOOR', 'dining', 'personal');
    await undoRule(store, 'BLUE DOOR', 'personal', replaced, []);
    expect((await allRules()).map((r) => [r.pattern, r.categoryId])).toEqual([['BLUE DOOR', 'groceries']]);
  });
});
