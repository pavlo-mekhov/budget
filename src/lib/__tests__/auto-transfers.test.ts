import {
  autoTransferFor,
  autoTransfersInto,
  awaitsOtherSide,
  canAutoTransferTo,
  canTargetAccount,
  directionOf,
  planAutoTransfers,
  withAutoTransfer,
  withoutAutoTransfer,
} from '../auto-transfers';
import { MAX_AUTO_TRANSFERS, type Account, type AutoTransfer, type Role, type Transaction } from '../types';

const account = (id: string, patch: Partial<Account> = {}): Account => ({
  id,
  name: id,
  institution: '',
  type: 'chequing',
  currency: 'CAD',
  balanceCents: 0,
  balanceUpdatedAt: null,
  createdAt: 0,
  ...patch,
});
const row = (id: string, accountId: string, amountCents: number, description: string, patch: Partial<Transaction> = {}): Transaction => ({
  id,
  accountId,
  date: '2026-10-15',
  amountCents,
  description,
  categoryId: null,
  notes: '',
  source: 'csv',
  createdAt: 0,
  ...patch,
});
const setting = (pattern: string, toAccountId = 'tfsa', direction: AutoTransfer['direction'] = 'out'): AutoTransfer => ({ pattern, toAccountId, direction, createdAt: 1 });
const ownAll = (): Role | null => null;

describe('auto-transfer settings', () => {
  it('adds one, replaces one for the same text and direction, and refuses one past the cap', () => {
    const first = withAutoTransfer(undefined, setting('TFSA CONTRIBUTION'));
    expect(first).toEqual([setting('TFSA CONTRIBUTION')]);
    // Another target for the same transfers: the newer choice.
    expect(withAutoTransfer(first!, setting('TFSA CONTRIBUTION', 'rrsp'))).toEqual([setting('TFSA CONTRIBUTION', 'rrsp')]);
    // Money coming back is another setting.
    expect(withAutoTransfer(first!, setting('TFSA CONTRIBUTION', 'tfsa', 'in'))).toHaveLength(2);
    const full = Array.from({ length: MAX_AUTO_TRANSFERS }, (_, i) => setting(`PATTERN ${i}`));
    expect(withAutoTransfer(full, setting('ONE MORE'))).toBeNull();
    expect(withAutoTransfer(full, setting('PATTERN 0', 'rrsp'))).toHaveLength(MAX_AUTO_TRANSFERS);
  });

  it('removes only the one given', () => {
    const list = [setting('TFSA CONTRIBUTION'), setting('RRSP CONTRIBUTION', 'rrsp')];
    expect(withoutAutoTransfer(list, setting('TFSA CONTRIBUTION'))).toEqual([setting('RRSP CONTRIBUTION', 'rrsp')]);
    // Same text, but a target since replaced: nothing goes.
    expect(withoutAutoTransfer(list, setting('TFSA CONTRIBUTION', 'fhsa'))).toEqual(list);
    expect(withoutAutoTransfer(undefined, setting('X'))).toEqual([]);
  });

  it('lists the settings that fill an account, with the account each is on', () => {
    const chq = account('chq', { autoTransfers: [setting('TFSA CONTRIBUTION'), setting('RRSP', 'rrsp')] });
    expect(autoTransfersInto([chq, account('tfsa')], 'tfsa')).toEqual([{ source: chq, setting: setting('TFSA CONTRIBUTION') }]);
  });
});

describe('autoTransferFor', () => {
  it('matches the text as a learned rule does, in the setting’s direction, the longest text winning', () => {
    const settings = [setting('TFSA'), setting('TFSA CONTRIBUTION', 'fhsa'), setting('TFSA', 'tfsa', 'in')];
    expect(autoTransferFor({ description: 'Internet Banking TFSA CONTRIBUTION 000123', amountCents: -50000 }, settings)?.toAccountId).toBe('fhsa');
    expect(autoTransferFor({ description: 'TFSA top-up', amountCents: -100 }, settings)).toEqual(setting('TFSA'));
    expect(autoTransferFor({ description: 'TFSA WITHDRAWAL', amountCents: 100 }, settings)).toEqual(setting('TFSA', 'tfsa', 'in'));
    // Whole words only, as rules: "TFSAX" isn't "TFSA".
    expect(autoTransferFor({ description: 'TFSAX FEE', amountCents: -100 }, settings)).toBeNull();
    expect(autoTransferFor({ description: 'TFSA', amountCents: -100 }, undefined)).toBeNull();
    expect(directionOf({ amountCents: -1 })).toBe('out');
    expect(directionOf({ amountCents: 1 })).toBe('in');
  });
});

