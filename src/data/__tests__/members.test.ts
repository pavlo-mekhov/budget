import type { BusinessDoc, Invite } from '@/lib/types';

import { buildDemoData } from '../demo-data';
import { clearDemoData, createMemoryRoot } from '../memory-store';

// The demo store notifies on a microtask, like a Firestore snapshot.
function latest<T>(watch: (cb: (value: T) => void) => () => void): Promise<T> {
  return new Promise((resolve) => {
    const unsubscribe = watch((value) => {
      unsubscribe();
      resolve(value);
    });
  });
}

async function demo() {
  clearDemoData();
  const root = createMemoryRoot(() => buildDemoData(new Date('2026-10-20T12:00:00Z')), 'demo');
  await root.personal.ensureSetup('Demo');
  const business = async () => (await latest<BusinessDoc[]>(root.sharing.watchBusinesses))[0];
  return { root, business };
}

describe('the demo’s members', () => {
  afterEach(() => clearDemoData());

  it('changes the pretend accountant’s role, and removes them', async () => {
    const { root, business } = await demo();
    const { id } = await business();
    await root.sharing.setMemberRole(id, 'demo-accountant', 'editor');
    expect((await business()).members['demo-accountant'].role).toBe('editor');
    await root.sharing.removeMember(id, 'demo-accountant');
    const after = await business();
    expect(after.members).not.toHaveProperty('demo-accountant');
    expect(after.memberUids).toEqual(['demo']);
  });

  it('never removes the owner, or makes them anything else', async () => {
    const { root, business } = await demo();
    const { id } = await business();
    await expect(root.sharing.removeMember(id, 'demo')).rejects.toThrow('The owner can’t be removed.');
    await expect(root.sharing.setMemberRole(id, 'demo', 'viewer')).rejects.toThrow('make someone else its owner');
  });

  it('says inviting, accepting, leaving and handing on need real accounts, and has no invitations', async () => {
    const { root, business } = await demo();
    const { id } = await business();
    await expect(root.sharing.inviteMember(id, 'sam@example.com', 'viewer')).rejects.toThrow(/^Not available in the demo/);
    await expect(root.sharing.acceptInvite(id, 'i1')).rejects.toThrow(/^Not available in the demo/);
    await expect(root.sharing.transferOwnership(id, 'demo-accountant')).rejects.toThrow(/^Not available in the demo/);
    await expect(root.sharing.leaveBusiness(id)).rejects.toThrow(/^Not available in the demo/);
    // Nothing was ever moved in the demo, so there's nothing to clear or move back.
    await expect(root.sharing.cleanupLegacy()).rejects.toThrow(/^Not available in the demo/);
    await expect(root.sharing.rollback()).rejects.toThrow(/^Not available in the demo/);
    expect(await latest<Invite[]>((cb) => root.sharing.watchInvites(id, cb))).toEqual([]);
    expect(await latest<Invite[]>((cb) => root.sharing.watchMyInvites('demo@example.com', cb))).toEqual([]);
    expect(await root.sharing.getInvite(id, 'i1')).toBeNull();
  });
});
