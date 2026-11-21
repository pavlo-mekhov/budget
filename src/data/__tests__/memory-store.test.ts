import { findCrossFormatRows } from '@/lib/imports';
import type { Account, ImportBatch, NewTransaction, Rule, Transaction } from '@/lib/types';

import { createMemoryStore } from '../memory-store';

const account: Account = { id: 'chq', name: 'Chequing', institution: '', type: 'chequing', currency: 'CAD', balanceCents: 0, balanceUpdatedAt: null, createdAt: 0 };
const tx = (id: string, date = '2026-09-02', accountId = 'chq'): NewTransaction => ({
  id,
  accountId,
  date,
  amountCents: -100,
  description: id,
  categoryId: null,
  notes: '',
  source: 'csv',
});
const batch = (fileName: string, accountId = 'chq') => ({ accountId, format: 'csv' as const, fileName });

// The demo store notifies on a microtask, like a Firestore snapshot.
function latest<T>(watch: (cb: (value: T) => void) => () => void): Promise<T> {
  return new Promise((resolve) => {
    const unsubscribe = watch((value) => {
      unsubscribe();
      resolve(value);
    });
  });
}

async function setup() {
  const store = createMemoryStore(() => ({ accounts: [account, { ...account, id: 'visa', createdAt: 1 }], categories: [], rules: [], transactions: [] }));
  await store.ensureSetup('Test');
  const transactions = () => latest<Transaction[]>((cb) => store.watchTransactions({ from: '2026-01-01', to: '2026-12-31' }, cb));
  const imports = () => latest<ImportBatch[]>(store.watchImports);
  return { store, transactions, imports };
}

describe('memory store rules', () => {
  it('keeps a business’s rule for a merchant next to the personal one, and overwrites within a side', async () => {
    const { store } = await setup();
    const rules = () => latest<Rule[]>(store.watchRules);
    await store.saveRule('TIM HORTONS', 'coffee', 'personal');
    await store.saveRule('TIM HORTONS', 'biz-meals', 'business');
    await store.saveRule('TIM HORTONS', 'dining', 'personal');
    expect((await rules()).map((r) => [r.id, r.categoryId]).sort()).toEqual([
      ['business--tim-hortons', 'biz-meals'],
      ['tim-hortons', 'dining'],
    ]);
  });
});

