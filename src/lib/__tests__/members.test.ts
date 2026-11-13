import {
  accessLabel,
  accountEditable,
  editableBusinesses,
  filedElsewhere,
  filingBusiness,
  inviteEmail,
  joinParams,
  landsOnBusiness,
  learnsRules,
  membersOf,
  moneyHolder,
  moveTargets,
  namesFor,
  ownAccounts,
  ownerChoices,
  ownerNamesUpdate,
  ownRows,
  partialRegistration,
  pendingInvites,
  registrantBusinesses,
  rowEditable,
  sameMoneyRows,
  withFormerMembers,
} from '../members';
import type { BusinessAccess, Role, Transaction } from '../types';

const biz = (id: string, role: Role, patch: Partial<BusinessAccess> = {}): BusinessAccess => ({
  id,
  name: id.toUpperCase(),
  role,
  ownerUid: role === 'owner' ? 'me' : 'pat',
  ownerName: role === 'owner' ? 'Me' : 'Pat',
  hst: null,
  shared: role !== 'owner',
  ...patch,
});

const mine = biz('mine', 'owner');
const books = biz('books', 'editor');
const reads = biz('reads', 'viewer');
const businesses = [mine, books, reads];

describe('ownAccounts and ownRows', () => {
  const accounts = [
    { id: 'chq', businessId: null },
    { id: 'mine-chq', businessId: 'mine' },
    { id: 'books-chq', businessId: 'books' },
    { id: 'reads-chq', businessId: 'reads' },
    // A business deleted (legacy mode): the account counts as the user's, as businessOf treats it.
    { id: 'old', businessId: 'gone' },
  ];

  it('keeps personal accounts and those of businesses the user owns, not those shared with them', () => {
    expect(ownAccounts(accounts, businesses).map((a) => a.id)).toEqual(['chq', 'mine-chq', 'old']);
  });

  it('keeps only the rows on those accounts, so a member’s budget never counts a shared business’s money', () => {
    const ids = new Set(ownAccounts(accounts, businesses).map((a) => a.id));
    const rows = [
      { id: 'a', accountId: 'chq' },
      // The owner's own money paid from the shared business's account (businessId null) is still theirs.
      { id: 'b', accountId: 'books-chq', businessId: null },
      { id: 'c', accountId: 'mine-chq' },
    ];
    expect(ownRows(rows, ids).map((t) => t.id)).toEqual(['a', 'c']);
  });
});

