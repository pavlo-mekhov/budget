import { payerNameId } from '@/lib/invoice-match';
import type { Account, Invoice, InvoicePayment, NewTransaction, PayerName, Transaction } from '@/lib/types';

import { confirmMatch, unmatch } from '../invoice-actions';
import { createMemoryStore } from '../memory-store';

const account: Account = { id: 'chq', name: 'Chequing', institution: '', type: 'chequing', currency: 'CAD', balanceCents: 0, balanceUpdatedAt: null, createdAt: 0 };
const deposit: NewTransaction = { id: 'd', accountId: 'chq', date: '2026-10-11', amountCents: 50000, description: 'E-TRANSFER RECEIVED J SMITH', categoryId: null, notes: '', source: 'csv' };
const inv = (id: string, clientId = 'c-ryan'): Invoice => ({
  id,
  businessId: 'acme',
  number: id,
  client: { id: clientId, name: 'Ryan Xu' },
  issueDate: '2026-10-01',
  dueDate: null,
  currency: 'CAD',
  subtotalCents: 0,
  taxCents: 0,
  totalCents: 0,
  status: 'paid',
  url: null,
  updatedAt: 1,
  receivedAt: 1,
});
const pay = (id: string, invoiceId: string, amountCents: number): InvoicePayment => ({ id, businessId: 'acme', invoiceId, amountCents, date: '2026-10-10', method: 'etransfer', reference: null, receivedAt: 1 });
const invoicesById = new Map([inv('inv1'), inv('inv2'), inv('inv3', 'c-other')].map((i) => [i.id, i]));
const nameId = payerNameId('acme', ['J', 'SMITH']);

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
  const names = () => latest<PayerName[]>(store.watchPayerNames);
  return { store, row, names };
}

describe('confirmMatch and unmatch', () => {
  it('confirms every payment of a group, learns the sender, and unmatching forgets the name it learned', async () => {
    const { store, row, names } = await setup();
    const payments = [pay('p1', 'inv1', 30000), pay('p2', 'inv2', 20000)];
    await confirmMatch(store, await row(), payments, invoicesById, await names());
    const matched = await row();
    expect([matched.invoicePaymentIds, matched.learnedPayerNameId]).toEqual([['p1', 'p2'], nameId]);
    expect((await names()).map((n) => [n.id, n.clientId])).toEqual([[nameId, 'c-ryan']]);

    await unmatch(store, matched, payments, invoicesById, await names());
    const undone = await row();
    expect([undone.invoicePaymentIds, undone.learnedPayerNameId]).toEqual([[], null]);
    expect(await names()).toEqual([]);
  });

  it('keeps a name that was stored before the confirm', async () => {
    const { store, row, names } = await setup();
    await store.savePayerName('acme', ['J', 'SMITH'], 'c-ryan');
    const payments = [pay('p1', 'inv1', 50000)];
    await confirmMatch(store, await row(), payments, invoicesById, await names());
    const matched = await row();
    expect(matched.learnedPayerNameId).toBeUndefined();
    await unmatch(store, matched, payments, invoicesById, await names());
    expect((await names()).map((n) => n.id)).toEqual([nameId]);
  });

  it('keeps a name the confirm learned once it’s been learned for another client since', async () => {
    const { store, row, names } = await setup();
    const payments = [pay('p1', 'inv1', 50000)];
    await confirmMatch(store, await row(), payments, invoicesById, await names());
    await store.savePayerName('acme', ['J', 'SMITH'], 'c-other');
    await unmatch(store, await row(), payments, invoicesById, await names());
    expect((await names()).map((n) => n.clientId)).toEqual(['c-other']);
  });

  it('learns nothing from payments for two clients', async () => {
    const { store, row, names } = await setup();
    await confirmMatch(store, await row(), [pay('p1', 'inv1', 30000), pay('p3', 'inv3', 20000)], invoicesById, await names());
    expect((await row()).learnedPayerNameId).toBeUndefined();
    expect(await names()).toEqual([]);
  });
});
