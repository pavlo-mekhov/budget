import { groupAfterAccountDeleted, groupJoinUrl, joinedFields, joinProblem, leftGroup, linkProblem, MAX_GROUP_MEMBERS } from '../groups';

const NOW = 1_800_000_000_000;
const group = (patch: Record<string, unknown> = {}) => ({
  name: 'House',
  memberUids: ['u1'],
  parties: { me: { name: 'Pavlo', kind: 'person', uid: 'u1' }, rm: { name: 'Alex', kind: 'person', uid: null }, biz: { name: 'Studio', kind: 'business', uid: null } },
  ...patch,
});
const link = (patch: Record<string, unknown> = {}) => ({ partyId: 'rm', status: 'open', expiresAt: NOW + 1000, ...patch });

describe('making a link', () => {
  it('is for a member inviting a person not in the app yet', () => {
    expect(linkProblem(group(), 'u1', 'rm')).toBeNull();
    expect(linkProblem(group(), 'stranger', 'rm')?.code).toBe('permission-denied');
    expect(linkProblem(group(), 'u1', 'biz')?.code).toBe('failed-precondition');
    expect(linkProblem(group(), 'u1', 'me')?.problem).toBe('Pavlo already joined.');
    expect(linkProblem(group(), 'u1', 'ghost')?.code).toBe('not-found');
    expect(linkProblem(undefined, 'u1', 'rm')?.code).toBe('not-found');
  });

  it('opens on the join screen', () => {
    expect(groupJoinUrl('g1', 'tok')).toBe('https://mekhov-budget.web.app/join-group?g=g1&t=tok');
  });
});

describe('joining', () => {
  it('lets whoever has an open link in, as its person', () => {
    expect(joinProblem(link(), group(), 'u2', NOW)).toEqual({ again: false, partyId: 'rm' });
  });

  it('answers the same to the person who already used it', () => {
    const joined = group({ memberUids: ['u1', 'u2'], parties: { ...group().parties, rm: { name: 'Alex', kind: 'person', uid: 'u2' } } });
    expect(joinProblem(link({ status: 'used', usedBy: 'u2' }), joined, 'u2', NOW)).toEqual({ again: true, partyId: 'rm' });
    expect(joinProblem(link({ status: 'used', usedBy: 'u2' }), joined, 'u3', NOW)).toEqual(expect.objectContaining({ code: 'failed-precondition' }));
  });

  it('answers the same through another link for who they already are, so it doesn’t join them again', () => {
    // Two people each sent Alex a link; Alex joined through the first, then opens the second.
    const joined = group({ memberUids: ['u1', 'u2'], parties: { ...group().parties, rm: { name: 'Alex', kind: 'person', uid: 'u2', joinedAt: NOW - 1000 } } });
    expect(joinProblem(link(), joined, 'u2', NOW)).toEqual({ again: true, partyId: 'rm' });
    expect(joinProblem(link({ status: 'revoked' }), joined, 'u2', NOW)).toEqual({ again: true, partyId: 'rm' });
    expect(joinProblem(link(), joined, 'u3', NOW)).toEqual(expect.objectContaining({ problem: 'Someone has already joined as Alex. Ask for a new link.' }));
  });

  it('refuses one withdrawn, expired or gone', () => {
    expect(joinProblem(link({ status: 'revoked' }), group(), 'u2', NOW)).toEqual(expect.objectContaining({ code: 'failed-precondition' }));
    expect(joinProblem(link({ expiresAt: NOW }), group(), 'u2', NOW)).toEqual(expect.objectContaining({ problem: 'That link has expired. Ask for a new one.' }));
    expect(joinProblem(undefined, group(), 'u2', NOW)).toEqual(expect.objectContaining({ code: 'not-found' }));
    expect(joinProblem(link(), undefined, 'u2', NOW)).toEqual(expect.objectContaining({ code: 'not-found' }));
  });

  it('won’t let a second person take a place, or one person take two', () => {
    const taken = group({ parties: { ...group().parties, rm: { name: 'Alex', kind: 'person', uid: 'u3' } } });
    expect(joinProblem(link(), taken, 'u2', NOW)).toEqual(expect.objectContaining({ problem: 'Someone has already joined as Alex. Ask for a new link.' }));
    expect(joinProblem(link(), group(), 'u1', NOW)).toEqual(expect.objectContaining({ problem: 'You’re already in this group as Pavlo.' }));
  });

  it('stops at the most people a group can have', () => {
    const full = group({ memberUids: Array.from({ length: MAX_GROUP_MEMBERS }, (_, i) => `m${i}`) });
    expect(joinProblem(link(), full, 'u2', NOW)).toEqual(expect.objectContaining({ code: 'resource-exhausted' }));
  });

  it('lets someone who left back in only as who they were', () => {
    // Sam was "x", left, and kept a link someone made for Alex: not theirs to take.
    const left = group({ parties: { ...group().parties, x: { name: 'Sam', kind: 'person', uid: null } }, formerMembers: { u2: 'x' } });
    expect(joinProblem(link(), left, 'u2', NOW)).toEqual(expect.objectContaining({ problem: 'You were in this group as Sam, so you can only come back as them. Ask for a link for them.' }));
    expect(joinProblem(link({ partyId: 'x' }), left, 'u2', NOW)).toEqual({ again: false, partyId: 'x' });
    expect(joinProblem(link(), left, 'u3', NOW)).toEqual({ again: false, partyId: 'rm' });
  });

  it('records who joined and when', () => {
    expect(joinedFields('rm', 'u2', NOW)).toEqual({ 'parties.rm.uid': 'u2', 'parties.rm.joinedAt': NOW });
  });

  it('refuses a link made by someone no longer in the group', () => {
    expect(joinProblem(link({ createdBy: 'u1' }), group(), 'u2', NOW)).toEqual({ again: false, partyId: 'rm' });
    expect(joinProblem(link({ createdBy: 'gone' }), group(), 'u2', NOW)).toEqual(expect.objectContaining({ problem: 'Whoever made that link isn’t in the group any more. Ask for a new one.' }));
  });
});