describe('which rows and targets', () => {
  it('leaves rows that are linked, said not to be transfers, marked as having no other side, split, added, or mirrors', () => {
    const t = row('t', 'chq', -100, 'TFSA');
    expect(awaitsOtherSide(t)).toBe(true);
    expect(awaitsOtherSide({ ...t, transferId: 'x' })).toBe(false);
    // Unlinked: by the user (or its other side deleted), so not linked again by itself.
    expect(awaitsOtherSide({ ...t, transferId: null })).toBe(false);
    expect(awaitsOtherSide({ ...t, notTransfer: true })).toBe(false);
    expect(awaitsOtherSide({ ...t, noOtherSide: true })).toBe(false);
    expect(awaitsOtherSide({ ...t, splits: [{ amountCents: -100, categoryId: null }] })).toBe(false);
    expect(awaitsOtherSide({ ...t, source: 'transfer' })).toBe(false);
    expect(awaitsOtherSide({ ...t, source: 'mirror' })).toBe(false);
    expect(awaitsOtherSide({ ...t, amountCents: 0 })).toBe(false);
  });

  it('targets only another account of the same person’s money that the user may change', () => {
    const chq = account('chq');
    const roles: Record<string, Role> = { mine: 'owner', kept: 'editor', read: 'viewer' };
    const roleOf = (b: string) => roles[b] ?? null;
    expect(canTargetAccount(chq, account('tfsa'), roleOf)).toBe(true);
    expect(canTargetAccount(chq, account('biz', { businessId: 'mine' }), roleOf)).toBe(true);
    expect(canTargetAccount(chq, undefined, roleOf)).toBe(false);
    expect(canTargetAccount(chq, chq, roleOf)).toBe(false);
    // A business the user keeps the books for is its owner's money; one they only read, they can't write to.
    expect(canTargetAccount(chq, account('kept-sav', { businessId: 'kept' }), roleOf)).toBe(false);
    expect(canTargetAccount(account('kept-chq', { businessId: 'kept' }), account('kept-sav', { businessId: 'kept' }), roleOf)).toBe(true);
    expect(canTargetAccount(account('read-chq', { businessId: 'read' }), account('read-sav', { businessId: 'read' }), roleOf)).toBe(false);
  });

  it('fills from a business’s account only that business’s, which its bookkeepers can open; from a personal one, the owner’s', () => {
    const roles: Record<string, Role> = { mine: 'owner', other: 'owner', kept: 'editor' };
    const roleOf = (b: string) => roles[b] ?? null;
    const bizChq = account('biz-chq', { businessId: 'mine' });
    expect(canAutoTransferTo(bizChq, account('biz-sav', { businessId: 'mine' }), roleOf)).toBe(true);
    // The owner's personal TFSA, or their other business: a bookkeeper of this one can't open either.
    expect(canAutoTransferTo(bizChq, account('tfsa'), roleOf)).toBe(false);
    expect(canAutoTransferTo(bizChq, account('other-sav', { businessId: 'other' }), roleOf)).toBe(false);
    // Only the owner imports into their personal accounts, and their undo reaches their businesses.
    expect(canAutoTransferTo(account('chq'), account('tfsa'), roleOf)).toBe(true);
    expect(canAutoTransferTo(account('chq'), account('biz-sav', { businessId: 'mine' }), roleOf)).toBe(true);
    expect(canAutoTransferTo(account('kept-chq', { businessId: 'kept' }), account('kept-sav', { businessId: 'kept' }), roleOf)).toBe(true);
    // Still everything canTargetAccount refuses.
    expect(canAutoTransferTo(bizChq, undefined, roleOf)).toBe(false);
    expect(canAutoTransferTo(account('chq'), account('kept-sav', { businessId: 'kept' }), roleOf)).toBe(false);
  });
});

