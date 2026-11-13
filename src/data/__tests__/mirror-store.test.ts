import { businessSpaceCategories } from '@/lib/business';
import { defaultCategories } from '@/lib/defaults';
import type { Account, Transaction } from '@/lib/types';

import { createMergedStore } from '../merged-store';
import { clearDemoData, createMemoryRoot, type Seed } from '../memory-store';

const account = (id: string, patch: Partial<Account> = {}): Account => ({
  id,
  name: id,
  institution: '',
  type: 'chequing',
  currency: 'CAD',
  balanceCents: 0,
  balanceUpdatedAt: null,
  createdAt: 0,
  ...patch,
});
const row = (id: string, accountId: string, patch: Partial<Transaction> = {}): Transaction => ({
  id,
  accountId,
  date: '2026-10-01',
  amountCents: -100,
  description: id,
  categoryId: null,
  notes: '',
  source: 'csv',
  createdAt: 0,
  ...patch,
});
const mirror = (uid: string, txId: string) =>
  row(`m-${uid}-${txId}`, `paid-by:acme:${uid}:CAD`, { source: 'mirror', mirrorOf: { uid, transactionId: txId }, businessId: 'acme', currency: 'CAD', categoryId: 'biz-office' });

function latest<T>(watch: (cb: (value: T) => void) => () => void): Promise<T> {
  return new Promise((resolve) => {
    const unsubscribe = watch((value) => {
      queueMicrotask(unsubscribe);
      resolve(value);
    });
  });
}

/** Pat owns Acme and paid one of its expenses with his own Visa; Sam, a bookkeeper, paid another with his. */
async function setup() {
  const seed = (): Seed => ({
    accounts: [account('visa')],
    categories: defaultCategories(),
    rules: [],
    transactions: [row('staples', 'visa', { businessId: 'acme', categoryId: 'biz-office' })],
    businesses: [{ id: 'acme', name: 'Acme', accounts: [account('acme-chq')], categories: businessSpaceCategories(defaultCategories()), transactions: [row('sale', 'acme-chq'), mirror('pat', 'staples'), mirror('sam', 'tools')] }],
  });
  const root = createMemoryRoot(seed, 'pat');
  await root.personal.ensureSetup('Pat');
  const store = createMergedStore(root.personal, new Map([['acme', root.spaceFor('acme')]]), { layout: 2, roles: new Map([['acme', 'owner']]), across: root.across, viewer: 'pat' });
  const ids = async () => (await latest<Transaction[]>((cb) => store.watchTransactions({ from: '2026-01-01', to: '2026-12-31' }, cb))).map((t) => t.id).sort();
  return { root, store, ids };
}

beforeEach(() => clearDemoData());

describe('mirrors in the merged store', () => {
  it('leaves out the viewer’s own rows’ mirrors (their rows count), and shows the others’', async () => {
    const { store, ids } = await setup();
    expect(await ids()).toEqual(['m-sam-tools', 'sale', 'staples']);
    expect((await store.getTransactionsOn(['2026-10-01'])).map((t) => t.id).sort()).toEqual(['m-sam-tools', 'sale', 'staples']);
  });

  it('refuses to change, delete or attach a receipt to a mirror, and re-files the rows around it', async () => {
    const { root, store, ids } = await setup();
    await ids();
    await expect(store.updateTransaction('m-sam-tools', { categoryId: 'biz-supplies' })).rejects.toThrow(/only they can change it/);
    await expect(store.deleteTransaction('m-sam-tools')).rejects.toThrow(/only they can change it/);
    await expect(store.readReceipt('m-sam-tools', { blob: new Blob([]), contentType: 'image/jpeg' })).rejects.toThrow(/only they can change it/);
    await store.recategorize(['sale', 'm-sam-tools'], 'biz-sales');
    const acme = await latest<Transaction[]>((cb) => root.spaceFor('acme').watchTransactions({ from: '2026-01-01', to: '2026-12-31' }, cb));
    expect(acme.find((t) => t.id === 'sale')?.categoryId).toBe('biz-sales');
    expect(acme.find((t) => t.id === 'm-sam-tools')?.categoryId).toBe('biz-office');
  });

  it('deletes a category a mirror uses, leaving the mirror to its payer’s row', async () => {
    const { root, store } = await setup();
    await store.deleteCategory('biz-office');
    const personal = await latest<Transaction[]>((cb) => root.personal.watchTransactions({ from: '2026-01-01', to: '2026-12-31' }, cb));
    const acme = await latest<Transaction[]>((cb) => root.spaceFor('acme').watchTransactions({ from: '2026-01-01', to: '2026-12-31' }, cb));
    expect(personal.find((t) => t.id === 'staples')?.categoryId).toBeNull();
    expect(acme.find((t) => t.id === 'm-sam-tools')?.categoryId).toBe('biz-office');
  });
});
