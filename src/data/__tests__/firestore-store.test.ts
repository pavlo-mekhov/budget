import type { Firestore } from 'firebase/firestore';

import { defaultCategories } from '@/lib/defaults';
import { SIDE_TAKEN } from '@/lib/transfers';
import type { NewTransaction } from '@/lib/types';

import { createFirestoreStore } from '../firestore-store';

// Only what the background writes touch: each write returns the promise the test gives it.
let mockNextWrite: () => Promise<void> = () => Promise.resolve();
// The last listener a test's watch set up, to hand it snapshots.
let mockSnapshot: ((snap: { docs: { id: string; data: () => object }[] }) => void) | null = null;
let mockAutoId = 0;
// What the server holds, by collection name, for the reads that decide what's written (getDocsFromServer).
let mockServer: Record<string, { id: string; [field: string]: unknown }[]> = {};
// Each batch committed: its writes, as [kind, collection/ID, data].
let mockBatches: [string, string, unknown?][][] = [];
type MockFilter = { field: string; op: string; value: unknown };
jest.mock('firebase/firestore', () => {
  const name = (ref: { path: unknown[] }) => String(ref.path[ref.path.length - 1]);
  const key = (ref: { path: [{ path: unknown[] }, string] }) => `${name(ref.path[0])}/${ref.path[1]}`;
  return {
    collection: (...path: unknown[]) => ({ path }),
    // doc(collection) makes a new ID, as Firestore does.
    doc: (...path: unknown[]) => ({ path, id: path.length === 1 ? `auto${++mockAutoId}` : path[path.length - 1] }),
    setDoc: () => mockNextWrite(),
    updateDoc: () => mockNextWrite(),
    deleteDoc: () => mockNextWrite(),
    deleteField: () => '<deleted>',
    documentId: () => '__id__',
    where: (field: string, op: string, value: unknown) => ({ field, op, value }),
    query: (col: { path: unknown[] }, ...filters: MockFilter[]) => ({ path: col.path, filters }),
    getDocsFromServer: async (q: { path: unknown[]; filters?: MockFilter[] }) => {
      const field = (row: { id: string; [f: string]: unknown }, f: string) => (f === '__id__' ? row.id : row[f]);
      const rows = (mockServer[name(q)] ?? []).filter((row) =>
        (q.filters ?? []).every(({ field: f, op, value }) =>
          op === '==' ? field(row, f) === value : op === 'in' ? (value as unknown[]).includes(field(row, f)) : op === '!=' ? field(row, f) != null && field(row, f) !== value : false
        )
      );
      return { docs: rows.map(({ id, ...data }) => ({ id, data: () => data, ref: { path: [{ path: q.path }, id] } })) };
    },
    writeBatch: () => {
      const writes: [string, string, unknown?][] = [];
      return {
        set: (ref: never, data: unknown) => writes.push(['set', key(ref), data]),
        update: (ref: never, data: unknown) => writes.push(['update', key(ref), data]),
        delete: (ref: never) => writes.push(['delete', key(ref)]),
        commit: () => {
          mockBatches.push(writes);
          return mockNextWrite();
        },
      };
    },
    onSnapshot: (_q: unknown, next: typeof mockSnapshot) => {
      mockSnapshot = next;
      return () => undefined;
    },
  };
});
jest.mock('firebase/functions', () => ({}));
jest.mock('firebase/storage', () => ({}));

const rejection = (code: string) => () => Promise.reject(Object.assign(new Error(code), { code }));

describe('createFirestoreStore: background writes', () => {
  let onRejected: jest.Mock;
  let onUnsynced: jest.Mock;
  let store: ReturnType<typeof createFirestoreStore>;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    onRejected = jest.fn();
    onUnsynced = jest.fn();
    store = createFirestoreStore({} as Firestore, 'u1', { onUnsynced, onRejected });
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  it('says when the server turns a settings save down, though the save itself resolved', async () => {
    mockNextWrite = rejection('permission-denied');
    await expect(store.updateProfile({ displayName: 'P' })).resolves.toBeUndefined();
    await settle();
    expect(onRejected).toHaveBeenCalledWith('Couldn’t save your settings: the server refused it. The change was undone.');
  });

  it('says it for the other background writes too, each named', async () => {
    mockNextWrite = rejection('invalid-argument');
    await store.updateTransaction('t1', { notes: 'x' });
    await store.deleteRule('r1');
    await settle();
    expect(onRejected.mock.calls.map(([m]) => m)).toEqual([
      'Couldn’t save the transaction: the server didn’t accept it. The change was undone.',
      'Couldn’t delete the rule: the server didn’t accept it. The change was undone.',
    ]);
  });

  it('says nothing about a write waiting offline, or one called off, beyond the usual unsynced notice', async () => {
    mockNextWrite = () => new Promise<void>(() => {});
    await store.updateProfile({ displayName: 'P' });
    jest.advanceTimersByTime(5000);
    await settle();
    expect(onUnsynced).toHaveBeenCalledTimes(1);
    mockNextWrite = rejection('cancelled');
    await store.updateProfile({ displayName: 'P' });
    await settle();
    expect(onRejected).not.toHaveBeenCalled();
  });
});

