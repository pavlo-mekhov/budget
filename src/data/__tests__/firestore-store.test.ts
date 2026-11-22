import type { FirebaseApp } from 'firebase/app';
import type { Firestore } from 'firebase/firestore';

import { defaultCategories } from '@/lib/defaults';
import { sideIdFor, SIDE_TAKEN } from '@/lib/transfers';
import type { NewTransaction } from '@/lib/types';

import { createFirestoreStore } from '../firestore-store';

// Only what the background writes touch: each write returns the promise the test gives it.
let mockNextWrite: () => Promise<void> = () => Promise.resolve();
// The last listener a test's watch set up, to hand it snapshots.
type MockDoc = { id: string; data: () => object };
let mockSnapshot: ((snap: { docs: MockDoc[]; docChanges?: () => { type: string; doc: MockDoc }[] }) => void) | null = null;
let mockAutoId = 0;
// What the server holds, by collection name, for the reads that decide what's written (getDocsFromServer).
let mockServer: Record<string, { id: string; [field: string]: unknown }[]> = {};
// Each batch committed: its writes, as [kind, collection/ID, data].
let mockBatches: [string, string, unknown?][][] = [];
// The fields each updateDoc wrote.
const mockUpdates: unknown[] = [];
type MockFilter = { field: string; op: string; value: unknown };
jest.mock('firebase/firestore', () => {
  const name = (ref: { path: unknown[] }) => String(ref.path[ref.path.length - 1]);
  const key = (ref: { path: [{ path: unknown[] }, string] }) => `${name(ref.path[0])}/${ref.path[1]}`;
  return {
    collection: (...path: unknown[]) => ({ path }),
    // doc(collection) makes a new ID, as Firestore does.
    doc: (...path: unknown[]) => ({ path, id: path.length === 1 ? `auto${++mockAutoId}` : path[path.length - 1] }),
    setDoc: () => mockNextWrite(),
    updateDoc: (_ref: unknown, fields: unknown) => {
      mockUpdates.push(fields);
      return mockNextWrite();
    },
    deleteDoc: () => mockNextWrite(),
    deleteField: () => '<deleted>',
    documentId: () => '__id__',
    where: (field: string, op: string, value: unknown) => ({ field, op, value }),
    query: (col: { path: unknown[] }, ...filters: MockFilter[]) => ({ path: col.path, filters }),
    orderBy: (field: string, direction?: string) => ({ field, op: 'orderBy', value: direction }),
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
// What the callable functions answer, and the receipt uploads made and deleted.
let mockCallable: (data?: unknown) => Promise<{ data: unknown }> = () => Promise.resolve({ data: null });
const mockCalled: string[] = [];
const mockDeletedFiles: string[] = [];
jest.mock('firebase/functions', () => ({
  getFunctions: () => ({}),
  httpsCallable: (_f: unknown, name: string) => (data?: unknown) => {
    mockCalled.push(name);
    return mockCallable(data);
  },
}));
// The store loads these lazily (firebase-lazy.ts): hand it the mocks below.
jest.mock('../firebase-lazy', () => ({
  loadFunctions: () => Promise.resolve(jest.requireMock('firebase/functions')),
  loadStorage: () => Promise.resolve(jest.requireMock('firebase/storage')),
}));
jest.mock('firebase/storage', () => ({
  getStorage: () => ({}),
  ref: (_s: unknown, path: string) => ({ path }),
  uploadBytes: () => Promise.resolve(),
  deleteObject: (r: { path: string }) => {
    mockDeletedFiles.push(r.path);
    return Promise.resolve();
  },
}));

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

  it('waits for a row moved here to be stored, as it’s then deleted from where it was', async () => {
    const moved = { id: 't1', accountId: 'a1', date: '2026-10-01', amountCents: -100, description: 'x', categoryId: null, notes: '', source: 'csv' as const, createdAt: 1 };
    mockNextWrite = rejection('permission-denied');
    await expect(store.putTransaction(moved)).rejects.toMatchObject({ code: 'permission-denied' });
    mockNextWrite = () => new Promise<void>(() => {});
    const offline = store.putTransaction(moved);
    jest.advanceTimersByTime(15_000);
    await expect(offline).rejects.toThrow('Couldn’t reach the server');
    mockNextWrite = () => Promise.resolve();
    await expect(store.putTransaction(moved)).resolves.toBeUndefined();
  });

  it('puts a deleted row back whole, by its ID, with its other side linked back, without waiting for the server', async () => {
    mockNextWrite = () => new Promise<void>(() => {});
    mockBatches = [];
    const row = {
      id: 't1',
      accountId: 'chq',
      date: '2026-10-01',
      amountCents: -450,
      description: 'TIM HORTONS',
      categoryId: 'dining',
      notes: 'with Sam',
      source: 'csv' as const,
      importId: 'imp1',
      receiptId: 'r1',
      transferId: 'o1',
      createdAt: 1000,
      // A field an older version wrote, which the rules no longer take.
      legacyField: true,
    };
    await expect(store.restoreTransaction(row, { id: 'o1', patch: { transferId: 't1', categoryId: 'transfer' } })).resolves.toBeUndefined();
    const { id: _id, legacyField: _legacy, ...data } = row;
    // One write: the row and its other side come back together or not at all.
    expect(mockBatches).toEqual([
      [
        ['set', 'transactions/t1', data],
        ['update', 'transactions/o1', { transferId: 't1', categoryId: 'transfer' }],
      ],
    ]);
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
      docs: [doc('a', { year: 2026, categoryId: 'gas', cents: 100, createdAt: 1 }), doc('bad', { year: 2026, categoryId: 'gas', cents: 0, createdAt: 2 })],
    });
    expect(latest).toEqual(['a:100']);
    mockNextWrite = () => new Promise<void>(() => {});
    await store.updateReceiptLogEntry('a', { cents: 300 });
    expect(latest).toEqual(['a:300']);
    await store.deleteReceiptLogEntry('a');
    expect(latest).toEqual([]);
  });

  it('keeps two entries added in the same millisecond in the order they were added', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    let latest: string[] = [];
    store.watchReceiptLog((entries) => (latest = entries.map((e) => e.categoryId)));
    mockSnapshot!({ docs: [] });
    mockNextWrite = () => new Promise<void>(() => {});
    // auto9 then auto10: by ID alone, the second would sort first.
    mockAutoId = 8;
    const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      await store.addReceiptLogEntry({ year: 2026, categoryId: 'gas', cents: 100 });
      await store.addReceiptLogEntry({ year: 2026, categoryId: 'food', cents: 200 });
    } finally {
      now.mockRestore();
    }
    expect(latest).toEqual(['gas', 'food']);
  });

  it('shows the business a receipt is for at once, and none once it’s taken off', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    let latest: (string | null | undefined)[] = [];
    store.watchReceiptLog((entries) => (latest = entries.map((e) => e.businessId)));
    mockSnapshot!({ docs: [doc('a', { year: 2026, categoryId: 'gas', cents: 100, createdAt: 1 })] });
    mockNextWrite = () => new Promise<void>(() => {});
    await store.updateReceiptLogEntry('a', { businessId: 'studio' });
    expect(latest).toEqual(['studio']);
    await store.updateReceiptLogEntry('a', { businessId: null });
    expect(latest).toEqual([undefined]);
  });

  it('writes an edit’s own fields, not a scan or receipt this tab may have missed', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    store.watchReceiptLog(() => undefined);
    // This tab's copy, from before the scan was confirmed onto it on another device.
    mockSnapshot!({ docs: [doc('a', { year: 2026, month: 11, categoryId: 'gas', cents: -100, refundOf: 'b', createdAt: 1 })] });
    mockNextWrite = () => new Promise<void>(() => {});
    mockUpdates.length = 0;
    await store.updateReceiptLogEntry('a', { categoryId: 'food', cents: 300, businessId: null, note: 'fuel', refundOf: null });
    expect(mockUpdates).toEqual([{ year: 2026, categoryId: 'food', cents: 300, businessId: '<deleted>', note: 'fuel', refundOf: '<deleted>' }]);
  });

  it('refuses an entry the rules would refuse, before writing', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    await expect(store.addReceiptLogEntry({ year: 2026, categoryId: 'gas', cents: 0 })).rejects.toThrow(/can’t be saved/);
  });
});

