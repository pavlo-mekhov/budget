import type { Firestore } from 'firebase/firestore';

import { createFirestoreStore } from '../firestore-store';

// Only what the background writes touch: each write returns the promise the test gives it.
let mockNextWrite: () => Promise<void> = () => Promise.resolve();
jest.mock('firebase/firestore', () => ({
  collection: (...path: unknown[]) => ({ path }),
  doc: (...path: unknown[]) => ({ path }),
  setDoc: () => mockNextWrite(),
  updateDoc: () => mockNextWrite(),
  deleteDoc: () => mockNextWrite(),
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
