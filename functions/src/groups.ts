/**
 * Shared groups (src/lib/groups.ts): the checks behind a join link and someone joining through it. Pure, so the root
 * Jest tests them (functions/src/__tests__); group-calls.ts reads the documents and applies them.
 */

import { APP_URL } from './members';

/** How long a join link can be used (JOIN_LINK_DAYS in src/lib/groups.ts). */
export const LINK_DAYS = 14;
export const LINK_MS = LINK_DAYS * 24 * 60 * 60 * 1000;
/** People and businesses in a group, and app users in it (MAX_PARTIES in src/lib/groups.ts). */
export const MAX_GROUP_MEMBERS = 12;
/** Links waiting at once in one group. */
export const MAX_OPEN_LINKS = 20;

const PARTY_ID = /^[A-Za-z0-9_-]{1,40}$/;
export const isPartyId = (v: unknown): v is string => typeof v === 'string' && PARTY_ID.test(v);

/** Where a link opens: the app's join screen, with the group and the token. */
export function groupJoinUrl(groupId: string, token: string): string {
  return `${APP_URL}/join-group?g=${encodeURIComponent(groupId)}&t=${encodeURIComponent(token)}`;
}

interface StoredParty {
  name?: unknown;
  kind?: unknown;
  uid?: unknown;
  actingUid?: unknown;
}

export interface StoredGroup {
  name?: unknown;
  memberUids?: unknown;
  parties?: unknown;
  createdBy?: unknown;
  /** Who has left or been taken out, by uid: the party they were (removeMember writes it, firestore.rules check it). */
  formerMembers?: unknown;
}

export interface StoredLink {
  partyId?: unknown;
  status?: unknown;
  expiresAt?: unknown;
  usedBy?: unknown;
  createdBy?: unknown;
}

/** Its parties, without any that isn't one (firestore.rules refuse those; one written before they did is skipped). */
export const partiesOf = (group: StoredGroup | undefined): Record<string, StoredParty> =>
  group?.parties && typeof group.parties === 'object'
    ? Object.fromEntries(Object.entries(group.parties as Record<string, unknown>).filter((e): e is [string, StoredParty] => !!e[1] && typeof e[1] === 'object'))
    : {};
const membersOf = (group: StoredGroup | undefined): string[] => (Array.isArray(group?.memberUids) ? (group!.memberUids as unknown[]).filter((u): u is string => typeof u === 'string') : []);
const formerOf = (group: StoredGroup | undefined): Record<string, unknown> =>
  group?.formerMembers && typeof group.formerMembers === 'object' ? (group.formerMembers as Record<string, unknown>) : {};

type Problem = { problem: string; code: 'not-found' | 'failed-precondition' | 'permission-denied' | 'resource-exhausted' };

/**
 * Why `uid` can't make a link for `partyId`, as a sentence; null when they can: a member, for a person in the group
 * not in the app yet.
 */
export function linkProblem(group: StoredGroup | undefined, uid: string, partyId: string): Problem | null {
  if (!group) return { problem: 'That group isn’t there any more.', code: 'not-found' };
  if (!membersOf(group).includes(uid)) return { problem: 'Only someone in the group can invite people to it.', code: 'permission-denied' };
  const party = partiesOf(group)[partyId];
  if (!party) return { problem: 'That person isn’t in the group any more.', code: 'not-found' };
  if (party.kind !== 'person') return { problem: 'A business can’t join: whoever acts for it is in the group as themselves.', code: 'failed-precondition' };
  if (typeof party.uid === 'string' && party.uid) return { problem: `${String(party.name ?? 'They')} already joined.`, code: 'failed-precondition' };
  return null;
}

/**
 * Why `uid` can't join through this link, as a sentence; or `again` when they're already in as its person (a second
 * tap, a retry, another link made for them), which answers the same. A link lets one person in, as the person it was
 * made for, once.
 */
