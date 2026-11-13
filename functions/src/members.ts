/**
 * Members of a shared business: the checks behind inviting someone, their accepting, and handing the business on.
 * Pure, so the root Jest tests them (functions/src/__tests__); sharing.ts reads the documents and applies them.
 */

/** How long an invitation can be accepted. */
export const INVITE_DAYS = 14;
export const INVITE_MS = INVITE_DAYS * 24 * 60 * 60 * 1000;
/** Members of one business, its owner included, and invitations waiting at once: a sole proprietor's bookkeeper and accountant, with room to spare. */
export const MAX_MEMBERS = 10;
export const MAX_PENDING_INVITES = 20;

/** Where the app is served (firebase.json hosting); the invitee opens the link there. */
export const APP_URL = 'https://mekhov-budget.web.app';

export type MemberRole = 'editor' | 'viewer';

/** The link an invitation is accepted from: the app's join screen, with the business and the invitation. */
export function joinUrl(businessId: string, inviteId: string): string {
  return `${APP_URL}/join?b=${encodeURIComponent(businessId)}&i=${encodeURIComponent(inviteId)}`;
}

/**
 * An email as invitations store it: trimmed and lowercased, so it compares with the signed-in user's token email
 * lowercased (firestore.rules does the same). Null where it isn't one. Only exact matches count: a Gmail address
 * with dots or a +tag is another address here.
 */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

export const isMemberRole = (value: unknown): value is MemberRole => value === 'editor' || value === 'viewer';

export interface StoredInvite {
  email?: unknown;
  role?: unknown;
  status?: unknown;
  expiresAt?: unknown;
  acceptedBy?: unknown;
}

/**
 * Why the signed-in user can't accept this invitation, as a sentence for them; null when they can. `email` is their
 * token's email and `verified` its email_verified: only someone who has shown they hold the address invited may
 * take the place. An invitation they accepted already is fine again (a second tap, a retry): `again` says so.
 */
export function acceptProblem(
  invite: StoredInvite | undefined,
  user: { uid: string; email: unknown; verified: unknown },
  now: number
): { problem: string; code: 'not-found' | 'failed-precondition' | 'permission-denied' } | { again: boolean } {
  if (!invite) return { problem: 'That invitation isn’t there any more. Ask for a new one.', code: 'not-found' };
  if (invite.status === 'accepted' && invite.acceptedBy === user.uid) return { again: true };
  if (invite.status !== 'pending') return { problem: 'That invitation was withdrawn or already used. Ask for a new one.', code: 'failed-precondition' };
  if (typeof invite.expiresAt !== 'number' || invite.expiresAt <= now) return { problem: 'That invitation has expired. Ask for a new one.', code: 'failed-precondition' };
  if (user.verified !== true) return { problem: 'Confirm your email address first: open the link we emailed you, then try again.', code: 'failed-precondition' };
  const email = normalizeEmail(user.email);
  if (!email || email !== invite.email) return { problem: 'This invitation is for another email address. Sign in with the address it was sent to.', code: 'permission-denied' };
  return { again: false };
}

/** The names an owner's e-Transfers can show (BusinessDoc.ownerNames): their display name and the others they gave. */
export function ownerNamesOf(displayName: unknown, ownNames: unknown): string[] {
  const names = [displayName, ...(Array.isArray(ownNames) ? ownNames : [])];
  return [...new Set(names.filter((n): n is string => typeof n === 'string' && !!n.trim()))];
}

/** The name a new member is listed under: their profile's, else their account's, else their email's first part. */
export function memberName(profileName: unknown, tokenName: unknown, email: string | null): string {
  for (const n of [profileName, tokenName]) if (typeof n === 'string' && n.trim()) return n.trim().slice(0, 100);
  return email ? email.split('@')[0] : 'Member';
}

/**
 * Who a change to a business's document took out: uids in its `members` map before and not after (removed, left,
 * deleted their data, or the business rolled back). The map, not `memberUids`, since it's what storage.rules and
 * firestore.rules read.
 */
export function removedMembers(before: unknown, after: unknown): string[] {
  const uids = (data: unknown) => {
    const members = data && typeof data === 'object' ? (data as { members?: unknown }).members : null;
    return members && typeof members === 'object' ? Object.keys(members) : [];
  };
  const kept = new Set(uids(after));
  return uids(before).filter((uid) => !kept.has(uid));
}
