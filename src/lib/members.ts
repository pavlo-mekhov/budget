import { isMirror } from './mirrors';
import { ownNamesOf, type Account, type BusinessAccess, type Invite, type Member, type Profile, type Role, type Transaction } from './types';

/**
 * Shared businesses' members as the app shows them: role names, who may change what, and which money is the user's
 * own (a member's household budget, net worth and forecast never count a business they only help with).
 */

/** The roles as the app names them: an editor is a bookkeeper, a viewer an accountant. */
export const ROLE_LABELS: Record<Role, string> = { owner: 'Owner', editor: 'Bookkeeper', viewer: 'Accountant' };

/** What each role a member can be given may do, for the Members sheet's picker. */
export const ROLE_HINTS: Record<Exclude<Role, 'owner'>, string> = {
  editor: 'Imports, files and splits the business’s money, links transfers, adds accounts.',
  viewer: 'Reads everything in the business and downloads the year-end pack; changes nothing.',
};

/** Said where a viewer would otherwise find a button that changes something. */
export const READ_ONLY_NOTE = 'Only the owner or a bookkeeper can change this.';

/** Can someone with this role change a business's money (owner or bookkeeper)? */
export const canEditAs = (role: Role | null | undefined): boolean => role === 'owner' || role === 'editor';

/** How a business's row in Settings says whose it is: "Owner", or "Shared by Pavlo · Bookkeeper". */
export function accessLabel(b: Pick<BusinessAccess, 'role' | 'shared' | 'ownerName'>): string {
  return b.shared ? `Shared by ${b.ownerName || 'someone'} · ${ROLE_LABELS[b.role]}` : ROLE_LABELS.owner;
}

/**
 * The businesses whose money the user may file: where they're the owner or a bookkeeper. What the "Belongs to"
 * pickers offer: an accountant can't move money into a business, and a bookkeeper can't say a row is another
 * business's they can't open (firestore.rules refuses both).
 */
export function editableBusinesses<T extends Pick<BusinessAccess, 'role'>>(businesses: T[]): T[] {
  return businesses.filter((b) => canEditAs(b.role));
}

/**
 * The user's own accounts: personal ones and those of the businesses they own. Not those of a business shared with
 * them, whose money is its owner's: it stays out of the member's household budget, net worth and cash-flow forecast.
 * An account naming a business the user can't open (one deleted, in legacy mode) is theirs, as businessOf treats it.
 */
export function ownAccounts<T extends Pick<Account, 'businessId'>>(accounts: T[], businesses: Pick<BusinessAccess, 'id' | 'role'>[]): T[] {
  const roles = new Map(businesses.map((b) => [b.id, b.role]));
  return accounts.filter((a) => {
    const role = a.businessId ? roles.get(a.businessId) : undefined;
    return role === undefined || role === 'owner';
  });
}

/** The rows on these accounts (ownAccounts): the money that's the user's to budget and forecast. */
export function ownRows<T extends Pick<Transaction, 'accountId'> & Partial<Pick<Transaction, 'businessId' | 'source'>>>(rows: T[], accountIds: Set<string>, ownedBusinesses?: Set<string>): T[] {
  // With `ownedBusinesses`, also the mirrors in those businesses: a member's purchase for the user's business, paid
  // personally (on a made-up "Paid personally by" account, never in `accounts`), is the business's expense.
  return rows.filter((t) => accountIds.has(t.accountId) || (!!ownedBusinesses && isMirror(t as Pick<Transaction, 'source'>) && !!t.businessId && ownedBusinesses.has(t.businessId)));
}

/** A mirror's made-up account (lib/mirrors.ts): paid-by:{business}:{uid}:{currency}. */
const PAID_BY = /^paid-by:([^:]+):([^:]+):(CAD|USD)$/;

/**
 * accountsById, also answering for the made-up account of a member removed since, whose mirrors stay in the business
 * (frozen) but who is no longer among its members (paidByAccounts names only current ones): "Paid personally by a
 * former member", the business's, in the currency it names. Only for a business in `businessIds` (one the user opens).
 */
