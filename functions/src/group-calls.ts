import { randomBytes } from 'node:crypto';

import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { HttpsError, onCall, type CallableRequest } from 'firebase-functions/https';

import { groupJoinUrl, isPartyId, joinedFields, joinProblem, LINK_MS, linkProblem, MAX_OPEN_LINKS, type StoredGroup, type StoredLink } from './groups';
import { ID } from './invoice-webhook';
import { memberName } from './members';
import { enforceAppCheck } from './params';

/** Next to the Firestore database (Toronto). */
const REGION = 'northamerica-northeast2';
const OPTIONS = { region: REGION, maxInstances: 3, enforceAppCheck };

function signedIn(request: CallableRequest): string {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in first.');
  return uid;
}

const groupIdOf = (value: unknown): string => {
  if (typeof value !== 'string' || !ID.test(value)) throw new HttpsError('invalid-argument', 'No group given.');
  return value;
};

/**
 * A member makes a link for a person in the group who isn't in the app yet. Its token is made here, from a secure
 * random source (the app's IDs aren't: Hermes has no Web Crypto), and is the link document's ID: whoever has it can
 * read what it's for and join as that person, once, until it expires. Nothing is emailed: the member sends the link.
 */
export const createGroupLink = onCall(OPTIONS, async (request) => {
  const uid = signedIn(request);
  const groupId = groupIdOf(request.data?.groupId);
  const partyId: unknown = request.data?.partyId;
  if (!isPartyId(partyId)) throw new HttpsError('invalid-argument', 'No person given.');
  const db = getFirestore();
  const groupRef = db.doc(`groups/${groupId}`);
  const links = db.collection(`groups/${groupId}/joinLinks`);
  const profile = await db.doc(`users/${uid}`).get();
  return db.runTransaction(async (tx) => {
    const [group, open] = await Promise.all([tx.get(groupRef), tx.get(links.where('status', '==', 'open'))]);
    const data = group.exists ? (group.data() as StoredGroup) : undefined;
    const problem = linkProblem(data, uid, partyId);
    if (problem) throw new HttpsError(problem.code, problem.problem);
    const now = Date.now();
    if (open.docs.filter((d) => Number(d.get('expiresAt')) > now).length >= MAX_OPEN_LINKS) throw new HttpsError('resource-exhausted', 'Too many links are waiting. Withdraw some first.');
    const token = randomBytes(24).toString('base64url');
    const parties = (data!.parties ?? {}) as Record<string, { name?: unknown; uid?: unknown }>;
    const me = Object.values(parties).find((p) => p.uid === uid);
    tx.set(links.doc(token), {
      partyId,
      groupName: String(data!.name ?? ''),
      partyName: String(parties[partyId]?.name ?? ''),
      invitedByName: memberName(profile.get('displayName'), me?.name, request.auth?.token?.email ?? null),
      createdBy: uid,
      createdAt: now,
      expiresAt: now + LINK_MS,
      status: 'open',
    });
    return { token, url: groupJoinUrl(groupId, token) };
  });
});

/**
 * Whoever opens a link joins the group as the person it was made for: their uid goes on that party (with when they
 * joined, joinedFields) and into memberUids, and the link is used up, in one transaction with the group, so two people can't both take the place.
 * Any other link for that person still open is withdrawn. Joining again, through that link or another for the same
 * person, answers the same and changes nothing.
 */
export const joinGroup = onCall(OPTIONS, async (request) => {
  const uid = signedIn(request);
  const groupId = groupIdOf(request.data?.groupId);
  const token: unknown = request.data?.token;
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,128}$/.test(token)) throw new HttpsError('invalid-argument', 'That link isn’t complete.');
  const db = getFirestore();
  const groupRef = db.doc(`groups/${groupId}`);
  const linkRef = db.doc(`groups/${groupId}/joinLinks/${token}`);
  return db.runTransaction(async (tx) => {
    const [group, link] = await tx.getAll(groupRef, linkRef);
    const data = group.exists ? (group.data() as StoredGroup) : undefined;
    const check = joinProblem(link.exists ? (link.data() as StoredLink) : undefined, data, uid, Date.now());
    if ('problem' in check) throw new HttpsError(check.code, check.problem);
    const parties = (data!.parties ?? {}) as Record<string, { name?: unknown }>;
    const answer = { groupId, groupName: String(data!.name ?? ''), partyName: String(parties[check.partyId]?.name ?? '') };
    if (check.again) return answer;
    // Any other link still waiting for this person is withdrawn: they're in.
    const others = await tx.get(db.collection(`groups/${groupId}/joinLinks`).where('partyId', '==', check.partyId));
    const now = Date.now();
    tx.update(groupRef, { ...joinedFields(check.partyId, uid, now), memberUids: FieldValue.arrayUnion(uid) });
    tx.update(linkRef, { status: 'used', usedBy: uid, usedAt: now });
    for (const d of others.docs) if (d.id !== token && d.get('status') === 'open') tx.update(d.ref, { status: 'revoked' });
    return answer;
  });
});