describe('createFirestoreStore: transactions keep their objects across snapshots', () => {
  const row = (id: string, cents: number) => ({ id, data: () => ({ date: '2026-10-01', amountCents: cents, description: id }) });

  it('reads again only the rows a snapshot says changed, and drops removed ones', () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    const seen: { id: string; amountCents: number }[][] = [];
    store.watchTransactions({ from: '2026-10-01', to: '2026-10-31' }, (rows) => seen.push(rows));
    const a = row('a', 100);
    const b = row('b', 200);
    mockSnapshot!({ docs: [a, b], docChanges: () => [{ type: 'added', doc: a }, { type: 'added', doc: b }] });
    const b2 = row('b', 250);
    mockSnapshot!({ docs: [a, b2], docChanges: () => [{ type: 'modified', doc: b2 }] });
    expect(seen[1][0]).toBe(seen[0][0]);
    expect(seen[1][1]).not.toBe(seen[0][1]);
    expect(seen[1].map((t) => t.amountCents)).toEqual([100, 250]);
    mockSnapshot!({ docs: [b2], docChanges: () => [{ type: 'removed', doc: a }] });
    expect(seen[2].map((t) => t.id)).toEqual(['b']);
    expect(seen[2][0]).toBe(seen[1][1]);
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

  it('deletes the other sides the undone import’s auto-transfers added, but frees one a statement has since been found to have', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    const side = (of: string, data: object = {}) =>
      row(sideIdFor(of, 'tfsa'), { accountId: 'tfsa', amountCents: 100, source: 'transfer', importId: 'i1', transferId: of, categoryId: 'transfer', ...data });
    mockServer.transactions = [
      row('a', { importId: 'i1', transferId: sideIdFor('a', 'tfsa') }),
      side('a'),
      row('b', { importId: 'i1', transferId: sideIdFor('b', 'tfsa') }),
      side('b', { statementRowId: 'tfsa-row' }),
      // Linked by the user to another row since: theirs now.
      side('c', { transferId: 'x' }),
      row('x', { accountId: 'sav', transferId: sideIdFor('c', 'tfsa') }),
    ];
    mockServer.imports = [{ id: 'i1', accountId: 'chq', format: 'csv', fileName: 'chq.csv', count: 2, createdAt: 0 }];
    await store.undoImport('i1');
    expect(mockBatches).toEqual([
      [
        ['delete', 'transactions/a'],
        ['delete', `transactions/${sideIdFor('a', 'tfsa')}`],
        ['delete', 'transactions/b'],
        ['update', `transactions/${sideIdFor('b', 'tfsa')}`, { transferId: null }],
      ],
    ]);
  });

  it('hands a side a statement stood in for to that statement’s import, so undoing both takes it back in either order', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    const sideId = sideIdFor('a', 'tfsa');
    const side = (data: object) => row(sideId, { accountId: 'tfsa', amountCents: 100, source: 'transfer', categoryId: 'transfer', statementRowId: 'tfsa-oct', ...data });
    const source = { id: 'i1', accountId: 'chq', format: 'csv', fileName: 'chq.csv', count: 1, createdAt: 0 };
    const statement = { id: 'i2', accountId: 'tfsa', format: 'pdf', fileName: 'tfsa.pdf', count: 1, createdAt: 1, statementRows: { [sideId]: 'tfsa-oct' } };

    // The chequing import first: its row goes, and the side stays as the statement's row.
    mockServer.transactions = [row('a', { importId: 'i1', transferId: sideId }), side({ importId: 'i1', transferId: 'a' })];
    mockServer.imports = [source, statement, { id: 'i3', accountId: 'sav', format: 'csv', fileName: 'sav.csv', count: 1, createdAt: 2 }];
    await store.undoImport('i1');
    expect(mockBatches).toEqual([
      [
        ['delete', 'transactions/a'],
        ['update', `transactions/${sideId}`, { transferId: null }],
      ],
      [['update', `transactions/${sideId}`, { importId: 'i2' }]],
    ]);
    // Then the statement's: the side goes with it, as the row it skipped would have.
    mockBatches = [];
    mockServer.transactions = [side({ importId: 'i2', transferId: null }), row('tfsa-int', { accountId: 'tfsa', importId: 'i2' })];
    mockServer.imports = [statement];
    await store.undoImport('i2');
    expect(mockBatches).toEqual([[['delete', `transactions/${sideId}`], ['delete', 'transactions/tfsa-int']]]);

    // The statement's first: only its mark goes, and the side then goes with the chequing import.
    mockBatches = [];
    mockServer.transactions = [row('a', { importId: 'i1', transferId: sideId }), side({ importId: 'i1', transferId: 'a' }), row('tfsa-int', { accountId: 'tfsa', importId: 'i2' })];
    mockServer.imports = [source, statement];
    await store.undoImport('i2');
    expect(mockBatches).toEqual([[['delete', 'transactions/tfsa-int']], [['update', `transactions/${sideId}`, { statementRowId: '<deleted>' }]]]);
    mockBatches = [];
    mockServer.transactions = [row('a', { importId: 'i1', transferId: sideId }), side({ importId: 'i1', transferId: 'a', statementRowId: undefined })];
    mockServer.imports = [source];
    await store.undoImport('i1');
    expect(mockBatches).toEqual([[['delete', 'transactions/a'], ['delete', `transactions/${sideId}`]]]);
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

  it('reads one account’s transactions from the server', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    mockServer.transactions = [row('a', { accountId: 'chq' }), row('b', { accountId: 'tfsa' }), row('c', { accountId: 'chq' })];
    expect((await store.getAccountTransactions('chq')).map((t) => t.id)).toEqual(['a', 'c']);
  });

  it('reads the linked transactions and others by ID from the server', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    mockServer.transactions = [row('a', { transferId: 'b' }), row('b', { transferId: null }), row('c')];
    expect((await store.getLinkedTransactions()).map((t) => t.id)).toEqual(['a']);
    expect((await store.getTransactionsById(['c', 'gone'])).map((t) => t.id)).toEqual(['c']);
  });
});

