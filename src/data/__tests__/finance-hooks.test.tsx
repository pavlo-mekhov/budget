import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { addDays, addMonths, monthKey, todayISO } from '@/lib/dates';
import { MATCH_MARGIN_DAYS } from '@/lib/invoice-match';
import { MAX_TRANSFER_DAYS } from '@/lib/transfers';
import type { Account, BusinessAccess, DateRange, Transaction } from '@/lib/types';

import { businessYearRange, FinanceProvider, planRange, useAccountBalances, useBalancesNow, useFinance, useMonthOverview, useTransactions } from '../finance';
import { createMemoryRoot } from '../memory-store';
import type { FinanceRoot, FinanceStore } from '../store';

let mockRoot: FinanceRoot | null = null;
jest.mock('../auth', () => ({ useAuth: () => ({ root: mockRoot, user: null }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const today = todayISO();
const month = monthKey(today);
const noon = (date: string) => new Date(`${date}T12:00:00`).getTime();
const account = (id: string, balanceDay: string | null): Account => ({
  id,
  name: id,
  institution: '',
  type: 'chequing',
  currency: 'CAD',
  balanceCents: 10000,
  balanceUpdatedAt: balanceDay ? noon(balanceDay) : null,
  createdAt: 0,
});
const row = (id: string, accountId: string, date: string, amountCents: number): Transaction => ({
  id,
  accountId,
  date,
  amountCents,
  description: id,
  categoryId: null,
  notes: '',
  source: 'csv',
  createdAt: 0,
});

/** A demo session with these accounts and rows, whose own space's watchTransactions calls are recorded. */
async function storeWith(accounts: Account[], transactions: Transaction[]) {
  const root = createMemoryRoot(() => ({ accounts, categories: [], rules: [], transactions }));
  const store = root.personal;
  await store.ensureSetup('Test');
  const ranges: DateRange[] = [];
  const watch = store.watchTransactions;
  store.watchTransactions = (range, cb) => {
    ranges.push(range);
    return watch(range, cb);
  };
  return { root, store, ranges };
}

async function render(node: React.ReactNode) {
  let renderer: ReactTestRenderer;
  await act(async () => {
    renderer = create(<FinanceProvider>{node}</FinanceProvider>);
  });
  // The demo store answers on microtasks, a few rounds deep.
  for (let i = 0; i < 5; i++) await act(async () => undefined);
  return renderer!;
}

describe('finance hooks share their data', () => {
  afterEach(() => {
    mockRoot = null;
  });

  it('opens one listener for a range however many screens watch it, and gives them the same rows', async () => {
    const { root, ranges } = await storeWith([account('chq', null)], [row('a', 'chq', today, -500)]);
    mockRoot = root;
    const seen: (Transaction[] | null)[] = [];
    const range = { from: `${month}-01`, to: `${month}-28` };
    function Rows() {
      seen.push(useTransactions(range));
      return null;
    }
    const r = await render(
      <>
        <Rows />
        <Rows />
      </>
    );
    expect(ranges).toEqual([range]);
    const last = seen.slice(-2);
    expect(last[0]).not.toBeNull();
    expect(last[0]).toBe(last[1]);
    act(() => r.unmount());
  });

  it('works a month’s overview out once for Overview and Budget', async () => {
    const { root } = await storeWith([account('chq', null)], [row('a', 'chq', today, -500)]);
    mockRoot = root;
    const seen: unknown[] = [];
    function Overview() {
      seen.push(useMonthOverview(month));
      return null;
    }
    const r = await render(
      <>
        <Overview />
        <Overview />
      </>
    );
    const [a, b] = seen.slice(-2);
    expect(a).not.toBeNull();
    expect(a).toBe(b);
    act(() => r.unmount());
  });

  it('loads balances from each balance day and the last year’s statements, not the first statement ever', async () => {
    const recent = addMonths(month, -1) + '-15';
    const { root, store, ranges } = await storeWith([account('chq', recent), account('sav', null)], [row('a', 'chq', today, -500)]);
    // A statement imported three years ago.
    const old = `${Number(today.slice(0, 4)) - 3}-01-31`;
    const { createdAt: _, ...oldRow } = row('old', 'sav', old, -1);
    await store.addTransactions([oldRow], {
      accountId: 'sav',
      format: 'ofx',
      fileName: 'old.ofx',
      statementBalance: { cents: 1, date: old },
    });
    mockRoot = root;
    let balances: ReturnType<typeof useAccountBalances> = null;
    let savings: ReturnType<typeof useBalancesNow> = null;
    function Accounts() {
      balances = useAccountBalances();
      savings = useBalancesNow(['chq']);
      return null;
    }
    const r = await render(<Accounts />);
    expect(ranges.map((x) => x.from)).not.toContain(old);
    expect(ranges.every((x) => x.from >= recent || x.from === '9999-12-31')).toBe(true);
    expect(balances!.get('chq')!.now!.cents).toBe(10000 - 500);
    expect(savings!.get('chq')!.cents).toBe(10000 - 500);
    act(() => r.unmount());
  });
});

describe('the provider’s store', () => {
  afterEach(() => {
    mockRoot = null;
  });

  it('adds the other side of a transfer in a business’s space, with its original in the user’s, in one write', async () => {
    const root = createMemoryRoot(
      () => ({
        accounts: [account('chq', null)],
        categories: [],
        rules: [],
        transactions: [row('pay', 'chq', today, 3000)],
        businesses: [{ id: 'acme', name: 'Acme', accounts: [account('acme-chq', null)], categories: [], transactions: [] }],
      }),
      'u1'
    );
    await root.personal.ensureSetup('Pat');
    mockRoot = root;
    let store: FinanceStore | null = null;
    function Store() {
      store = useFinance().store;
      return null;
    }
    const r = await render(<Store />);
    const { createdAt: _, ...side } = row('pay-side', 'acme-chq', today, -3000);
    await act(() => store!.addTransferSide({ ...side, transferId: 'pay' }, { id: 'pay', patch: { transferId: 'pay-side' } }));
    expect(await root.spaceFor('acme').getTransaction('pay-side')).toEqual(expect.objectContaining({ transferId: 'pay' }));
    expect((await root.personal.getTransaction('pay'))?.transferId).toBe('pay-side');
    act(() => r.unmount());
  });
});

describe('the provider’s businesses', () => {
  afterEach(() => {
    mockRoot = null;
  });

  /** Renders a screen that reads the businesses, and what it saw last: the list and the profile. */
  async function watchBusinesses(root: FinanceRoot) {
    mockRoot = root;
    const seen: { businesses: BusinessAccess[]; income: number | null | undefined }[] = [];
    function Businesses() {
      const { businesses, profile } = useFinance();
      seen.push({ businesses, income: profile?.monthlyIncomeCents });
      return null;
    }
    const r = await render(<Businesses />);
    const settle = async (write: Promise<void>) => {
      await act(() => write);
      for (let i = 0; i < 5; i++) await act(async () => undefined);
    };
    return { last: () => seen[seen.length - 1], settle, unmount: () => act(() => r.unmount()) };
  }

  it('keeps the same list across a profile write that leaves it as it was, and makes a new one when a business changes', async () => {
    const root = createMemoryRoot(() => ({ accounts: [], categories: [], rules: [], transactions: [], businesses: [{ id: 'acme', name: 'Acme', accounts: [], categories: [], transactions: [] }] }), 'u1');
    await root.personal.ensureSetup('Pat');
    const { last, settle, unmount } = await watchBusinesses(root);
    const before = last().businesses;
    expect(before.map((b) => b.name)).toEqual(['Acme']);

    await settle(root.personal.updateProfile({ monthlyIncomeCents: 500000 }));
    expect(last().income).toBe(500000);
    expect(last().businesses).toBe(before);

    await settle(root.sharing.updateBusiness('acme', { name: 'Acme Ltd' }));
    expect(last().businesses).not.toBe(before);
    expect(last().businesses.map((b) => b.name)).toEqual(['Acme Ltd']);
    unmount();
  });

  it('keeps the same list across a profile write in legacy mode, where the businesses are in the profile', async () => {
    const root = createMemoryRoot(() => ({ accounts: [], categories: [], rules: [], transactions: [] }), 'u1');
    await root.personal.ensureSetup('Pat');
    await root.personal.updateProfile({ layout: 1, businesses: [{ id: 'old', name: 'Old Co' }] });
    const { last, settle, unmount } = await watchBusinesses(root);
    const before = last().businesses;
    expect(before.map((b) => [b.name, b.role])).toEqual([['Old Co', 'owner']]);

    await settle(root.personal.updateProfile({ monthlyIncomeCents: 500000 }));
    expect(last().income).toBe(500000);
    expect(last().businesses).toBe(before);

    await settle(root.personal.updateProfile({ businesses: [{ id: 'old', name: 'Old Co Ltd' }] }));
    expect(last().businesses).not.toBe(before);
    expect(last().businesses.map((b) => b.name)).toEqual(['Old Co Ltd']);
    unmount();
  });

  it('copies the owner’s names to the businesses they own, a stale copy on load and a change as it’s saved, for their members’ imports', async () => {
    const root = createMemoryRoot(() => ({ accounts: [], categories: [], rules: [], transactions: [] }), 'u1');
    await root.personal.ensureSetup('Pat');
    await root.sharing.createBusiness('Studio', []);
    // Changed while the app wasn't open: the business still has the names it was made with.
    await root.personal.updateProfile({ ownNames: ['Pat Lee'] });
    const { last, settle, unmount } = await watchBusinesses(root);
    expect(last().businesses.map((b) => [b.ownerName, b.ownerNames])).toEqual([['Pat', ['Pat', 'Pat Lee']]]);

    await settle(root.personal.updateProfile({ displayName: 'Patricia Lee' }));
    expect(last().businesses.map((b) => [b.ownerName, b.ownerNames])).toEqual([['Patricia Lee', ['Patricia Lee', 'Pat Lee']]]);
    unmount();
  });
});

describe('business ranges', () => {
  it('reach MATCH_MARGIN_DAYS past the year shown and the set-aside’s years, for the deposits confirming their payments', () => {
    expect(businessYearRange('2025')).toEqual({ from: '2024-04-01', to: addDays('2025-12-31', MATCH_MARGIN_DAYS) });
    expect(businessYearRange('2025').from <= addDays('2025-01-01', -MATCH_MARGIN_DAYS)).toBe(true);
    // Before April 30, last year's tax may still be due: the set-aside starts with last year.
    expect(planRange('2026-02-10', true)).toEqual({ from: addDays('2025-01-01', -MATCH_MARGIN_DAYS), to: addDays('2026-12-31', MATCH_MARGIN_DAYS) });
    // Without a business, no invoice payments are matched: the history and the transfers' days only.
    expect(planRange('2026-02-10', false)).toEqual({ from: '2025-09-01', to: addDays('2026-12-31', MAX_TRANSFER_DAYS) });
  });
});
