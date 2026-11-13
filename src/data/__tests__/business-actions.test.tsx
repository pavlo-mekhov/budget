import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { accessibleBusinesses, businessSpaceCategories, legacyBusinesses } from '@/lib/business';
import { defaultCategories } from '@/lib/defaults';
import type { BusinessDoc, Profile } from '@/lib/types';

import { updateBusiness, useMigrationRunning } from '../business-actions';
import { clearDemoData, createMemoryRoot } from '../memory-store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MINUTE = 60 * 1000;

describe('useMigrationRunning', () => {
  let seen: boolean[];
  function Probe({ status }: { status: { state: string; updatedAt: number } | null }) {
    seen.push(useMigrationRunning(status));
    return null;
  }

  beforeEach(() => {
    seen = [];
    jest.useFakeTimers({ now: 1_000_000_000 });
  });
  afterEach(() => jest.useRealTimers());

  it('turns false by itself once a run cut off at "running" goes stale', () => {
    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(<Probe status={{ state: 'running', updatedAt: Date.now() - 2 * MINUTE }} />);
    });
    expect(seen.at(-1)).toBe(true);
    act(() => jest.advanceTimersByTime(8 * MINUTE - 1));
    expect(seen.at(-1)).toBe(true);
    act(() => jest.advanceTimersByTime(1));
    expect(seen.at(-1)).toBe(false);
    act(() => tree.unmount());
  });

  it('is false for a run already stale, finished or never started', () => {
    act(() => {
      create(<Probe status={{ state: 'running', updatedAt: Date.now() - 11 * MINUTE }} />);
      create(<Probe status={{ state: 'failed', updatedAt: Date.now() }} />);
      create(<Probe status={null} />);
    });
    expect(seen).toEqual([false, false, false]);
    expect(jest.getTimerCount()).toBe(0);
  });
});

// The stores notify on a microtask, like a Firestore snapshot.
function latest<T>(watch: (cb: (value: T) => void) => () => void): Promise<T> {
  return new Promise((resolve) => {
    const unsubscribe = watch((value) => {
      queueMicrotask(unsubscribe);
      resolve(value);
    });
  });
}

describe('updateBusiness: the money put in and taken out before the app', () => {
  beforeEach(() => clearDemoData());

  it('goes on the business’s document when it has a space of its own', async () => {
    const root = createMemoryRoot(
      () => ({
        accounts: [],
        categories: defaultCategories(),
        rules: [],
        transactions: [],
        businesses: [{ id: 'acme', name: 'Acme', accounts: [], categories: businessSpaceCategories(defaultCategories()), transactions: [] }],
      }),
      'u1'
    );
    await root.personal.ensureSetup('Pat');
    const profile = await latest<Profile | null>(root.personal.watchProfile);
    await updateBusiness({ store: root.personal, sharing: root.sharing, shared: true, profile }, 'acme', { putInBeforeCents: 1250000, takenOutBeforeCents: 50000 });
    const docs = await latest<BusinessDoc[]>(root.sharing.watchBusinesses);
    expect(docs[0]).toEqual(expect.objectContaining({ name: 'Acme', putInBeforeCents: 1250000, takenOutBeforeCents: 50000 }));
    // And reaches the screens, which every member's do.
    expect(accessibleBusinesses(docs, 'u1')[0]).toEqual(expect.objectContaining({ putInBeforeCents: 1250000, takenOutBeforeCents: 50000 }));
  });

  it('goes in the profile’s own list in legacy mode, leaving the businesses’ entries as they are', async () => {
    const root = createMemoryRoot(() => ({ accounts: [], categories: defaultCategories(), rules: [], transactions: [] }), 'u1');
    await root.personal.ensureSetup('Pat');
    await root.personal.updateProfile({ layout: 1, businesses: [{ id: 'acme', name: 'Acme', revenueBasis: 'cash' }, { id: 'beta', name: 'Beta' }] });
    const ctx = async () => ({ store: root.personal, sharing: root.sharing, shared: false, profile: await latest<Profile | null>(root.personal.watchProfile) });

    await updateBusiness(await ctx(), 'acme', { putInBeforeCents: 1250000, takenOutBeforeCents: 0 });
    await updateBusiness(await ctx(), 'beta', { putInBeforeCents: 0, takenOutBeforeCents: 7500 });
    let profile = (await latest<Profile | null>(root.personal.watchProfile))!;
    expect(profile.businesses).toEqual([{ id: 'acme', name: 'Acme', revenueBasis: 'cash' }, { id: 'beta', name: 'Beta' }]);
    expect(profile.moneyBeforeApp).toEqual([
      { id: 'acme', putInBeforeCents: 1250000, takenOutBeforeCents: 0 },
      { id: 'beta', putInBeforeCents: 0, takenOutBeforeCents: 7500 },
    ]);
    expect(legacyBusinesses(profile, 'u1').map((b) => [b.id, b.putInBeforeCents, b.takenOutBeforeCents])).toEqual([
      ['acme', 1250000, 0],
      ['beta', 0, 7500],
    ]);

    // A rename still goes on the business's entry, and the amounts stay.
    await updateBusiness(await ctx(), 'acme', { name: 'Acme Ltd.' });
    profile = (await latest<Profile | null>(root.personal.watchProfile))!;
    expect(profile.businesses?.[0].name).toBe('Acme Ltd.');
    expect(profile.moneyBeforeApp).toHaveLength(2);
  });
});