describe('planAutoTransfers', () => {
  const chq = account('chq', { autoTransfers: [setting('TFSA CONTRIBUTION')] });
  const accounts = [chq, account('tfsa', { type: 'tfsa' }), account('visa', { type: 'credit' })];
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const deposit = row('dep', 'chq', -50000, 'TFSA CONTRIBUTION');

  it('adds the other side when there’s none anywhere', () => {
    const plan = planAutoTransfers([deposit, row('coffee', 'chq', -450, 'TIM HORTONS')], [], byId, ownAll);
    expect(plan).toEqual({ pairs: [], add: [{ t: deposit, target: byId.get('tfsa') }] });
  });

  it('links to the target’s row when its statement is in already, the closest first, each once', () => {
    const second = { ...deposit, id: 'dep2', date: '2026-10-16' };
    const near = row('tfsa-in', 'tfsa', 50000, 'CONTRIBUTION', { date: '2026-10-16' });
    const far = row('tfsa-far', 'tfsa', 50000, 'CONTRIBUTION', { date: '2026-10-19' });
    const plan = planAutoTransfers([deposit, second], [near, far, deposit, second], byId, ownAll);
    expect(plan.add).toEqual([]);
    expect(plan.pairs.map((p) => [p.out.id, p.in.id, p.days])).toEqual([
      ['dep', 'tfsa-in', 1],
      ['dep2', 'tfsa-far', 3],
    ]);
  });

  it('leaves a row for the review when another account has a side that fits it', () => {
    const plan = planAutoTransfers([deposit], [row('visa-in', 'visa', 50000, 'PAYMENT THANK YOU')], byId, ownAll);
    expect(plan).toEqual({ pairs: [], add: [] });
  });

  it('adds a side when the rows that look like one can’t be it', () => {
    const nearby = [
      row('linked', 'tfsa', 50000, 'X', { transferId: 'other' }),
      row('late', 'tfsa', 50000, 'X', { date: '2026-10-20' }),
      row('other-amount', 'tfsa', 50001, 'X'),
      row('dismissed', 'tfsa', 50000, 'X', { notTransferWith: ['dep'] }),
      row('not-transfer', 'visa', 50000, 'X', { notTransfer: true }),
    ];
    expect(planAutoTransfers([deposit], nearby, byId, ownAll).add.map((a) => a.t.id)).toEqual(['dep']);
  });

  it('skips rows already linked, and settings whose target is gone or out of reach', () => {
    expect(planAutoTransfers([{ ...deposit, transferId: 'xfer-1' }], [], byId, ownAll)).toEqual({ pairs: [], add: [] });
    const gone = new Map(byId).set('chq', { ...chq, autoTransfers: [setting('TFSA CONTRIBUTION', 'deleted')] });
    expect(planAutoTransfers([deposit], [], gone, ownAll)).toEqual({ pairs: [], add: [] });
    // The TFSA moved into a business the user only keeps the books for: not their money any more.
    const moved = new Map(byId).set('tfsa', account('tfsa', { businessId: 'kept' }));
    expect(planAutoTransfers([deposit], [], moved, () => 'editor')).toEqual({ pairs: [], add: [] });
  });

  it('skips a setting on a business’s account whose target is outside that business, as a bookkeeper’s import would', () => {
    // Saved before the pickers kept it to the business, or the business's chequing moved in since: the owner's
    // personal TFSA, which none of its bookkeepers can open.
    const bizChq = account('chq', { businessId: 'acme', autoTransfers: [setting('TFSA CONTRIBUTION')] });
    const withBiz = new Map(byId).set('chq', bizChq);
    expect(planAutoTransfers([deposit], [], withBiz, () => 'owner')).toEqual({ pairs: [], add: [] });
    // To another account of the business, it goes on.
    const bizTfsa = new Map(withBiz).set('tfsa', account('tfsa', { type: 'tfsa', businessId: 'acme' }));
    expect(planAutoTransfers([deposit], [], bizTfsa, () => 'owner').add.map((a) => a.target.id)).toEqual(['tfsa']);
  });

  it('pairs a deposit into the account with the other side going out', () => {
    const tfsa = account('tfsa', { type: 'tfsa', autoTransfers: [setting('FROM CHEQUING', 'chq', 'in')] });
    const back = row('back', 'tfsa', 20000, 'TRANSFER FROM CHEQUING');
    const out = row('out', 'chq', -20000, 'TFSA', { date: '2026-10-14' });
    const plan = planAutoTransfers([back], [out], new Map([...byId, ['tfsa', tfsa]]), ownAll);
    expect(plan.pairs.map((p) => [p.out.id, p.in.id])).toEqual([['out', 'back']]);
  });
});