describe('who may change what', () => {
  const roleOf = (id: string) => businesses.find((b) => b.id === id)?.role ?? null;

  it('lets the owner and a bookkeeper change a business’s rows, and not an accountant', () => {
    expect(accountEditable({ businessId: null }, roleOf)).toBe(true);
    expect(accountEditable({ businessId: 'mine' }, roleOf)).toBe(true);
    expect(accountEditable({ businessId: 'books' }, roleOf)).toBe(true);
    expect(accountEditable({ businessId: 'reads' }, roleOf)).toBe(false);
    expect(accountEditable(undefined, roleOf)).toBe(true);
  });

  it('offers to file money only to businesses the user owns or keeps the books of', () => {
    expect(editableBusinesses(businesses).map((b) => b.id)).toEqual(['mine', 'books']);
    // On the user's personal account: personal, or any business they may file to (a mirror copies it there).
    expect(ownerChoices(undefined, businesses, '').map((c) => c.value)).toEqual(['', 'mine', 'books']);
  });

  it('on a business’s account the user owns: only their own businesses, as the row stays in that business', () => {
    const also = biz('also', 'owner');
    expect(ownerChoices(mine, [...businesses, also], 'mine').map((c) => c.value)).toEqual(['', 'mine', 'also']);
    // One filed to a business they keep the books for before stays shown.
    expect(ownerChoices(mine, businesses, 'books').map((c) => c.value)).toEqual(['', 'mine', 'books']);
  });

  it('on a business’s account a bookkeeper keeps: only that business, or its owner’s own', () => {
    expect(ownerChoices(books, businesses, 'books')).toEqual([
      { value: '', label: 'Pat’s own' },
      { value: 'books', label: 'BOOKS' },
    ]);
  });

  it('moves a row only within a business the user keeps the books for, and the user’s own only among their own', () => {
    const accounts = [
      { id: 'chq', businessId: null },
      { id: 'mine-chq', businessId: 'mine' },
      { id: 'books-chq', businessId: 'books' },
      { id: 'books-visa', businessId: 'books' },
      { id: 'reads-chq', businessId: 'reads' },
    ];
    const ids = (from: { businessId: string | null } | undefined) => moveTargets(accounts, from, roleOf).map((a) => a.id);
    // A new row goes on any account the user may change.
    expect(ids(undefined)).toEqual(['chq', 'mine-chq', 'books-chq', 'books-visa']);
    expect(ids({ businessId: 'books' })).toEqual(['books-chq', 'books-visa']);
    expect(ids({ businessId: null })).toEqual(['chq', 'mine-chq']);
    expect(ids({ businessId: 'mine' })).toEqual(['chq', 'mine-chq']);
  });

  it('pairs transfers only within one person’s money: the user’s own, or one shared business’s', () => {
    expect(moneyHolder({ businessId: null }, roleOf)).toBe('');
    expect(moneyHolder({ businessId: 'mine' }, roleOf)).toBe('');
    expect(moneyHolder({ businessId: 'gone' }, roleOf)).toBe('');
    expect(moneyHolder(undefined, roleOf)).toBe('');
    expect(moneyHolder({ businessId: 'books' }, roleOf)).toBe('books');
    expect(moneyHolder({ businessId: 'reads' }, roleOf)).toBe('reads');
  });

  it('files money with the categories and rules of the person whose it is', () => {
    // A row filed to a business: that business's, whoever's account it's on (a personal purchase for a business the
    // user keeps the books of is filed with its owner's).
    expect(filingBusiness('books', { businessId: null }, roleOf)).toBe('books');
    expect(filingBusiness('mine', { businessId: 'mine' }, roleOf)).toBe('mine');
    // The owner's own money on a shared business's account is theirs, not the user's.
    expect(filingBusiness('', { businessId: 'books' }, roleOf)).toBe('books');
    expect(filingBusiness(null, { businessId: 'reads' }, roleOf)).toBe('reads');
    // The user's own money, on any of their own accounts.
    expect(filingBusiness(null, { businessId: null }, roleOf)).toBeNull();
    expect(filingBusiness('', { businessId: 'mine' }, roleOf)).toBeNull();
    expect(filingBusiness(null, undefined, roleOf)).toBeNull();
  });

  it('learns no rule from the owner’s own money on a business the user keeps the books of', () => {
    // Saved in the business's space, it would replace the owner's personal rule of the same ID.
    expect(learnsRules('', { businessId: 'books' }, roleOf)).toBe(false);
    expect(learnsRules(null, { businessId: 'books' }, roleOf)).toBe(false);
    // The business's money there, and the user's own money anywhere, still do.
    expect(learnsRules('books', { businessId: 'books' }, roleOf)).toBe(true);
    expect(learnsRules('', { businessId: 'mine' }, roleOf)).toBe(true);
    expect(learnsRules(null, { businessId: null }, roleOf)).toBe(true);
    expect(learnsRules('books', { businessId: null }, roleOf)).toBe(true);
  });

  it('re-files with a rule only the same person’s money, on rows the user may change', () => {
    const accountsById = new Map([
      ['chq', { businessId: null }],
      ['mine-chq', { businessId: 'mine' }],
      ['books-visa', { businessId: 'books' }],
      ['books-chq', { businessId: 'books' }],
      ['reads-chq', { businessId: 'reads' }],
    ]);
    const row = (id: string, accountId: string, source: Transaction['source'] = 'manual') => ({ id, accountId, source });
    const rows = [
      row('own', 'chq'),
      row('own-biz', 'mine-chq'),
      // The shared business's owner's money, filed as no business's or the business's.
      row('owners', 'books-visa'),
      row('business', 'books-chq'),
      row('read-only', 'reads-chq'),
      row('mirror', 'books-chq', 'mirror'),
    ];
    const ids = (accountId: string) => sameMoneyRows(rows, accountsById.get(accountId), accountsById, roleOf).map((t) => t.id);
    // The user's own rows never re-file the owner's of a business they keep the books for, nor the reverse.
    expect(ids('chq')).toEqual(['own', 'own-biz']);
    expect(ids('mine-chq')).toEqual(['own', 'own-biz']);
    expect(ids('books-visa')).toEqual(['owners', 'business']);
  });

  it('leaves a row its owner filed to another of their businesses to the owner (firestore.rules rowOwnerAllowed)', () => {
    const accountsById = new Map([
      ['chq', { businessId: null }],
      ['mine-chq', { businessId: 'mine' }],
      ['books-chq', { businessId: 'books' }],
      ['reads-chq', { businessId: 'reads' }],
    ]);
    const editable = (accountId: string, businessId?: string | null) => rowEditable({ accountId, businessId }, accountsById, roleOf);
    // On a business the user keeps the books for: its own rows and its owner's own, not one filed to another of the
    // owner's businesses, whether the user can open that one or not.
    expect(editable('books-chq')).toBe(true);
    expect(editable('books-chq', null)).toBe(true);
    expect(editable('books-chq', 'books')).toBe(true);
    expect(editable('books-chq', 'pats-other')).toBe(false);
    expect(editable('books-chq', 'reads')).toBe(false);
    expect(filedElsewhere({ businessId: 'pats-other' }, { businessId: 'books' }, roleOf)).toBe(true);
    // The owner may file their money anywhere; the user's personal rows are theirs.
    expect(editable('mine-chq', 'books')).toBe(true);
    expect(editable('chq', 'books')).toBe(true);
    expect(filedElsewhere({ businessId: 'books' }, { businessId: 'mine' }, roleOf)).toBe(false);
    // An accountant changes none.
    expect(editable('reads-chq', null)).toBe(false);
    // Nor does a rule re-file it.
    const rows = [
      { id: 'business', accountId: 'books-chq', source: 'manual' as const },
      { id: 'elsewhere', accountId: 'books-chq', source: 'manual' as const, businessId: 'pats-other' },
    ];
    expect(sameMoneyRows(rows, accountsById.get('books-chq'), accountsById, roleOf).map((t) => t.id)).toEqual(['business']);
  });

  it('recognises the owner’s e-Transfers on a shared business’s account, the user’s own elsewhere', () => {
    const list = [mine, biz('books', 'editor', { ownerNames: ['Pat Doe', 'Patricia Doe'] }), reads];
    const own = ['Jane Smith'];
    expect(namesFor({ businessId: 'books' }, list, own)).toEqual(['Pat Doe', 'Patricia Doe']);
    // An accountant imports nothing, but the names are still the owner's, never the user's.
    expect(namesFor({ businessId: 'reads' }, list, own)).toEqual([]);
    expect(namesFor({ businessId: 'mine' }, list, own)).toBe(own);
    expect(namesFor({ businessId: null }, list, own)).toBe(own);
    expect(namesFor({ businessId: 'gone' }, list, own)).toBe(own);
    expect(namesFor(undefined, list, own)).toBe(own);
  });

  it('copies the owner’s names to their business only when its copy is behind their profile', () => {
    const current = { ownerName: 'Pavlo', ownerNames: ['Pavlo'] };
    expect(ownerNamesUpdate(current, { displayName: 'Pavlo' })).toBeNull();
    expect(ownerNamesUpdate(current, { displayName: 'Pavlo', ownNames: ['Pavlo Mekhov'] })).toEqual({ ownerName: 'Pavlo', ownerNames: ['Pavlo', 'Pavlo Mekhov'] });
    expect(ownerNamesUpdate(current, { displayName: 'Pavlo M' })).toEqual({ ownerName: 'Pavlo M', ownerNames: ['Pavlo M'] });
    // As the functions write it (ownerNamesOf): no blanks, no repeats, so a copy they made isn't written again.
    expect(ownerNamesUpdate({ ownerName: 'Pat Lee', ownerNames: ['Pat Lee', 'Patricia Lee'] }, { displayName: 'Pat Lee', ownNames: ['Patricia Lee', ' ', 'Pat Lee'] })).toBeNull();
    // A business made before ownerNames, and a profile without a name, which keeps the business's name for the owner.
    expect(ownerNamesUpdate({ ownerName: 'Pat' }, { displayName: 'Pat' })).toEqual({ ownerName: 'Pat', ownerNames: ['Pat'] });
    expect(ownerNamesUpdate({ ownerName: 'Pat', ownerNames: ['Pat'] }, { displayName: '' })).toBeNull();
  });

  it('still shows the owner a row has, where it couldn’t be picked now', () => {
    expect(ownerChoices(undefined, businesses, 'reads').map((c) => c.value)).toEqual(['', 'mine', 'books', 'reads']);
  });
});