describe('createFirestoreStore: the receipt log shows its own writes at once', () => {
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  const doc = (id: string, data: object) => ({ id, data: () => data });

  it('lays a new entry over a snapshot that hasn’t caught up, and drops it if the server refuses it', async () => {
    const onRejected = jest.fn();
    const store = createFirestoreStore({} as Firestore, 'u1', { onRejected });
    const seen: string[][] = [];
    store.watchReceiptLog((entries) => seen.push(entries.map((e) => `${e.categoryId}:${e.cents}`)));
    mockSnapshot!({ docs: [doc('old', { year: 2026, categoryId: 'gas', cents: 100, createdAt: 1 })] });

    let refuse: (e: Error) => void = () => undefined;
    mockNextWrite = () => new Promise<void>((_, reject) => (refuse = reject));
    await store.addReceiptLogEntry({ year: 2026, categoryId: 'food', cents: 250 });
    expect(seen.at(-1)).toEqual(['gas:100', 'food:250']);

    // A snapshot from before the write landed locally keeps it.
    mockSnapshot!({ docs: [doc('old', { year: 2026, categoryId: 'gas', cents: 100, createdAt: 1 })] });
    expect(seen.at(-1)).toEqual(['gas:100', 'food:250']);

    refuse(Object.assign(new Error('permission-denied'), { code: 'permission-denied' }));
    await settle();
    expect(seen.at(-1)).toEqual(['gas:100']);
    expect(onRejected).toHaveBeenCalledWith(expect.stringMatching(/save the receipt/));
  });

  it('edits and deletes by the current view, and leaves out stored rows that don’t hold up', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    let latest: string[] = [];
    store.watchReceiptLog((entries) => (latest = entries.map((e) => `${e.id}:${e.cents}`)));
    mockSnapshot!({
      docs: [doc('a', { year: 2026, categoryId: 'gas', cents: 100, createdAt: 1 }), doc('bad', { year: 2026, categoryId: 'gas', cents: -5, createdAt: 2 })],
    });
    expect(latest).toEqual(['a:100']);
    mockNextWrite = () => new Promise<void>(() => {});
    await store.updateReceiptLogEntry('a', { cents: 300 });
    expect(latest).toEqual(['a:300']);
    await store.deleteReceiptLogEntry('a');
    expect(latest).toEqual([]);
  });

  it('refuses an entry the rules would refuse, before writing', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    await expect(store.addReceiptLogEntry({ year: 2026, categoryId: 'gas', cents: 0 })).rejects.toThrow(/can’t be saved/);
  });
});