describe('createFirestoreStore: your data', () => {
  const app = {} as FirebaseApp;
  const functionsError = (code: string, message: string) => () => Promise.reject(Object.assign(new Error(message), { code: `functions/${code}` }));
  beforeEach(() => {
    mockCalled.length = 0;
    mockNextWrite = () => Promise.resolve();
  });

  it('downloads what exportMyData answers, as JSON text', async () => {
    mockCallable = () => Promise.resolve({ data: { uid: 'u1', collections: { transactions: [] } } });
    const store = createFirestoreStore({} as Firestore, 'u1', {}, app);
    expect(JSON.parse(await store.exportMyData())).toEqual({ uid: 'u1', collections: { transactions: [] } });
    expect(mockCalled).toEqual(['exportMyData']);
  });

  it('says what the function said, or what to do when it said nothing', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {}, app);
    mockCallable = functionsError('failed-precondition', 'Sign in again, then delete your account within 5 minutes.');
    await expect(store.deleteMyData()).rejects.toThrow('Sign in again, then delete your account within 5 minutes.');
    mockCallable = functionsError('internal', 'internal');
    await expect(store.deleteMyData()).rejects.toThrow('Couldn’t delete everything. Check your connection and try again: what’s already gone stays gone.');
    mockCallable = functionsError('unavailable', 'unavailable');
    await expect(store.exportMyData()).rejects.toThrow('Couldn’t get your data. Check your connection and try again.');
    expect(mockCalled).toEqual(['deleteMyData', 'deleteMyData', 'exportMyData']);
  });

  it('needs a signed-in account', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    await expect(store.exportMyData()).rejects.toThrow('Downloading your data needs a signed-in account.');
    await expect(store.deleteMyData()).rejects.toThrow('Deleting your account needs a signed-in account.');
    expect(mockCalled).toEqual([]);
  });

  it('deletes an uploaded receipt’s file when its document can’t be written, and doesn’t read it', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockDeletedFiles.length = 0;
    mockNextWrite = () => Promise.reject(Object.assign(new Error('denied'), { code: 'permission-denied' }));
    const store = createFirestoreStore({} as Firestore, 'u1', {}, app);
    await expect(store.readReceipt('t1', { blob: {} as Blob, contentType: 'image/jpeg' })).rejects.toThrow();
    expect(mockDeletedFiles).toEqual([expect.stringMatching(/^users\/u1\/receipts\/[0-9a-f]{20}$/)]);
    expect(mockCalled).toEqual([]);
    jest.restoreAllMocks();
  });
});

