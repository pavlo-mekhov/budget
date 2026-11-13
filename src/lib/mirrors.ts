import type { Account, BusinessDoc, Currency, Transaction } from './types';

/**
 * Mirrors (shared businesses, README "Mirrors"): a business's read-only copy of the business's portion of a member's
 * own row, a business expense they paid with a personal card. The Cloud Functions write them (functions/src/mirror.ts,
 * which this file must agree with); the app shows them on a made-up account per member and currency ("Paid
 * personally by Sam") and leaves out the viewer's own, as it counts their row itself.
 */

const CURRENCIES: Currency[] = ['CAD', 'USD'];

/** A business's copy of someone's own row: read-only, as only they can change the row it copies. */
export const isMirror = (t: Pick<Transaction, 'source'>) => t.source === 'mirror';

/** The made-up account a mirror is on: functions/src/mirror.ts's paidByAccountId. */
export const paidByAccountId = (businessId: string, uid: string, currency: Currency) => `paid-by:${businessId}:${uid}:${currency}`;

/**
 * A row's currency: its account's, else the one a mirror stores, else CAD. A mirror whose payer has left the business
 * has no made-up account any more (paidByAccounts), yet stays counted, so it must keep the currency it was paid in: a
 * US$400 bill isn't $400.
 */
export const rowCurrency = (t: Pick<Transaction, 'accountId' | 'currency'>, accountsById: Map<string, Pick<Account, 'currency'>>): Currency =>
  accountsById.get(t.accountId)?.currency ?? t.currency ?? 'CAD';

/**
 * The rows less the mirrors of the viewer's own rows: those rows are among the viewer's, and are counted there (the
 * Business tab counts a personal row filed to a business), so their copy would count them twice.
 */
export function withoutOwnMirrors<T extends Pick<Transaction, 'source' | 'mirrorOf'>>(rows: T[], viewer: string | undefined): T[] {
  if (!viewer) return rows;
  return rows.some((t) => isMirror(t) && t.mirrorOf?.uid === viewer) ? rows.filter((t) => !(isMirror(t) && t.mirrorOf?.uid === viewer)) : rows;
}

/**
 * The made-up accounts other members' mirrors are on, for accountsById (never `accounts`: nothing is imported into
 * them, and they have no balance): one per active business the viewer can open, other member and currency. Each is
 * the business's, so its rows count on the Business tab and stay out of the viewer's budget, in the currency the
 * member paid in. A member removed since has none: their mirrors stay (frozen), with the business's ID on them.
 */
export function paidByAccounts(docs: Pick<BusinessDoc, 'id' | 'status' | 'members'>[], viewer: string): Account[] {
  return docs
    .filter((d) => d.status === 'active' && d.members?.[viewer]?.role)
    .flatMap((d) =>
      Object.entries(d.members ?? {})
        .filter(([uid]) => uid !== viewer)
        .flatMap(([uid, member]) =>
          CURRENCIES.map((currency) => ({
            id: paidByAccountId(d.id, uid, currency),
            name: `Paid personally by ${member.name?.trim() || 'a member'}`,
            institution: '',
            type: 'other' as const,
            currency,
            balanceCents: 0,
            balanceUpdatedAt: null,
            businessId: d.id,
            createdAt: 0,
          }))
        )
    );
}