export function withFormerMembers(byId: Map<string, Account>, businessIds: ReadonlySet<string>): Map<string, Account> {
  const former = (id: string): Account | undefined => {
    const m = PAID_BY.exec(id);
    if (!m || !businessIds.has(m[1])) return undefined;
    return { id, name: 'Paid personally by a former member', institution: '', type: 'other', currency: m[3] as Account['currency'], balanceCents: 0, balanceUpdatedAt: null, businessId: m[1], createdAt: 0 };
  };
  return new (class extends Map<string, Account> {
    get(id: string) {
      return super.get(id) ?? former(id);
    }
    has(id: string) {
      return super.has(id) || former(id) !== undefined;
    }
  })(byId);
}

/**
 * What a "Belongs to" picker offers for money on an account of `accountBusiness` (undefined: a personal account):
 * '' for personal, then the businesses the user may file money to. On a business's account where they're a
 * bookkeeper, only that business or its owner's own ('' stores no business, as firestore.rules allows them); on a
 * business's they own, only the businesses they own: a row stays in its account's space, and only a personal row is
 * copied into another business (a mirror), so one filed to a business they keep the books for would leave this
 * business's numbers and never reach that one's owner. On the user's personal accounts, every business they own or
 * keep the books for. `current`, the owner shown now, stays offered so the picker shows it, even where it couldn't be
 * picked.
 */
export function ownerChoices(
  accountBusiness: Pick<BusinessAccess, 'id' | 'name' | 'role' | 'shared' | 'ownerName'> | undefined,
  businesses: Pick<BusinessAccess, 'id' | 'name' | 'role'>[],
  current: string
): { value: string; label: string }[] {
  const keptBooks = accountBusiness && accountBusiness.role !== 'owner';
  const offered = keptBooks
    ? businesses.filter((b) => b.id === accountBusiness.id)
    : accountBusiness
      ? businesses.filter((b) => b.role === 'owner')
      : editableBusinesses(businesses);
  const shown = current && !offered.some((b) => b.id === current) ? businesses.filter((b) => b.id === current) : [];
  return [
    { value: '', label: keptBooks && accountBusiness.shared ? `${accountBusiness.ownerName || 'The owner'}’s own` : 'Personal' },
    ...[...offered, ...shown].map((b) => ({ value: b.id, label: b.name })),
  ];
}

/** May the user change rows on this account? Their own, or a business's where they're owner or bookkeeper. */
export function accountEditable(account: Pick<Account, 'businessId'> | undefined, roleOf: (businessId: string) => Role | null): boolean {
  if (!account?.businessId) return true;
  const role = roleOf(account.businessId);
  return role === null || canEditAs(role);
}

/**
 * Is this a row its owner filed to another of their businesses, on the account of a business shared with the user?
 * Before shared businesses the owner could say money on one business's account was another's ("Belongs to"), and
 * the migration copied such rows with their tag. firestore.rules lets only the owner save a row whose businessId
 * names a business other than its space's (rowOwnerAllowed), and checks the whole row after the write, so any change
 * a bookkeeper made to it (a category, a note, a receipt) would be refused. A business the user can't open reads as
 * none (businessOf), so the app would show it as the owner's own and save it with its tag kept.
 */
export function filedElsewhere(t: Pick<Transaction, 'businessId'>, account: Pick<Account, 'businessId'> | undefined, roleOf: (businessId: string) => Role | null): boolean {
  const business = account?.businessId;
  return !!business && !!t.businessId && t.businessId !== business && (roleOf(business) ?? 'owner') !== 'owner';
}

/**
 * May the user change this row? One on an account they may change (accountEditable), unless its owner filed it to
 * another of their businesses (filedElsewhere): that's the owner's to change, and the user's app only shows it.
 */
export function rowEditable(
  t: Pick<Transaction, 'accountId' | 'businessId'>,
  accountsById: Map<string, Pick<Account, 'businessId'>>,
  roleOf: (businessId: string) => Role | null
): boolean {
  const account = accountsById.get(t.accountId);
  return accountEditable(account, roleOf) && !filedElsewhere(t, account, roleOf);
}

/**
 * Whose money an account holds, as a key: '' for the user's own (personal, a business they own, or one they can't
 * open, as ownAccounts treats it), a business's ID for one shared with them, whose money is its owner's. A transfer
 * is money moving between one person's accounts, so only accounts with the same key are paired or linked: a
 * bookkeeper's own −$500 and the business's +$500 the next day are two people's money, and linking them would make
 * the business's income a transfer to someone else's books.
 */