describe('createFirestoreStore: invoice sync', () => {
  it('leaves out a payment the invoicing platform reversed, by its stored ID', () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    let latest: string[] = [];
    store.watchInvoicePayments((payments) => (latest = payments.map((p) => p.id)));
    const doc = (id: string, data: object) => ({ id, data: () => data });
    mockSnapshot!({
      docs: [
        doc('acme:pay1', { id: 'pay1', businessId: 'acme', amountCents: 100, reversedAt: 5, reversalReason: 'edited' }),
        doc('acme:pay1-r1', { id: 'pay1-r1', businessId: 'acme', amountCents: 80 }),
        doc('acme:pay2', { id: 'pay2', businessId: 'acme', amountCents: 50, reversedAt: null }),
      ],
    });
    expect(latest).toEqual(['pay1-r1', 'pay2']);
  });

  it('leaves out a void credit note, but keeps a void invoice', () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    const doc = (id: string, data: object) => ({ id, data: () => data });
    let notes: string[] = [];
    store.watchCreditNotes((rows) => (notes = rows.map((c) => c.id)));
    mockSnapshot!({
      docs: [
        doc('acme:cn1', { id: 'cn1', businessId: 'acme', status: 'issued', totalCents: 1130 }),
        doc('acme:cn2', { id: 'cn2', businessId: 'acme', status: 'void', totalCents: 2260 }),
      ],
    });
    expect(notes).toEqual(['cn1']);
    let invoices: string[] = [];
    store.watchInvoices((rows) => (invoices = rows.map((i) => i.id)));
    mockSnapshot!({ docs: [doc('acme:inv1', { id: 'inv1', businessId: 'acme', status: 'void' })] });
    expect(invoices).toEqual(['inv1']);
  });
});

