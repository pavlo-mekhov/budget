import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { TextInput } from 'react-native';

import { defaultCategories } from '@/lib/defaults';
import type { Account } from '@/lib/types';

import { TransactionEditor } from '../finance';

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
