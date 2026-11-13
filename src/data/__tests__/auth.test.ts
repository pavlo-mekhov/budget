import { tokenVerified } from '../auth';

// Only the helper is under test: none of the provider's Firebase modules are loaded.
jest.mock('firebase/auth', () => ({}));
jest.mock('firebase/firestore', () => ({}));
jest.mock('../firebase', () => ({ isFirebaseConfigured: false }));
jest.mock('../firestore-store', () => ({}));
jest.mock('@/components/confirm', () => ({}));
jest.mock('@/components/save-error', () => ({}));

/** A signed-in user whose account says `account`, holding a token that says `held` (a new one says `fresh`). */
function user(account: boolean, held: boolean, fresh = account) {
  const getIdTokenResult = jest.fn(async (force?: boolean) => ({ claims: { email_verified: force ? fresh : held } }));
  return { emailVerified: account, getIdTokenResult: getIdTokenResult as never, calls: getIdTokenResult };
}

describe('tokenVerified', () => {
  it('gets a new token when the account says confirmed and the one held, from before the link was opened, doesn’t', async () => {
    const u = user(true, false);
    expect(await tokenVerified(u)).toBe(true);
    expect(u.calls).toHaveBeenLastCalledWith(true);
  });

  it('keeps the token held when it says so already, and asks for none while unconfirmed', async () => {
    const confirmed = user(true, true);
    expect(await tokenVerified(confirmed)).toBe(true);
    expect(confirmed.calls).toHaveBeenCalledTimes(1);
    const not = user(false, false);
    expect(await tokenVerified(not)).toBe(false);
    expect(not.calls).not.toHaveBeenCalled();
  });
});
