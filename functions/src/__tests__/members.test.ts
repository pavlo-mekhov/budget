import { acceptProblem, joinUrl, memberName, normalizeEmail, ownerNamesOf, removedMembers } from '../members';
import { revokeReceiptLinks } from '../spaces';

const NOW = 1_800_000_000_000;
const invite = (patch: Record<string, unknown> = {}) => ({ email: 'sam@example.com', role: 'viewer', status: 'pending', expiresAt: NOW + 1000, ...patch });
const sam = { uid: 'sam', email: 'Sam@Example.com', verified: true };

describe('normalizeEmail', () => {
  it('trims and lowercases an address, and refuses what isn’t one', () => {
    expect(normalizeEmail('  Sam.Lee@Example.COM ')).toBe('sam.lee@example.com');
    expect(normalizeEmail('sam')).toBeNull();
    expect(normalizeEmail('sam @example.com')).toBeNull();
    expect(normalizeEmail(5)).toBeNull();
    expect(normalizeEmail(`${'a'.repeat(250)}@x.ca`)).toBeNull();
  });
});

describe('acceptProblem', () => {
  it('lets the invited address, confirmed, take a waiting invitation', () => {
    expect(acceptProblem(invite(), sam, NOW)).toEqual({ again: false });
  });

  it('refuses an address not confirmed, another address, and a missing token email', () => {
    expect(acceptProblem(invite(), { ...sam, verified: false }, NOW)).toMatchObject({ code: 'failed-precondition' });
    expect(acceptProblem(invite(), { ...sam, email: 'samlee@example.com' }, NOW)).toMatchObject({ code: 'permission-denied' });
    expect(acceptProblem(invite(), { ...sam, email: undefined }, NOW)).toMatchObject({ code: 'permission-denied' });
    // Exact match only: a Gmail dot alias is another address here.
    expect(acceptProblem(invite({ email: 'samlee@gmail.com' }), { ...sam, email: 'sam.lee@gmail.com' }, NOW)).toMatchObject({ code: 'permission-denied' });
  });

  it('refuses an invitation gone, withdrawn, used by someone else or expired', () => {
    expect(acceptProblem(undefined, sam, NOW)).toMatchObject({ code: 'not-found' });
    expect(acceptProblem(invite({ status: 'revoked' }), sam, NOW)).toMatchObject({ code: 'failed-precondition' });
    expect(acceptProblem(invite({ status: 'accepted', acceptedBy: 'other' }), sam, NOW)).toMatchObject({ code: 'failed-precondition' });
    expect(acceptProblem(invite({ expiresAt: NOW }), sam, NOW)).toMatchObject({ code: 'failed-precondition' });
  });

  it('answers a second acceptance by the same person as done', () => {
    expect(acceptProblem(invite({ status: 'accepted', acceptedBy: 'sam' }), sam, NOW)).toEqual({ again: true });
  });
});

describe('the rest', () => {
  it('links to the app’s join screen with the business and the invitation', () => {
    expect(joinUrl('biz1', 'inv_2')).toBe('https://mekhov-budget.web.app/join?b=biz1&i=inv_2');
  });

  it('names the owner’s e-Transfers by their display name and other names, once each', () => {
    expect(ownerNamesOf('Pat Lee', ['Patricia Lee', '', 'Pat Lee', 5])).toEqual(['Pat Lee', 'Patricia Lee']);
    expect(ownerNamesOf(undefined, undefined)).toEqual([]);
  });

  it('lists a new member by their profile name, else their account’s, else their email', () => {
    expect(memberName(' Sam ', 'Samuel', 'sam@example.com')).toBe('Sam');
    expect(memberName('', 'Samuel', 'sam@example.com')).toBe('Samuel');
    expect(memberName(undefined, undefined, 'sam@example.com')).toBe('sam');
  });
});

describe('removedMembers', () => {
  const business = (...uids: string[]) => ({ members: Object.fromEntries(uids.map((u) => [u, { role: u === 'owen' ? 'owner' : 'viewer' }])) });

  it('names whoever was in the members map before and isn’t after', () => {
    expect(removedMembers(business('owen', 'sam', 'kim'), business('owen', 'kim'))).toEqual(['sam']);
    expect(removedMembers(business('owen', 'sam'), business('owen'))).toEqual(['sam']);
  });

  it('names nobody for a join, a role change, or any other edit', () => {
    expect(removedMembers(business('owen'), business('owen', 'sam'))).toEqual([]);
    expect(removedMembers(business('owen', 'sam'), { members: { owen: { role: 'owner' }, sam: { role: 'editor' } } })).toEqual([]);
    expect(removedMembers(business('owen', 'sam'), { ...business('owen', 'sam'), name: 'Renamed' })).toEqual([]);
  });

  it('copes with a document with no members map on either side', () => {
    expect(removedMembers(undefined, business('owen'))).toEqual([]);
    expect(removedMembers(business('owen', 'sam'), undefined)).toEqual(['owen', 'sam']);
    expect(removedMembers({ members: 'x' }, {})).toEqual([]);
  });
});

describe('revokeReceiptLinks', () => {
  it('gives every receipt file of the business, and only those, a new download token', async () => {
    const tokens = new Map<string, string>();
    const files = Array.from({ length: 45 }, (_, i) => ({
      name: `businesses/b1/receipts/r${i}`,
      setMetadata: jest.fn(async ({ metadata }: { metadata: { firebaseStorageDownloadTokens: string } }) => {
        tokens.set(`r${i}`, metadata.firebaseStorageDownloadTokens);
      }),
    }));
    const getFiles = jest.fn(async () => [files]);
    const count = await revokeReceiptLinks({ getFiles } as never, 'businesses/b1');
    expect(getFiles).toHaveBeenCalledWith({ prefix: 'businesses/b1/receipts/' });
    expect(count).toBe(45);
    expect(files.every((f) => f.setMetadata.mock.calls.length === 1)).toBe(true);
    // A fresh, distinct token each: the old one (the link) no longer matches.
    expect(new Set(tokens.values()).size).toBe(45);
  });
});
