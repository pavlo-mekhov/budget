/**
 * Signing in as the person (data/as-user.ts): only an account that's gone or switched off makes a connection
 * unusable (and so revoked, mcp/endpoint.ts). Any other failure to look it up is an ordinary error. A session isn't
 * deleted while a call still uses it.
 */
import { AccountUnavailableError, drop, firestoreAs } from '../data/as-user';

const mockGetUser = jest.fn();
const mockDeleteApp = jest.fn(async (_app: unknown) => undefined);

jest.mock('firebase-admin/auth', () => ({ getAuth: () => ({ getUser: mockGetUser, createCustomToken: async () => 'custom-token' }) }));
jest.mock('firebase/app', () => ({ initializeApp: (_options: unknown, name: string) => ({ name }), deleteApp: (app: unknown) => mockDeleteApp(app) }));
jest.mock('firebase/auth', () => ({ getAuth: () => ({}), connectAuthEmulator: () => undefined, signInWithCustomToken: async () => undefined }));
jest.mock('firebase/firestore', () => ({ getFirestore: (app: unknown) => ({ app }), connectFirestoreEmulator: () => undefined }));

/** An error as the Admin SDK throws it. */
const authError = (code: string) => Object.assign(new Error(code), { code });

let n = 0;
const connect = () => {
  const grantId = `grant-${++n}`;
  const { db, release } = firestoreAs('alice', grantId, ['budget.read'], 'key');
  return db.finally(() => {
    release();
    drop(grantId);
  });
};

beforeAll(() => {
  process.env.GCLOUD_PROJECT = 'demo-budget';
});

beforeEach(() => {
  mockGetUser.mockReset();
  mockDeleteApp.mockClear();
});

afterEach(() => jest.restoreAllMocks());

test('an account that is gone makes the connection unusable', async () => {
  mockGetUser.mockRejectedValue(authError('auth/user-not-found'));
  await expect(connect()).rejects.toBeInstanceOf(AccountUnavailableError);
});

test('an account switched off makes the connection unusable', async () => {
  mockGetUser.mockResolvedValue({ uid: 'alice', disabled: true });
  await expect(connect()).rejects.toBeInstanceOf(AccountUnavailableError);
});

test('any other failure to look the account up is passed on as it is', async () => {
  const outage = authError('auth/internal-error');
  mockGetUser.mockRejectedValue(outage);
  const failed = connect();
  await expect(failed).rejects.toBe(outage);
  await expect(failed).rejects.not.toBeInstanceOf(AccountUnavailableError);
});

test('an account that is there signs in', async () => {
  mockGetUser.mockResolvedValue({ uid: 'alice', disabled: false });
  await expect(connect()).resolves.toBeDefined();
});

describe('a session in use', () => {
  beforeEach(() => mockGetUser.mockResolvedValue({ uid: 'alice', disabled: false }));

  test('started again after 30 minutes is deleted only once the call using it is done', async () => {
    const grantId = `grant-${++n}`;
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const first = firestoreAs('alice', grantId, ['budget.read'], 'key');
    const firstDb = await first.db;
    now.mockReturnValue(1_000_000 + 30 * 60_000);
    const second = firestoreAs('alice', grantId, ['budget.read'], 'key');
    expect(await second.db).not.toBe(firstDb);
    expect(mockDeleteApp).not.toHaveBeenCalled();

    first.release();
    expect(mockDeleteApp).toHaveBeenCalledWith(firstDb.app);
    second.release();
    drop(grantId);
  });

  test('dropped is deleted only once the call using it is done, and only once', async () => {
    const grantId = `grant-${++n}`;
    const session = firestoreAs('alice', grantId, ['budget.read'], 'key');
    const db = await session.db;
    drop(grantId);
    expect(mockDeleteApp).not.toHaveBeenCalled();
    session.release();
    session.release();
    expect(mockDeleteApp).toHaveBeenCalledTimes(1);
    expect(mockDeleteApp).toHaveBeenCalledWith(db.app);
  });

  test('dropped while it was still signing in is deleted once it has, and its call is done', async () => {
    const grantId = `grant-${++n}`;
    const session = firestoreAs('alice', grantId, ['budget.read'], 'key');
    drop(grantId);
    const db = await session.db;
    expect(mockDeleteApp).not.toHaveBeenCalled();
    session.release();
    expect(mockDeleteApp).toHaveBeenCalledWith(db.app);
  });

  test('still in use is kept for the next call', async () => {
    const grantId = `grant-${++n}`;
    const first = firestoreAs('alice', grantId, ['budget.read'], 'key');
    const second = firestoreAs('alice', grantId, ['budget.read'], 'key');
    expect(await second.db).toBe(await first.db);
    first.release();
    second.release();
    expect(mockDeleteApp).not.toHaveBeenCalled();
    drop(grantId);
    expect(mockDeleteApp).toHaveBeenCalledTimes(1);
  });
});