describe('createFirestoreStore: projects', () => {
  beforeEach(() => {
    mockBatches = [];
    mockNextWrite = () => Promise.resolve();
  });

  it('writes documents whole with every field, deletes others in the same batch, and refuses a bad one before writing', async () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    await store.writeProjectDocs([
      { kind: 'timeEntries', put: { id: 'e1', projectId: 'p1', start: 10, end: null, note: '', createdAt: 1 } },
      { kind: 'projectCosts', delete: 'c1' },
    ]);
    expect(mockBatches).toEqual([
      [
        ['set', 'timeEntries/e1', { projectId: 'p1', start: 10, end: null, note: '', assign: null, createdAt: 1 }],
        ['delete', 'projectCosts/c1'],
      ],
    ]);
    await expect(store.writeProjectDocs([{ kind: 'timeEntries', put: { id: 'e2', projectId: 'p1', start: 10, end: 5, note: '', createdAt: 1 } }])).rejects.toThrow(/can’t be saved/);
    expect(mockBatches).toHaveLength(1);
  });

  it('reads documents with their defaults filled in, and leaves out ones that don’t hold up', () => {
    const store = createFirestoreStore({} as Firestore, 'u1', {});
    let seen: unknown[] = [];
    store.watchProjectDocs('projects', (rows) => (seen = rows));
    mockSnapshot!({
      docs: [
        { id: 'p1', data: () => ({ name: 'Kitchen', createdAt: 1 }) },
        { id: 'bad', data: () => ({ name: '', createdAt: 1 }) },
      ],
    });
    expect(seen).toEqual([{ id: 'p1', name: 'Kitchen', businessId: null, categoryId: null, hourlyRateCents: null, archived: false, createdAt: 1 }]);
  });
});