describe('deleting an account', () => {
  it('deletes a group nobody else is in', () => {
    expect(groupAfterAccountDeleted(group({ createdBy: 'u1' }), 'u1')).toBe('delete');
  });

  it('takes them out of one others are in, and hands it on if they made it', () => {
    const shared = group({
      createdBy: 'u1',
      memberUids: ['u1', 'u2'],
      parties: { ...group().parties, rm: { name: 'Alex', kind: 'person', uid: 'u2' }, biz: { name: 'Studio', kind: 'business', uid: null, actingUid: 'u1' } },
    });
    expect(groupAfterAccountDeleted(shared, 'u1')).toEqual({ memberUids: ['u2'], 'parties.me.uid': null, 'parties.biz.actingUid': null, createdBy: 'u2' });
    expect(groupAfterAccountDeleted(shared, 'u2')).toEqual({ memberUids: ['u1'], 'parties.rm.uid': null });
  });
});

describe('someone leaving', () => {
  it('names whoever was in memberUids before and isn’t after', () => {
    expect(leftGroup(group({ memberUids: ['u1', 'u2', 'u3'] }), group({ memberUids: ['u1', 'u3'] }))).toEqual(['u2']);
    expect(leftGroup(group({ memberUids: ['u1', 'u2'] }), undefined)).toEqual(['u1', 'u2']);
  });

  it('names nobody for a join or any other edit', () => {
    expect(leftGroup(group(), group({ memberUids: ['u1', 'u2'] }))).toEqual([]);
    expect(leftGroup(group(), group({ name: 'Our house' }))).toEqual([]);
    expect(leftGroup(undefined, group())).toEqual([]);
    expect(leftGroup({ memberUids: 'x' }, {})).toEqual([]);
  });
});

describe('a party out of shape', () => {
  it('is skipped, not read', () => {
    const bad = group({ parties: { ...group().parties, z: null } });
    expect(joinProblem(link(), bad, 'u2', NOW)).toEqual({ again: false, partyId: 'rm' });
    expect(groupAfterAccountDeleted({ ...bad, memberUids: ['u1', 'u2'] }, 'u1')).toMatchObject({ 'parties.me.uid': null });
  });
});