describe('GST/HST across owners', () => {
  it('covers one registrant’s businesses on a return', () => {
    const other = biz('other', 'editor');
    expect(registrantBusinesses([...businesses, other], books).map((b) => b.id)).toEqual(['books', 'reads', 'other']);
    expect(registrantBusinesses(businesses, mine).map((b) => b.id)).toEqual(['mine']);
  });

  it('says a member sees part of the owner’s return when the registration covers more', () => {
    expect(partialRegistration({ ...books, registrationCovers: 3 }, 2)).toBe('Pat');
    expect(partialRegistration({ ...books, registrationCovers: 2 }, 2)).toBeNull();
    expect(partialRegistration({ ...mine, registrationCovers: 3 }, 1)).toBeNull();
    expect(partialRegistration(books, 1)).toBeNull();
  });
});

describe('invitations', () => {
  it('lists the ones still open, soonest to expire first', () => {
    const invites = [
      { id: 'late', status: 'pending' as const, expiresAt: 300 },
      { id: 'soon', status: 'pending' as const, expiresAt: 200 },
      { id: 'expired', status: 'pending' as const, expiresAt: 100 },
      { id: 'used', status: 'accepted' as const, expiresAt: 400 },
      { id: 'withdrawn', status: 'revoked' as const, expiresAt: 400 },
    ];
    expect(pendingInvites(invites, 150).map((i) => i.id)).toEqual(['soon', 'late']);
  });

  it('stores an address trimmed and lowercased, and refuses what isn’t one', () => {
    expect(inviteEmail(' Sam@Example.com ')).toBe('sam@example.com');
    expect(inviteEmail('sam@')).toBeNull();
  });

  it('reads the join link’s business and invitation, and refuses a broken one', () => {
    expect(joinParams('b1', 'i_2')).toEqual({ businessId: 'b1', inviteId: 'i_2' });
    expect(joinParams(['b1'], ['i2'])).toEqual({ businessId: 'b1', inviteId: 'i2' });
    expect(joinParams('b1', undefined)).toBeNull();
    expect(joinParams('../x', 'i2')).toBeNull();
  });
});

