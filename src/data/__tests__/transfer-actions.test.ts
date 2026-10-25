import { defaultCategories } from '@/lib/defaults';
import { findTransferPairs } from '@/lib/transfers';
import type { Account, NewTransaction, Transaction } from '@/lib/types';

import { createMemoryStore } from '../memory-store';
import { addOtherSide, linkPair, markNotTransfer, unlink } from '../transfer-actions';

const account = (id: string, type: Account['type']): Account => ({ id, name: id, institution: '', type, currency: 'CAD', balanceCents: 0, balanceUpdatedAt: null, createdAt: 0 });
const accounts = [account('chq', 'chequing'), account('visa', 'credit'), account('sav', 'savings')];
const accountsById = new Map(accounts.map((a) => [a.id, a]));
const categories = defaultCategories();
const tx = (id: string, accountId: string, amountCents: number, description = id): NewTransaction => ({
  id,
  accountId,
  date: '2026-10-01',
  amountCents,
  description,
  categoryId: null,
  notes: '',
  source: 'csv',
});

function latest(store: ReturnType<typeof createMemoryStore>): Promise<Transaction[]> {
  return new Promise((resolve) => {
    const unsubscribe = store.watchTransactions({ from: '2026-01-01', to: '2026-12-31' }, (value) => {
      unsubscribe();
      resolve(value);
    });
  });
}

async function setup(rows: NewTransaction[]) {
  const store = createMemoryStore(() => ({ accounts, categories, rules: [], transactions: [] }));
  await store.ensureSetup('Test');
  await store.addTransactions(rows);
  const byId = async () => new Map((await latest(store)).map((t) => [t.id, t]));
  return { store, byId };
}

describe('transfer actions', () => {
  it('links a card payment, filing both sides as one, and unlinks it keeping the categories', async () => {
    const { store, byId } = await setup([tx('pay', 'chq', -50000, 'VISA PAYMENT'), tx('rcv', 'visa', 50000, 'PAYMENT THANK YOU')]);
    const [pair] = findTransferPairs([...(await byId()).values()]);
    await linkPair(store, pair, accountsById, categories);
    let rows = await byId();
    expect([rows.get('pay'), rows.get('rcv')].map((t) => [t?.transferId, t?.categoryId])).toEqual([
      ['rcv', 'cc-payment'],
      ['pay', 'cc-payment'],
    ]);
    await unlink(store, rows.get('pay')!);
    rows = await byId();
    expect([rows.get('pay'), rows.get('rcv')].map((t) => [t?.transferId, t?.categoryId])).toEqual([
      [null, 'cc-payment'],
      [null, 'cc-payment'],
    ]);
  });

  it('adds the other side to an account with no statement, and unlinking removes it', async () => {
    const { store, byId } = await setup([tx('neo', 'chq', -25000, 'Transfer to Savings')]);
    await addOtherSide(store, (await byId()).get('neo')!, accountsById.get('sav')!, accountsById, categories);
    let rows = await byId();
    const side = [...rows.values()].find((t) => t.source === 'transfer')!;
    expect(side).toMatchObject({ accountId: 'sav', amountCents: 25000, transferId: 'neo', categoryId: 'transfer' });
    expect(rows.get('neo')).toMatchObject({ transferId: side.id, categoryId: 'transfer' });
    // From the created side too: it goes, and the original is freed.
    await unlink(store, side);
    rows = await byId();
    expect(rows.has(side.id)).toBe(false);
    expect(rows.get('neo')?.transferId).toBeNull();
  });

  it('remembers a pair isn’t a transfer', async () => {
    const { store, byId } = await setup([tx('a', 'chq', -500), tx('b', 'sav', 500)]);
    await markNotTransfer(store, [...(await byId()).values()]);
    expect(findTransferPairs([...(await byId()).values()])).toEqual([]);
  });
});