describe('createFirestoreStore: transactions written together', () => {
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockServer = { categories: defaultCategories().map((c) => ({ ...c })) };
    mockBatches = [];
    mockNextWrite = () => Promise.resolve();
  });
  afterEach(() => jest.restoreAllMocks());

  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  const row = (id: string, data: object = {}) => ({ id, accountId: 'chq', date: '2026-10-01', amountCents: -100, description: id, categoryId: null, notes: '', source: 'csv', createdAt: 0, ...data });

  it('sends many updates as a batch per 450, all at once, and says if one is refused', async () => {
    const onRejected = jest.fn();
    const store = createFirestoreStore({} as Firestore, 'u1', { onRejected });
    let refuse: (e: Error) => void = () => undefined;
    // None confirms: each batch goes out without waiting for the one before.
    mockNextWrite = () => new Promise<void>((_, reject) => (refuse = reject));
    await store.updateTransactions(Array.from({ length: 1000 }, (_, i) => ({ id: `t${i}`, patch: { notDuplicate: true, notes: undefined } })));
    expect(mockBatches.map((b) => b.length)).toEqual([450, 450, 100]);
    expect(mockBatches[0][0]).toEqual(['update', 'transactions/t0', { notDuplicate: true }]);
    refuse(Object.assign(new Error('permission-denied'), { code: 'permission-denied' }));
    await settle();
    expect(onRejected).toHaveBeenCalledWith('Couldn’t save the transactions: the server refused it. The change was undone.');
    await expect(store.updateTransactions([{ id: 'costco#0', patch: {} }])).rejects.toThrow(/part of a split/);
  });

  it('frees the other side of a transfer in the same batch as the undone import’s row it links to', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    mockServer.transactions = [
      row('a', { importId: 'i1', transferId: 'v' }),
      row('b', { importId: 'i1', transferId: 'c' }),
      row('c', { importId: 'i1', transferId: 'b' }),
      row('v', { accountId: 'visa', amountCents: 100, transferId: 'a', categoryId: 'cc-payment', categoryBeforeTransfer: 'dining' }),
    ];
    mockServer.imports = [{ id: 'i1', accountId: 'chq', format: 'csv', fileName: 'chq.csv', count: 3, createdAt: 0 }];
    await store.undoImport('i1');
    expect(mockBatches).toEqual([
      [
        ['delete', 'transactions/a'],
        ['update', 'transactions/v', { transferId: null, categoryId: 'dining' }],
        ['delete', 'transactions/b'],
        ['delete', 'transactions/c'],
      ],
    ]);
  });

  it('never splits a deleted row and its freed other side across two batches', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    mockServer.transactions = [
      ...Array.from({ length: 449 }, (_, i) => row(`r${i}`, { accountId: 'old' })),
      row('last', { accountId: 'old', transferId: 'v' }),
      row('v', { accountId: 'visa', transferId: 'last', categoryId: 'transfer' }),
    ];
    mockServer.imports = [];
    await store.deleteAccount('old');
    expect(mockBatches.map((b) => b.length)).toEqual([449, 2]);
    expect(mockBatches[1]).toEqual([
      ['delete', 'transactions/last'],
      ['update', 'transactions/v', { transferId: null }],
    ]);
  });

  it('reads no partners or categories when nothing deleted is linked outside', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    mockServer = { transactions: [row('a', { importId: 'i1' })], imports: [] };
    await store.undoImport('i1');
    expect(mockBatches).toEqual([[['delete', 'transactions/a']]]);
  });

  it('adds the other side of a transfer and links the original in one batch, or links back a side that’s there', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    mockServer.transactions = [row('neo', { categoryId: 'shopping' })];
    const side: NewTransaction = { id: 'xfer-1', accountId: 'sav', date: '2026-10-01', amountCents: 100, description: 'Transfer from chq', categoryId: 'transfer', notes: '', source: 'transfer', transferId: 'neo' };
    const { id: sideId, ...data } = side;
    const original = { id: 'neo', patch: { transferId: 'xfer-1', categoryId: 'transfer', categoryBeforeTransfer: 'shopping' } };
    await store.addTransferSide(side, original);
    expect(mockBatches).toEqual([
      [
        ['set', `transactions/${sideId}`, { ...data, createdAt: expect.any(Number) }],
        ['update', 'transactions/neo', original.patch],
      ],
    ]);

    mockBatches = [];
    mockServer.transactions.push({ ...side, transferId: null, notes: 'kept' });
    await store.addTransferSide(side, original);
    expect(mockBatches).toEqual([
      [
        ['update', 'transactions/xfer-1', { transferId: 'neo' }],
        ['update', 'transactions/neo', original.patch],
      ],
    ]);

    mockBatches = [];
    mockServer.transactions = [mockServer.transactions[0], { ...side, transferId: 'someone-else' }];
    await expect(store.addTransferSide(side, original)).rejects.toThrow(SIDE_TAKEN);
    expect(mockBatches).toEqual([]);
  });

  it('reads the linked transactions and others by ID from the server', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    mockServer.transactions = [row('a', { transferId: 'b' }), row('b', { transferId: null }), row('c')];
    expect((await store.getLinkedTransactions()).map((t) => t.id)).toEqual(['a']);
    expect((await store.getTransactionsById(['c', 'gone'])).map((t) => t.id)).toEqual(['c']);
  });
});