describe('memory store imports', () => {
  it('records an import of the rows it added, and stamps them with its ID', async () => {
    const { store, transactions, imports } = await setup();
    await store.addTransactions([tx('a')]);
    const res = await store.addTransactions([tx('a'), tx('b', '2026-09-05'), tx('c', '2026-09-20')], batch('sep.csv'));
    expect(res).toEqual({ added: 2, skipped: 1, importId: expect.any(String) });
    expect(await imports()).toEqual([expect.objectContaining({ id: res.importId, count: 2, from: '2026-09-05', to: '2026-09-20', fileName: 'sep.csv' })]);
    // The row that was already there stays with the import (here: none) that added it.
    const stamps = (await transactions()).map((t) => [t.id, t.importId]).sort();
    expect(stamps).toEqual([['a', undefined], ['b', res.importId], ['c', res.importId]]);
  });

  it('reads rows by ID whatever their date, as the import does to find a FITID used before', async () => {
    const { store } = await setup();
    await store.addTransactions([tx('a'), tx('b', '2026-03-01')]);
    await store.updateTransaction('a', { date: '2026-11-30' });
    expect((await store.getTransactionsById(['a', 'b', 'missing'])).map((t) => [t.id, t.date]).sort()).toEqual([
      ['a', '2026-11-30'],
      ['b', '2026-03-01'],
    ]);
  });

  it('records nothing when every row was already there', async () => {
    const { store, imports } = await setup();
    await store.addTransactions([tx('a')], batch('one.csv'));
    expect(await store.addTransactions([tx('a')], batch('again.csv'))).toEqual({ added: 0, skipped: 1, importId: null });
    expect((await imports()).map((b) => b.fileName)).toEqual(['one.csv']);
  });

  it('undoes an import, edited rows included, and leaves the others', async () => {
    const { store, transactions, imports } = await setup();
    const first = await store.addTransactions([tx('a'), tx('b')], batch('first.csv'));
    await store.addTransactions([tx('c')], batch('second.csv'));
    await store.updateTransaction('b', { date: '2026-10-15', categoryId: 'groceries', notes: 'edited' });
    await store.undoImport(first.importId!);
    expect((await transactions()).map((t) => t.id)).toEqual(['c']);
    expect((await imports()).map((b) => b.fileName)).toEqual(['second.csv']);
  });

  it('puts back the account fields an import changed when it is undone, unless they changed since', async () => {
    const { store } = await setup();
    const anchor = { cents: 50000, date: '2026-09-30', source: 'ofx' as const };
    const patch = { accountNumberLast4: '9876', balanceAnchor: anchor, balanceCents: 50000, balanceUpdatedAt: 7 };
    const accountChange = { before: { accountNumberLast4: null, balanceAnchor: null, balanceCents: 0, balanceUpdatedAt: null }, after: patch };
    const first = await store.addTransactions([tx('a')], { ...batch('sep.ofx'), format: 'ofx', accountChange });
    await store.updateAccount('chq', patch);
    const second = await store.addTransactions([tx('v', '2026-09-02', 'visa')], { ...batch('visa.ofx', 'visa'), format: 'ofx', accountChange });
    await store.updateAccount('visa', patch);
    await store.updateAccount('visa', { balanceCents: 1, balanceUpdatedAt: 8 });
    await store.undoImport(first.importId!);
    await store.undoImport(second.importId!);
    const [chq, visa] = await latest<Account[]>(store.watchAccounts);
    expect(chq).toEqual(account);
    expect(Object.keys(chq)).not.toContain('balanceAnchor');
    expect(Object.keys(chq)).not.toContain('accountNumberLast4');
    expect(visa).toEqual({ ...account, id: 'visa', createdAt: 1, balanceCents: 1, balanceUpdatedAt: 8 });
  });

  it('clears the marks an import saved on added transfer sides when it is undone, so the right file pairs with them', async () => {
    const { store, transactions } = await setup();
    // An account with no statement yet: $500 a month arrived from chequing, added from there.
    const side = (id: string, date: string): NewTransaction => ({ ...tx(id, date, 'visa'), amountCents: 50000, source: 'transfer' });
    await store.addTransactions([side('xfer-sep', '2026-09-01'), side('xfer-oct', '2026-10-01')]);
    // As the import screen does: skip the rows the sides already are, then mark the sides as those rows.
    const importFile = async (rows: NewTransaction[], fileName: string) => {
      const { twins, statementRows } = findCrossFormatRows(rows, await transactions());
      const res = await store.addTransactions(
        rows.filter((t) => !twins.has(t.id)),
        { ...batch(fileName, 'visa'), format: 'pdf', statementRows: Object.fromEntries(statementRows) }
      );
      await Promise.all([...statementRows].map(([id, rowId]) => store.updateTransaction(id, { statementRowId: rowId })));
      return res;
    };
    const row = (id: string, date: string, amountCents = 50000): NewTransaction => ({ ...tx(id, date, 'visa'), amountCents, source: 'pdf' });
    // The wrong statement, picked by mistake: its $500s pair with the sides, then it's undone.
    const wrong = await importFile([row('wrong-sep', '2026-09-02'), row('wrong-oct', '2026-10-02'), row('wrong-fee', '2026-10-03', -500)], 'tfsa.pdf');
    expect((await transactions()).filter((t) => t.statementRowId).map((t) => [t.id, t.statementRowId]).sort()).toEqual([
      ['xfer-oct', 'wrong-oct'],
      ['xfer-sep', 'wrong-sep'],
    ]);
    // Marked again since by another import: that mark stays.
    await store.updateTransaction('xfer-oct', { statementRowId: 'other' });
    await store.undoImport(wrong.importId!);
    expect((await transactions()).map((t) => [t.id, t.statementRowId]).sort()).toEqual([
      ['xfer-oct', 'other'],
      ['xfer-sep', undefined],
    ]);
    expect(Object.keys((await transactions()).find((t) => t.id === 'xfer-sep')!)).not.toContain('statementRowId');
    // The right statement pairs with the side again rather than adding its $500 a second time.
    await importFile([row('neo-sep', '2026-09-01')], 'neo.pdf');
    expect((await transactions()).map((t) => [t.id, t.statementRowId]).sort()).toEqual([
      ['xfer-oct', 'other'],
      ['xfer-sep', 'neo-sep'],
    ]);
  });

  it('deletes an account’s import history with it', async () => {
    const { store, imports } = await setup();
    await store.addTransactions([tx('a')], batch('chq.csv'));
    await store.addTransactions([tx('v', '2026-09-02', 'visa')], batch('visa.csv', 'visa'));
    await store.deleteAccount('chq');
    expect((await imports()).map((b) => b.fileName)).toEqual(['visa.csv']);
  });

  it('reads every row of one account, whatever its date, and keeps its auto-transfers', async () => {
    const { store } = await setup();
    await store.addTransactions([tx('a', '2020-01-02'), tx('b', '2026-09-02'), tx('v', '2026-09-02', 'visa')]);
    expect((await store.getAccountTransactions('chq')).map((t) => t.id).sort()).toEqual(['a', 'b']);
    const autoTransfers = [{ pattern: 'TFSA CONTRIBUTION', toAccountId: 'visa', direction: 'out' as const, createdAt: 1 }];
    await store.updateAccount('chq', { autoTransfers });
    expect((await latest<Account[]>(store.watchAccounts))[0]).toMatchObject({ name: 'Chequing', autoTransfers });
  });

  it('updates only the account fields given, and never brings back a deleted account', async () => {
    const { store } = await setup();
    const mapping = { hasHeader: true, dateColumn: 0, dateFormat: 'YMD' as const, descriptionColumns: [1], amountMode: 'single' as const, amountColumn: 2, debitColumn: -1, creditColumn: -1, invertAmounts: false };
    await store.updateAccount('chq', { importProfile: { signature: 'sig', mapping } });
    await store.updateAccount('gone', { name: 'Ghost' });
    const accounts = await latest<Account[]>(store.watchAccounts);
    expect(accounts.map((a) => a.id)).toEqual(['chq', 'visa']);
    expect(accounts[0]).toMatchObject({ name: 'Chequing', importProfile: { signature: 'sig', mapping } });
  });
});

