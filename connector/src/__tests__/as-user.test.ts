/**
 * Signing in as the person (data/as-user.ts): only an account that's gone or switched off makes a connection
 * unusable (and so revoked, mcp/endpoint.ts). Any other failure to look it up is an ordinary error.
 */
import { AccountUnavailableError, drop, firestoreAs } from '../data/as-user';

const mockGetUser = jest.fn();

jest.mock('firebase-admin/auth', () => ({ getAuth: () => ({ getUser: mockGetUser, createCustomToken: async () => 'custom-token' }) }));
jest.mock('firebase/app', () => ({ initializeApp: () => ({}), deleteApp: async () => undefined }));
jest.mock('firebase/auth', () => ({ getAuth: () => ({}), connectAuthEmulator: () => undefined, signInWithCustomToken: async () => undefined }));
jest.mock('firebase/firestore', () => ({ getFirestore: (app: unknown) => ({ app }), connectFirestoreEmulator: () => undefined }));

/** An error as the Admin SDK throws it. */
const authError = (code: string) => Object.assign(new Error(code), { code });

let n = 0;
const connect = () => {
  const grantId = `grant-${++n}`;
  return firestoreAs('alice', grantId, ['budget.read'], 'key').finally(() => drop(grantId));
};

beforeAll(() => {
  process.env.GCLOUD_PROJECT = 'demo-budget';
});

beforeEach(() => mockGetUser.mockReset());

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
