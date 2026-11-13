import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { TextInput } from 'react-native';

import { BUSINESS_CATEGORIES, defaultCategories } from '@/lib/defaults';
import type { Account, BusinessAccess, Category, Transaction } from '@/lib/types';

import { CategoryPicker, TransactionEditor } from '../finance';

const mockAddTransactions = jest.fn();
const account: Account = { id: 'chq', name: 'Chequing', institution: '', type: 'chequing', currency: 'CAD', balanceCents: 0, balanceUpdatedAt: null, createdAt: 0 };
const categories = defaultCategories();
const mockFinance = {
  store: { addTransactions: mockAddTransactions },
  accounts: [account],
  accountsById: new Map([[account.id, account]]),
  categories,
  categoriesById: new Map(categories.map((c) => [c.id, c])),
  profile: { displayName: 'Test', monthlyIncomeCents: null, targets: { needs: 50, wants: 30, savings: 20 }, createdAt: 0 },
  // No businesses: the editor offers none.
  businesses: [],
  shared: true,
  categoriesOf: () => categories,
};
jest.mock('@/data/finance', () => ({ useFinance: () => mockFinance, useRulesOf: () => () => [] }));
// The sheet is a Modal: only its contents and footer matter here.
jest.mock('../ui', () => {
  const actual = jest.requireActual('../ui');
  const { createElement, Fragment } = jest.requireActual('react');
  return { ...actual, Sheet: ({ children, footer }: { children: unknown; footer: unknown }) => createElement(Fragment, null, children, footer) };
});
jest.mock('../receipt', () => ({ ReceiptSection: () => null }));
jest.mock('@/global.css', () => ({}));

/** The Save button's press handler, as the user taps it. */
const save = (r: ReactTestRenderer) => r.root.findAll((n) => n.props.label === 'Save' && typeof n.props.onPress === 'function')[0].props.onPress as () => Promise<void>;

async function addForm() {
  const onClose = jest.fn();
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<TransactionEditor visible transaction={null} onClose={onClose} defaultAccountId="chq" />);
  });
  const [description, amount] = r.root.findAllByType(TextInput);
  await act(async () => {
    description.props.onChangeText('Loblaws');
    amount.props.onChangeText('24.99');
  });
  return { r, onClose };
}