describe('memory store bulk writes', () => {
  it('updates many rows at once, a later patch to a row winning, and tells the screens once', async () => {
    const { store, transactions } = await setup();
    await store.addTransactions([tx('a'), tx('b'), tx('c')]);
    const seen: Transaction[][] = [];
    const unsubscribe = store.watchTransactions({ from: '2026-01-01', to: '2026-12-31' }, (rows) => seen.push(rows));
    await transactions();
    seen.length = 0;
    await store.updateTransactions([
      { id: 'a', patch: { notDuplicate: true, notes: 'first' } },
      { id: 'b', patch: { notDuplicate: true } },
      { id: 'a', patch: { notes: 'second' } },
    ]);
    const rows = new Map((await transactions()).map((t) => [t.id, t]));
    unsubscribe();
    expect([rows.get('a'), rows.get('b'), rows.get('c')].map((t) => [t?.notDuplicate, t?.notes])).toEqual([
      [true, 'second'],
      [true, ''],
      [undefined, ''],
    ]);
    expect(seen).toHaveLength(1);
  });

  it('frees the other side of a transfer when its row goes with an undone import', async () => {
    const { store, transactions } = await setup();
    await store.addTransactions([{ ...tx('v', '2026-09-03', 'visa'), amountCents: 100, transferId: 'a', categoryId: 'cc-payment', categoryBeforeTransfer: 'dining' }]);
    const first = await store.addTransactions([{ ...tx('a'), transferId: 'v' }], batch('sep.csv'));
    await store.undoImport(first.importId!);
    expect(await transactions()).toEqual([expect.objectContaining({ id: 'v', transferId: null, categoryId: 'dining' })]);
  });

  it('frees the other side of a transfer when its row goes with a deleted account', async () => {
    const { store, transactions } = await setup();
    await store.addTransactions([{ ...tx('v', '2026-09-03', 'visa'), amountCents: 100, transferId: 'a', categoryId: 'gifts', categoryBeforeTransfer: 'dining' }, { ...tx('a'), transferId: 'v' }]);
    await store.deleteAccount('chq');
    // A category chosen since linking stays.
    expect(await transactions()).toEqual([expect.objectContaining({ id: 'v', transferId: null, categoryId: 'gifts' })]);
  });
});