describe('labels and landing', () => {
  it('says whose a business is', () => {
    expect(accessLabel(mine)).toBe('Owner');
    expect(accessLabel(books)).toBe('Shared by Pat · Bookkeeper');
    expect(accessLabel(reads)).toBe('Shared by Pat · Accountant');
  });

  it('lists the owner first, then the others by name', () => {
    const m = (role: Role, name: string) => ({ role, name, email: null, since: 1, addedBy: 'me' });
    expect(membersOf({ z: m('viewer', 'Zoe'), a: m('editor', 'Sam'), o: m('owner', 'Pat'), b: m('editor', 'Ann') }).map((x) => x.uid)).toEqual(['o', 'b', 'a', 'z']);
    expect(membersOf(undefined)).toEqual([]);
  });

  it('opens on the Business tab for someone with no accounts of their own and a business', () => {
    expect(landsOnBusiness([{ businessId: 'books' }], [books])).toBe(true);
    expect(landsOnBusiness([], [books])).toBe(true);
    expect(landsOnBusiness([{ businessId: null }, { businessId: 'books' }], [books])).toBe(false);
    expect(landsOnBusiness([], [])).toBe(false);
  });
});

describe('mirrors of members’ purchases', () => {
  it('counts a member’s purchase for a business the user owns in the user’s plan, and none for one shared with them', () => {
    const rows = [
      { id: 'own', accountId: 'chq' },
      { id: 'for-mine', accountId: 'paid-by:mine:sam:CAD', businessId: 'mine', source: 'mirror' as const },
      { id: 'for-books', accountId: 'paid-by:books:pat:CAD', businessId: 'books', source: 'mirror' as const },
    ];
    expect(ownRows(rows, new Set(['chq']), new Set(['mine'])).map((t) => t.id)).toEqual(['own', 'for-mine']);
    expect(ownRows(rows, new Set(['chq'])).map((t) => t.id)).toEqual(['own']);
  });

  it('names the account of a member removed since, in a business the user opens', () => {
    const byId = withFormerMembers(new Map([['chq', { id: 'chq', name: 'Chequing', institution: '', type: 'chequing' as const, currency: 'CAD' as const, balanceCents: 0, balanceUpdatedAt: null, createdAt: 0 }]]), new Set(['mine']));
    expect(byId.get('chq')?.name).toBe('Chequing');
    expect(byId.get('paid-by:mine:gone:USD')).toEqual(expect.objectContaining({ name: 'Paid personally by a former member', businessId: 'mine', currency: 'USD' }));
    expect(byId.has('paid-by:mine:gone:CAD')).toBe(true);
    expect(byId.get('paid-by:other:gone:CAD')).toBeUndefined();
    expect(byId.get('nope')).toBeUndefined();
  });
});