describe('adding a transaction by hand', () => {
  beforeEach(() => mockAddTransactions.mockReset());

  it('adds one row for a double tap on Save', async () => {
    let finish: (v: unknown) => void = () => undefined;
    mockAddTransactions.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const { r, onClose } = await addForm();
    await act(async () => {
      void save(r)();
      void save(r)();
    });
    await act(async () => finish({ added: 1, skipped: 0, importId: null }));
    expect(mockAddTransactions).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('saves the same row again after a failed save, not a second one', async () => {
    mockAddTransactions.mockRejectedValueOnce(new Error('Can’t reach the server')).mockResolvedValueOnce({ added: 1, skipped: 0, importId: null });
    const { r, onClose } = await addForm();
    await act(() => save(r)());
    expect(onClose).not.toHaveBeenCalled();
    await act(() => save(r)());
    expect(onClose).toHaveBeenCalledTimes(1);
    const [[first], [second]] = mockAddTransactions.mock.calls;
    expect(first[0].id).toMatch(/^manual-/);
    expect(second[0]).toEqual(first[0]);
  });
});

describe('changing whose money a row is', () => {
  // B1 is the user's own business, with a category of their own; S is someone else's, whose books they keep.
  const studio: Category = { id: 'studio-rent', name: 'Studio rent', group: 'business', monthlyLimitCents: null, order: 0 };
  const business = (id: string, role: BusinessAccess['role']) =>
    ({ id, name: id, role, ownerUid: role === 'owner' ? 'me' : 'them', ownerName: '', hst: null, shared: role !== 'owner' }) as BusinessAccess;
  const theirs = [...categories, ...(BUSINESS_CATEGORIES as Category[])];
  const saved = { ...mockFinance };
  beforeEach(() => {
    mockAddTransactions.mockReset().mockResolvedValue({ added: 1, skipped: 0, importId: null });
    Object.assign(mockFinance, {
      businesses: [business('b1', 'owner'), business('s', 'editor')],
      categoriesById: new Map([...theirs, studio].map((c) => [c.id, c])),
      categoriesOf: (id: string | null) => (id === 's' ? theirs : [...theirs, studio]),
      roleOf: (id: string) => (id === 'b1' ? 'owner' : id === 's' ? 'editor' : null),
    });
  });
  afterAll(() => Object.assign(mockFinance, saved));

  const belongsTo = (r: ReactTestRenderer) => r.root.findAll((n) => n.props.label === 'Belongs to' && typeof n.props.onChange === 'function')[0].props.onChange as (v: string) => void;

  async function fileAs(category: string, from: string, to: string) {
    const { r } = await addForm();
    await act(async () => belongsTo(r)(from));
    await act(async () => r.root.findByType(CategoryPicker).props.onChange(category));
    await act(async () => belongsTo(r)(to));
    await act(() => save(r)());
    return mockAddTransactions.mock.calls[0][0][0].categoryId;
  }

  it('drops a category the new owner doesn’t have', async () => {
    expect(await fileAs('studio-rent', 'b1', 's')).toBeNull();
  });

  it('keeps one they have', async () => {
    expect(await fileAs('biz-advertising', 'b1', 's')).toBe('biz-advertising');
  });
});

describe('"Moved to another of my accounts…"', () => {
  // A TFSA deposit paid as a pre-authorized debit to the institution: the Transfers review doesn't list it.
  const tfsa: Account = { ...account, id: 'tfsa', name: 'iA TFSA', type: 'tfsa', createdAt: 1 };
  const pad: Transaction = {
    id: 'pad',
    accountId: 'chq',
    date: '2026-10-01',
    amountCents: -25000,
    description: 'PREAUTHORIZED DEBIT INDUSTRIAL ALLIANCE',
    categoryId: 'tfsa',
    notes: '',
    source: 'csv',
    createdAt: 0,
  };
  const store = {
    addTransactions: mockAddTransactions,
    addTransferSide: jest.fn(async () => undefined),
    updateAccount: jest.fn(async () => undefined),
    getAccountTransactions: jest.fn(async () => [pad]),
    getTransactionsOn: jest.fn(async () => []),
  };
  const saved = { ...mockFinance };
  beforeEach(() => {
    Object.values(store).forEach((f) => f.mockClear());
    Object.assign(mockFinance, { store, accounts: [account, tfsa], accountsById: new Map([account, tfsa].map((a) => [a.id, a])), roleOf: () => null });
  });
  afterAll(() => Object.assign(mockFinance, saved));

  const pressLabel = (r: ReactTestRenderer, label: string) => r.root.findAll((n) => n.props.label === label && typeof n.props.onPress === 'function')[0].props.onPress();

  it('adds the other side to the account picked, links it, and with "Do this every time" keeps doing so', async () => {
    const onClose = jest.fn();
    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(<TransactionEditor visible transaction={pad} onClose={onClose} />);
    });
    await act(async () => pressLabel(r, 'Moved to another of my accounts…'));
    // The only account it can go to is picked already.
    await act(async () => r.root.findAll((n) => n.props.options?.[0]?.value === 'every' && typeof n.props.onChange === 'function')[0].props.onChange('every'));
    await act(async () => pressLabel(r, 'Add to iA TFSA'));
    expect(store.addTransferSide).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'tfsa', amountCents: 25000, transferId: 'pad' }),
      expect.objectContaining({ id: 'pad', patch: expect.objectContaining({ categoryId: 'tfsa' }) })
    );
    expect(store.updateAccount).toHaveBeenCalledWith('chq', { autoTransfers: [expect.objectContaining({ pattern: 'DEBIT INDUSTRIAL', toAccountId: 'tfsa', direction: 'out' })] });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('offers "Do this every time" from a business’s account only for that business’s, but adds the side once anywhere', async () => {
    // The business's chequing paying the owner's personal TFSA: a bookkeeper importing it couldn't open the TFSA.
    const bizChq: Account = { ...account, businessId: 'acme' };
    Object.assign(mockFinance, { accounts: [bizChq, tfsa], accountsById: new Map([bizChq, tfsa].map((a) => [a.id, a])), roleOf: () => 'owner' });
    const onClose = jest.fn();
    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(<TransactionEditor visible transaction={pad} onClose={onClose} />);
    });
    await act(async () => pressLabel(r, 'Moved to another of my accounts…'));
    expect(r.root.findAll((n) => n.props.options?.[0]?.value === 'every')).toHaveLength(0);
    expect(JSON.stringify(r.toJSON())).toContain('only fills another account of the same business');
    await act(async () => pressLabel(r, 'Add to iA TFSA'));
    expect(store.addTransferSide).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'tfsa', transferId: 'pad' }), expect.anything());
    expect(store.updateAccount).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('isn’t offered for a linked row', async () => {
    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(<TransactionEditor visible transaction={{ ...pad, transferId: 'x' }} onClose={jest.fn()} />);
    });
    expect(r.root.findAll((n) => n.props.label === 'Moved to another of my accounts…')).toHaveLength(0);
  });
});