export function moneyHolder(account: Pick<Account, 'businessId'> | undefined, roleOf: (businessId: string) => Role | null): string {
  const businessId = account?.businessId;
  return businessId && (roleOf(businessId) ?? 'owner') !== 'owner' ? businessId : '';
}

/**
 * Whose categories and learned rules file money on `account` that's `owner`'s (businessOf: a business, or null for
 * personal): that business, else a business shared with the user whose account it's on (moneyHolder: there, money
 * filed as no business's is its owner's own), else null, the user's own. The provider's categoriesOf and useRulesOf
 * take it, and a rule learned from the row is saved there.
 */
export function filingBusiness(owner: string | null | undefined, account: Pick<Account, 'businessId'> | undefined, roleOf: (businessId: string) => Role | null): string | null {
  return owner || moneyHolder(account, roleOf) || null;
}

/**
 * Whether Remember may learn a rule from money of `owner` on `account`: not from money on a business's account shared
 * with the user that's filed as its owner's own (moneyHolder, with no owner). The owner's rules for their own money are
 * in their personal space, which the user can't open; one saved in the business's space (filingBusiness) would be among
 * the owner's own rules as well (useRulesOf), replace theirs with the same ID there (mergeRules keeps the latest), and
 * file their own purchases with the bookkeeper's choice.
 */
export function learnsRules(owner: string | null | undefined, account: Pick<Account, 'businessId'> | undefined, roleOf: (businessId: string) => Role | null): boolean {
  return !!owner || !moneyHolder(account, roleOf);
}

/**
 * The rows a rule just learned from a row on `account` may re-file along with it (rowsToRefile takes these): ones the
 * user may change (rowEditable; not a mirror, which only its payer changes) that hold the same person's money
 * (moneyHolder). businessOf can't tell them apart: on a shared business's account, a row filed as no business's is
 * its owner's own money, and reads as "personal" like the user's own personal rows. Without this a bookkeeper's rule
 * for their own purchase would re-file the owner's money, and the reverse, and a row on an accountant's business
 * would be refused after an Undo that said it was filed.
 */
export function sameMoneyRows<T extends Pick<Transaction, 'accountId' | 'source' | 'businessId'>>(
  rows: T[],
  account: Pick<Account, 'businessId'> | undefined,
  accountsById: Map<string, Pick<Account, 'businessId'>>,
  roleOf: (businessId: string) => Role | null
): T[] {
  const holder = moneyHolder(account, roleOf);
  return rows.filter((t) => {
    const on = accountsById.get(t.accountId);
    return !isMirror(t) && rowEditable(t, accountsById, roleOf) && moneyHolder(on, roleOf) === holder;
  });
}

/**
 * The names an e-Transfer to or from "the user" shows, for rows on this account (categorize, findOneSidedTransfers):
 * on a business's account shared with the user, its owner's (BusinessAccess.ownerNames), since it's the owner's
 * money; otherwise the user's own (`ownNames`). A bookkeeper's fee e-Transferred to them from the business is an
 * expense of the business, not a transfer, and the owner's money moved in or out under their name is one.
 */
export function namesFor(account: Pick<Account, 'businessId'> | undefined, businesses: Pick<BusinessAccess, 'id' | 'shared' | 'ownerNames'>[], ownNames: string[]): string[] {
  const business = account?.businessId ? businesses.find((b) => b.id === account.businessId) : undefined;
  return business?.shared ? (business.ownerNames ?? []) : ownNames;
}

/**
 * The owner's names a business they own should carry (ownerName, and ownerNames, which namesFor gives its members),
 * from their profile now; null when it carries them already. The functions copy them only when they make the
 * business or hand it on, so the owner's app copies a later change to their names (FinanceProvider), and fixes a
 * copy gone stale before it did. In the same shape as the functions write them (ownerNamesOf in
 * functions/src/members.ts), with the business's name for the owner kept when the profile has none, as
 * transferOwnership does.
 */