export function joinProblem(link: StoredLink | undefined, group: StoredGroup | undefined, uid: string, now: number): Problem | { again: boolean; partyId: string } {
  if (!link || !isPartyId(link.partyId)) return { problem: 'That link isn’t there any more. Ask for a new one.', code: 'not-found' };
  const partyId = link.partyId;
  const party = partiesOf(group)[partyId];
  // Already in as this person, through this link or another made for them: nothing to change (their joinedAt stays).
  if (party?.uid === uid && membersOf(group).includes(uid)) return { again: true, partyId };
  if (link.status !== 'open') return { problem: 'That link was withdrawn or already used. Ask for a new one.', code: 'failed-precondition' };
  if (typeof link.expiresAt !== 'number' || link.expiresAt <= now) return { problem: 'That link has expired. Ask for a new one.', code: 'failed-precondition' };
  if (!group) return { problem: 'That group isn’t there any more.', code: 'not-found' };
  // A link made by someone who has since left, been taken out or deleted their account no longer speaks for the group.
  if (typeof link.createdBy === 'string' && !membersOf(group).includes(link.createdBy)) return { problem: 'Whoever made that link isn’t in the group any more. Ask for a new one.', code: 'failed-precondition' };
  if (!party || party.kind !== 'person') return { problem: 'The person this link was for isn’t in the group any more. Ask for a new one.', code: 'failed-precondition' };
  if (typeof party.uid === 'string' && party.uid && party.uid !== uid) return { problem: `Someone has already joined as ${String(party.name ?? 'them')}. Ask for a new link.`, code: 'failed-precondition' };
  const already = Object.entries(partiesOf(group)).find(([id, p]) => id !== partyId && p.uid === uid);
  if (already) return { problem: `You’re already in this group as ${String(already[1].name ?? 'someone else')}.`, code: 'failed-precondition' };
  // Someone who left (or was taken out) comes back only as who they were: a link for someone else, seen while they
  // were in it, isn't theirs to take.
  const formerly = formerOf(group)[uid];
  if (typeof formerly === 'string' && formerly !== partyId)
    return { problem: `You were in this group as ${String(partiesOf(group)[formerly]?.name ?? 'someone else')}, so you can only come back as them. Ask for a link for them.`, code: 'failed-precondition' };
  const members = membersOf(group);
  if (!members.includes(uid) && members.length >= MAX_GROUP_MEMBERS) return { problem: `A group can have up to ${MAX_GROUP_MEMBERS} people in the app.`, code: 'resource-exhausted' };
  return { again: false, partyId };
}

/**
 * The fields of the group joining sets on the person (with memberUids, which joinGroup adds to): who they are, and
 * when they joined, the latest time if they come back. The app counts their share of others' costs only from that day
 * (myShareParts in src/lib/group-money.ts): what they paid before is in their bank as it was, and what they owed from
 * before counts as they pay it.
 */
export function joinedFields(partyId: string, uid: string, now: number): Record<string, unknown> {
  return { [`parties.${partyId}.uid`]: uid, [`parties.${partyId}.joinedAt`]: now };
}

/**
 * What deleting `uid`'s account does to a group they're in: 'delete' when nobody else in it is in the app (the group
 * goes, with everything under it and its receipts); otherwise the group's fields to change, as an update: they're out
 * of memberUids, their person is a name again (uid null) and no one acts for a business they acted for, as when a
 * member leaves; and if they made it, it's handed to the next member, so someone can still take people out or delete
 * it. Their bank links are taken off its costs and payments separately (they're documents under it).
 */
export function groupAfterAccountDeleted(group: StoredGroup, uid: string): 'delete' | Record<string, unknown> {
  const rest = membersOf(group).filter((m) => m !== uid);
  if (!rest.length) return 'delete';
  const update: Record<string, unknown> = { memberUids: rest };
  for (const [id, p] of Object.entries(partiesOf(group))) {
    if (p.uid === uid) update[`parties.${id}.uid`] = null;
    if (p.actingUid === uid) update[`parties.${id}.actingUid`] = null;
  }
  if (typeof group.createdBy !== 'string' || !rest.includes(group.createdBy)) update.createdBy = rest[0];
  return update;
}

/**
 * Who a change to a group took out of memberUids (left, taken out, deleted their account): storage.rules read it,
 * so their receipt links are ended with it (revokeGroupLeaversReceiptLinks).
 */
export function leftGroup(before: StoredGroup | undefined, after: StoredGroup | undefined): string[] {
  const kept = new Set(membersOf(after));
  return membersOf(before).filter((uid) => !kept.has(uid));
}