describe('memory store writes to split parts', () => {
  it('refuses a part’s ID (from expandSplits): it names no stored row', async () => {
    const { store } = await setup();
    await expect(store.updateTransaction('costco#0', { notDuplicate: true })).rejects.toThrow(/part of a split/);
    await expect(store.updateTransactions([{ id: 'a', patch: {} }, { id: 'costco#0', patch: { notDuplicate: true } }])).rejects.toThrow(/part of a split/);
    await expect(store.recategorize(['a', 'costco#1'], 'groceries')).rejects.toThrow(/part of a split/);
    await expect(store.deleteTransaction('costco#0')).rejects.toThrow(/part of a split/);
  });
});

describe('receipt log', () => {
  afterEach(() => jest.restoreAllMocks());

  it('adds, edits and deletes entries, oldest first, and puts back a deleted one by its ID', async () => {
    const { store } = await setup();
    const a = await store.addReceiptLogEntry({ year: 2026, categoryId: 'gas', cents: 4000 });
    await store.addReceiptLogEntry({ year: 2026, categoryId: 'food', cents: 1250 });
    await store.updateReceiptLogEntry(a, { cents: 4100 });
    let log = await latest(store.watchReceiptLog);
    expect(log.map((e) => [e.categoryId, e.cents])).toEqual([
      ['gas', 4100],
      ['food', 1250],
    ]);

    const removed = log[0];
    await store.deleteReceiptLogEntry(a);
    expect(await latest(store.watchReceiptLog)).toHaveLength(1);
    await store.putReceiptLogEntries([removed]);
    log = await latest(store.watchReceiptLog);
    expect(log[0]).toEqual(removed);
  });

  it('keeps the business a receipt is for, and takes it off again', async () => {
    const { store } = await setup();
    const id = await store.addReceiptLogEntry({ year: 2026, categoryId: 'gas', cents: 4000, businessId: 'studio' });
    expect((await latest(store.watchReceiptLog))[0].businessId).toBe('studio');
    await store.updateReceiptLogEntry(id, { businessId: null });
    expect((await latest(store.watchReceiptLog))[0]).not.toHaveProperty('businessId');
  });

  it('keeps entries added in the same millisecond in the order they were added', async () => {
    const { store } = await setup();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      for (const categoryId of ['a', 'b', 'c', 'd', 'e']) await store.addReceiptLogEntry({ year: 2026, categoryId, cents: 100 });
    } finally {
      now.mockRestore();
    }
    const log = await latest(store.watchReceiptLog);
    expect(log.map((e) => e.categoryId)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(new Set(log.map((e) => e.createdAt)).size).toBe(5);
  });

  it('overwrites by ID, so the same import twice adds nothing', async () => {
    const { store } = await setup();
    const rows = [
      { id: 'tt-1', year: 2025, categoryId: 'gas', cents: 100, createdAt: 1 },
      { id: 'tt-2', year: 2025, categoryId: 'gas', cents: 100, createdAt: 2 },
    ];
    await store.putReceiptLogEntries(rows);
    await store.putReceiptLogEntries(rows);
    expect(await latest(store.watchReceiptLog)).toHaveLength(2);
  });
});

describe('memory store: your data', () => {
  it('exports the demo’s data as JSON', async () => {
    const { store } = await setup();
    await store.addTransactions([tx('a')]);
    const exported = JSON.parse(await store.exportMyData());
    expect(exported).toMatchObject({ demo: true, profile: { displayName: 'Test' } });
    // The user's own space's (shared businesses: each space's data is kept apart).
    expect(exported.spaces.personal.transactions.map((t: Transaction) => t.id)).toEqual(['a']);
    expect(exported.spaces.personal.accounts.map((a: Account) => a.id)).toEqual(['chq', 'visa']);
  });

  it('deletes it all, from this browser too', async () => {
    const { store, transactions } = await setup();
    await store.addTransactions([tx('a')]);
    await store.deleteMyData();
    expect(await transactions()).toEqual([]);
    expect(await latest(store.watchProfile)).toBeNull();
    expect(globalThis.localStorage?.getItem('budget-demo-v1') ?? null).toBeNull();
  });
});