export function ownerNamesUpdate(
  business: Pick<BusinessAccess, 'ownerName' | 'ownerNames'>,
  profile: Pick<Profile, 'displayName' | 'ownNames'>
): { ownerName: string; ownerNames: string[] } | null {
  const ownerName = profile.displayName || business.ownerName;
  const ownerNames = [...new Set(ownNamesOf({ displayName: ownerName, ownNames: profile.ownNames }))];
  const same = ownerName === business.ownerName && JSON.stringify(ownerNames) === JSON.stringify(business.ownerNames ?? []);
  return same ? null : { ownerName, ownerNames };
}

/**
 * The accounts a row on `from` may be put on (the transaction form's Account picker); every account the user may
 * change rows on (accountEditable) for a new row. Changing a row's account to one in another space moves the row
 * there, out of where it was. Only the owner's to do with a business's money, and only the user's own money is theirs
 * to put in a business: a row on a business's account where the user keeps the books stays in that business, and a
 * row on the user's own (personal, or a business's they own) goes only to their own accounts.
 */
export function moveTargets<T extends Pick<Account, 'businessId'>>(accounts: T[], from: Pick<Account, 'businessId'> | undefined, roleOf: (businessId: string) => Role | null): T[] {
  const editable = accounts.filter((a) => accountEditable(a, roleOf));
  if (!from) return editable;
  const own = (a: Pick<Account, 'businessId'>) => !a.businessId || (roleOf(a.businessId) ?? 'owner') === 'owner';
  return own(from) ? editable.filter(own) : editable.filter((a) => a.businessId === from.businessId);
}

/**
 * The businesses one GST/HST return covers: the registration is a person's, so it's the businesses with the same
 * owner as `business`, of those the user can open.
 */
export function registrantBusinesses<T extends Pick<BusinessAccess, 'ownerUid'>>(businesses: T[], business: Pick<BusinessAccess, 'ownerUid'>): T[] {
  return businesses.filter((b) => b.ownerUid === business.ownerUid);
}

/**
 * When the user sees only some of the businesses the owner's registration covers (a member of one of several), the
 * owner's name, for the return's note that it covers only these; null when they see them all.
 */
export function partialRegistration(business: Pick<BusinessAccess, 'shared' | 'ownerName' | 'registrationCovers'>, seen: number): string | null {
  return business.shared && (business.registrationCovers ?? 0) > seen ? business.ownerName || 'the owner' : null;
}

/** Invitations still open: waiting, and not expired. Soonest to expire first. */
export function pendingInvites<T extends Pick<Invite, 'status' | 'expiresAt'>>(invites: T[], now: number): T[] {
  return invites.filter((i) => i.status === 'pending' && i.expiresAt > now).sort((a, b) => a.expiresAt - b.expiresAt);
}

/** A business's members, the owner first, then by name. */
export function membersOf(members: Record<string, Member> | undefined): (Member & { uid: string })[] {
  const order: Record<Role, number> = { owner: 0, editor: 1, viewer: 2 };
  return Object.entries(members ?? {})
    .map(([uid, m]) => ({ ...m, uid }))
    .sort((a, b) => order[a.role] - order[b.role] || a.name.localeCompare(b.name));
}

/** The address an invitation goes to, as stored (functions/src/members.ts): trimmed, lowercased. Null where it isn't one. */
export function inviteEmail(value: string): string | null {
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

/** The join link's business and invitation (/join?b=…&i=…), checked; null where either is missing or malformed. */
export function joinParams(b: unknown, i: unknown): { businessId: string; inviteId: string } | null {
  const id = /^[A-Za-z0-9_-]{1,128}$/;
  const one = (v: unknown) => (Array.isArray(v) ? v[0] : v);
  const businessId = one(b);
  const inviteId = one(i);
  return typeof businessId === 'string' && typeof inviteId === 'string' && id.test(businessId) && id.test(inviteId) ? { businessId, inviteId } : null;
}

/**
 * Where the app opens: the Business tab for someone with no money of their own here yet and a business to open (a
 * bookkeeper or accountant who signed up to keep someone's books), the Overview otherwise.
 */
export function landsOnBusiness(accounts: Pick<Account, 'businessId'>[], businesses: unknown[]): boolean {
  return businesses.length > 0 && !accounts.some((a) => !a.businessId);
}
