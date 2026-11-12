import type { Firestore } from 'firebase/firestore';

import { createFirestoreStore } from '../firestore-store';

// Only what the background writes touch: each write returns the promise the test gives it.
let mockNextWrite: () => Promise<void> = () => Promise.resolve();
// The last listener a test's watch set up, to hand it snapshots.
type MockDoc = { id: string; data: () => object };
let mockSnapshot: ((snap: { docs: MockDoc[]; docChanges?: () => { type: string; doc: MockDoc }[] }) => void) | null = null;
let mockAutoId = 0;
jest.mock('firebase/firestore', () => ({
  collection: (...path: unknown[]) => ({ path }),
  // doc(collection) makes a new ID, as Firestore does.
  doc: (...path: unknown[]) => ({ path, id: path.length === 1 ? `auto${++mockAutoId}` : path[path.length - 1] }),
  setDoc: () => mockNextWrite(),
  updateDoc: () => mockNextWrite(),
  deleteDoc: () => mockNextWrite(),
  query: (...args: unknown[]) => ({ args }),
  where: (...args: unknown[]) => ({ args }),
  orderBy: (...args: unknown[]) => ({ args }),
  onSnapshot: (_q: unknown, next: typeof mockSnapshot) => {
    mockSnapshot = next;
    return () => undefined;
  },
}));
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
