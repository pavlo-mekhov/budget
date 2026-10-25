import type { Account, InvoicePayment, NewTransaction, Profile, Transaction } from '@/lib/types';

import { confirmMatch, dismissPaymentCheck, unmatch } from '../invoice-actions';
import { createMemoryStore } from '../memory-store';

const account: Account = { id: 'chq', name: 'Chequing', institution: '', type: 'chequing', currency: 'CAD', balanceCents: 0, balanceUpdatedAt: null, createdAt: 0 };
const deposit: NewTransaction = { id: 'd', accountId: 'chq', date: '2026-10-11', amountCents: 50000, description: 'E-TRANSFER RECEIVED J SMITH', categoryId: null, notes: '', source: 'csv' };
const pay = (id: string, invoiceId: string, amountCents: number): InvoicePayment => ({ id, businessId: 'acme', invoiceId, amountCents, date: '2026-10-10', method: 'etransfer', reference: null, receivedAt: 1 });

function latest<T>(watch: (cb: (value: T) => void) => () => void): Promise<T> {
  return new Promise((resolve) => {
    const unsubscribe = watch((value) => {
      unsubscribe();
      resolve(value);
    });
  });
}

async function setup() {
  const store = createMemoryStore(() => ({ accounts: [account], categories: [], rules: [], transactions: [] }));
  await store.ensureSetup('Test');
  await store.addTransactions([deposit]);
  const row = async () => (await latest<Transaction[]>((cb) => store.watchTransactions({ from: '2026-01-01', to: '2026-12-31' }, cb))).find((t) => t.id === 'd')!;
  const profile = () => latest<Profile | null>(store.watchProfile);
  return { store, row, profile };
}

describe('confirmMatch and unmatch', () => {
  it('confirms every payment of a group, once each, and unmatching takes them all off the deposit', async () => {
    const { store, row } = await setup();
    const payments = [pay('p1', 'inv1', 30000), pay('p2', 'inv2', 20000)];
    await confirmMatch(store, await row(), payments);
    await confirmMatch(store, await row(), [payments[1]]);
    const matched = await row();
    expect(matched.invoicePaymentIds).toEqual(['p1', 'p2']);

    await unmatch(store, matched);
    expect((await row()).invoicePaymentIds).toEqual([]);
  });
});

describe('dismissPaymentCheck', () => {
  it('stores the payment with its business, since another business can use the same payment ID', async () => {
    const { store, profile } = await setup();
    await dismissPaymentCheck(store, await profile(), pay('p1', 'inv1', 100));
    await dismissPaymentCheck(store, await profile(), { ...pay('p1', 'inv1', 100), businessId: 'other' });
    expect((await profile())?.dismissedPaymentChecks).toEqual(['acme:p1', 'other:p1']);
  });
});
