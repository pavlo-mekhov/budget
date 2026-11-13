import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import type { Account, AutoTransfer, Role } from '@/lib/types';

import { AutoTransfersSection } from '../auto-transfers';

const acct = (id: string, name: string, patch: Partial<Account> = {}): Account => ({
  id,
  name,
  institution: '',
  type: 'chequing',
  currency: 'CAD',
  balanceCents: 0,
  balanceUpdatedAt: null,
  createdAt: 0,
  ...patch,
});
const setting = (toAccountId: string): AutoTransfer => ({ pattern: 'TFSA CONTRIBUTION', toAccountId, direction: 'out', createdAt: 1 });
const mockFinance: { accounts: Account[]; accountsById: Map<string, Account>; store: object; roleOf: (b: string) => Role | null } = {
  accounts: [],
  accountsById: new Map(),
  store: {},
  roleOf: () => null,
};
jest.mock('@/data/finance', () => ({ useFinance: () => mockFinance }));
jest.mock('../undo-toast', () => ({ useUndo: () => jest.fn() }));
jest.mock('@/global.css', () => ({}));

async function sheetFor(accounts: Account[], accountId: string, role: Role | null) {
  Object.assign(mockFinance, { accounts, accountsById: new Map(accounts.map((a) => [a.id, a])), roleOf: () => role });
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<AutoTransfersSection accountId={accountId} />);
  });
  return { text: JSON.stringify(r.toJSON()), removes: r.root.findAll((n) => n.props.label === 'Remove' && typeof n.props.onPress === 'function').length };
}

describe('AutoTransfersSection', () => {
  it('says a setting filling another account of the business is in use', async () => {
    const chq = acct('chq', 'Acme chequing', { businessId: 'acme', autoTransfers: [setting('sav')] });
    const { text, removes } = await sheetFor([chq, acct('sav', 'Acme savings', { businessId: 'acme' })], 'chq', 'editor');
    expect(text).toContain('Fills Acme savings automatically');
    expect(removes).toBe(1);
  });

  it('shows a bookkeeper a target outside the business as one they can’t open, not a deleted one, and as not in use', async () => {
    // The owner's personal TFSA, which the bookkeeper can't read.
    const chq = acct('chq', 'Acme chequing', { businessId: 'acme', autoTransfers: [setting('owners-tfsa')] });
    const { text } = await sheetFor([chq], 'chq', 'editor');
    expect(text).toContain('No longer fills an account you can’t open automatically');
    expect(text).toContain('fills only that business’s accounts');
    expect(text).not.toContain('deleted');
  });

  it('shows the owner such a setting as not in use, and a deleted target as deleted', async () => {
    const chq = acct('chq', 'Acme chequing', { businessId: 'acme', autoTransfers: [setting('tfsa'), { ...setting('gone'), pattern: 'RRSP' }] });
    const { text } = await sheetFor([chq, acct('tfsa', 'iA TFSA')], 'chq', 'owner');
    expect(text).toContain('No longer fills iA TFSA automatically');
    expect(text).toContain('No longer fills a deleted account automatically');
  });

  it('offers Remove only to someone who may change the account it’s on', async () => {
    const chq = acct('chq', 'Acme chequing', { businessId: 'acme', autoTransfers: [setting('sav')] });
    expect((await sheetFor([chq, acct('sav', 'Acme savings', { businessId: 'acme' })], 'chq', 'viewer')).removes).toBe(0);
  });
});
