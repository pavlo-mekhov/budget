import type { ConnectorChange, RowChange } from '../connector-changes';
import { planUndo as planWith, rowsToRead, rowsWritten, undoLanded, type UndoScope, type UndoWrite } from '../connector-undo';
import type { Transaction } from '../types';

const tx = (id: string, extra: Partial<Transaction> = {}): Transaction => ({
  id,
  accountId: 'chq',
  date: '2026-11-03',
  amountCents: -1250,
  description: `Row ${id}`,
  categoryId: null,
  notes: '',
  source: 'manual',
  createdAt: 1,
  ...extra,
});

const categories = [
  { id: 'move', group: 'transfer' as const },
  { id: 'food', group: 'needs' as const },
];
/** The person's own money and business b1, on the accounts the rows here use. */
const open: UndoScope = { spaces: new Set(['personal', 'b1']), accounts: new Set(['chq', 'visa']) };
const planUndo = (c: Parameters<typeof planWith>[0], current: Parameters<typeof planWith>[1], scope = open) => planWith(c, current, categories, scope);

const change = (changes: RowChange[], extra: Partial<ConnectorChange> = {}): ConnectorChange => ({
  id: 'c1',
  uid: 'u1',
  grantId: 'g1',
  clientName: 'Claude',
  clientHost: 'claude.ai',
  tool: 'update_transaction',
  summary: 'Changed a transaction',
  changes,
  createdAt: 1,
  expiresAt: 2,
  undoneAt: null,
  ...extra,
});

describe('rowsToRead', () => {
  it('lists every row the change touched and the other sides it would relink, once each', () => {
    const c = change([
      { kind: 'delete', space: 'personal', id: 'a', before: tx('a', { transferId: null }), relink: { id: 'b', patch: { transferId: 'a' } } },
      { kind: 'update', space: 'personal', id: 'b', before: { notes: '' }, after: { notes: 'x' } },
      { kind: 'add', space: 'personal', id: 'c', after: tx('c') },
    ]);
    expect(rowsToRead(c)).toEqual(['a', 'b', 'c']);
  });

  it('lists the other side a deleted row was linked to, relinked or not', () => {
    const c = change([{ kind: 'delete', space: 'personal', id: 'a', before: tx('a', { transferId: 'z' }) }]);
    expect(rowsToRead(c)).toEqual(['a', 'z']);
  });
});

describe('planUndo: add', () => {
  const added = tx('n', { source: 'manual', description: 'Coffee', categoryId: 'food' });
  const c = change([{ kind: 'add', space: 'personal', id: 'n', after: added }], { tool: 'add_transaction' });

  it('deletes a row the app added, as it is now', () => {
    const now = { ...added, notDuplicate: true };
    expect(planUndo(c, [now])).toEqual({ ok: true, writes: [{ kind: 'delete', row: now }] });
  });

  it('has nothing to do when the row is gone already', () => {
    expect(planUndo(c, [])).toEqual({ ok: true, writes: [] });
  });

  it.each([
    ['categoryId', { categoryId: 'fun' }],
    ['description', { description: 'Tea' }],
    ['notes', { notes: 'mine now' }],
    ['date', { date: '2026-11-04' }],
    ['amountCents', { amountCents: -1300 }],
    ['accountId', { accountId: 'visa' }],
  ])('refuses when its %s was changed since', (_field, patch) => {
    const plan = planUndo(c, [{ ...added, ...patch }]);
    expect(plan.ok).toBe(false);
    expect(!plan.ok && plan.reason).toMatch(/changed since: delete it yourself/);
  });

  it('takes a missing category or notes as blank', () => {
    const { notes: _n, ...noNotes } = added;
    expect(planUndo(change([{ kind: 'add', space: 'personal', id: 'n', after: noNotes as Transaction }]), [added]).ok).toBe(true);
  });

  it('refuses when a receipt was attached since, as deleting it would delete the receipt', () => {
    const plan = planUndo(c, [{ ...added, receiptId: 'r1' }]);
    expect(!plan.ok && plan.reason).toMatch(/receipt/);
  });

  it('refuses, rather than taking it as gone, when its business is no longer one the person may change', () => {
    const inBusiness = change([{ kind: 'add', space: 'b1', id: 'n', after: added }], { tool: 'add_transaction' });
    const plan = planUndo(inBusiness, [], { ...open, spaces: new Set(['personal']) });
    expect(!plan.ok && plan.reason).toMatch(/business you can’t change/);
  });
});

describe('planUndo: update', () => {
  const c = change([
    { kind: 'update', space: 'personal', id: 'a', before: { categoryId: null, notes: '' }, after: { categoryId: 'food', notes: 'lunch' } },
  ]);

  it('writes the fields back as they were', () => {
    expect(planUndo(c, [tx('a', { categoryId: 'food', notes: 'lunch' })])).toEqual({
      ok: true,
      writes: [{ kind: 'update', id: 'a', patch: { categoryId: null, notes: '' } }],
    });
  });

  it('only touches the fields the app wrote', () => {
    const plan = planUndo(c, [tx('a', { categoryId: 'food', notes: 'lunch', description: 'Changed by the person' })]);
    expect(plan).toEqual({ ok: true, writes: [{ kind: 'update', id: 'a', patch: { categoryId: null, notes: '' } }] });
  });

  it('refuses when any field it wrote was changed since', () => {
    const plan = planUndo(c, [tx('a', { categoryId: 'fun', notes: 'lunch' })]);
    expect(plan.ok).toBe(false);
    expect(!plan.ok && plan.reason).toMatch(/changed since/);
  });

  it('refuses when the row is gone', () => {
    const plan = planUndo(c, []);
    expect(plan.ok).toBe(false);
    expect(!plan.ok && plan.reason).toMatch(/deleted since/);
  });

  it('puts back a date and amount on a row added by hand', () => {
    const dated = change([{ kind: 'update', space: 'b1', id: 'a', before: { date: '2026-11-01', amountCents: -500 }, after: { date: '2026-11-02', amountCents: -600 } }]);
    expect(planUndo(dated, [tx('a', { date: '2026-11-02', amountCents: -600 })])).toEqual({
      ok: true,
      writes: [{ kind: 'update', id: 'a', patch: { date: '2026-11-01', amountCents: -500 } }],
    });
  });

  const split = [
    { amountCents: -4000, categoryId: 'food' },
    { amountCents: -2000, categoryId: 'fun' },
  ];

  it('refuses to put back an amount or category on a row split in parts since, whose parts add up to it', () => {
    const amount = change([{ kind: 'update', space: 'personal', id: 'a', before: { amountCents: -5000 }, after: { amountCents: -6000 } }]);
    const plan = planUndo(amount, [tx('a', { amountCents: -6000, splits: split })]);
    expect(!plan.ok && plan.reason).toMatch(/split in parts since/);
    // Filed as uncategorized by the app, then split (which leaves the category blank): not filed back under one.
    const filed = change([{ kind: 'update', space: 'personal', id: 'a', before: { categoryId: 'food' }, after: { categoryId: null } }]);
    expect(planUndo(filed, [tx('a', { splits: split })]).ok).toBe(false);
  });

  it('still puts back a date or description on a row split since: its parts carry neither', () => {
    const dated = change([{ kind: 'update', space: 'personal', id: 'a', before: { date: '2026-11-01', description: 'A' }, after: { date: '2026-11-02', description: 'B' } }]);
    expect(planUndo(dated, [tx('a', { date: '2026-11-02', description: 'B', splits: split })]).ok).toBe(true);
  });

  it.each([
    ['amountCents', { amountCents: -5000 }, { amountCents: -6000 }],
    ['date', { date: '2026-11-01' }, { date: '2026-11-02' }],
    ['categoryId', { categoryId: null }, { categoryId: 'food' }],
  ])('refuses to put back its %s on a row linked as a transfer since', (_field, before, after) => {
    const c = change([{ kind: 'update', space: 'personal', id: 'a', before, after }]);
    const plan = planUndo(c, [tx('a', { ...after, transferId: 'b' })]);
    expect(!plan.ok && plan.reason).toMatch(/linked as a transfer since/);
  });

  it('still puts back the notes on a row linked as a transfer since', () => {
    const c = change([{ kind: 'update', space: 'personal', id: 'a', before: { notes: '' }, after: { notes: 'rent' } }]);
    expect(planUndo(c, [tx('a', { notes: 'rent', transferId: 'b' })])).toEqual({ ok: true, writes: [{ kind: 'update', id: 'a', patch: { notes: '' } }] });
  });
});

describe('planUndo: delete', () => {
  const was = tx('a', { description: 'Rent', categoryId: 'housing', transferId: 'b' });
  const relink = { id: 'b', patch: { transferId: 'a', categoryId: 'transfer' } };

  it('restores the row whole', () => {
    const c = change([{ kind: 'delete', space: 'personal', id: 'a', before: tx('a') }], { tool: 'delete_transaction' });
    expect(planUndo(c, [])).toEqual({ ok: true, writes: [{ kind: 'restore', row: tx('a') }] });
  });

  it('refuses when its account was deleted since: put back, it would be on no account', () => {
    const c = change([{ kind: 'delete', space: 'personal', id: 'a', before: tx('a') }], { tool: 'delete_transaction' });
    const plan = planUndo(c, [], { ...open, accounts: new Set(['visa']) });
    expect(!plan.ok && plan.reason).toMatch(/account was deleted since/);
  });

  it('refuses when its business is no longer one the person may change, rather than writing it into their own money', () => {
    const c = change([{ kind: 'delete', space: 'b1', id: 'a', before: tx('a') }], { tool: 'delete_transaction' });
    const plan = planUndo(c, [], { ...open, spaces: new Set(['personal']) });
    expect(!plan.ok && plan.reason).toMatch(/business you can’t change/);
  });

  it('refuses when a row with its ID is there already', () => {
    const c = change([{ kind: 'delete', space: 'personal', id: 'a', before: was }]);
    const plan = planUndo(c, [tx('a')]);
    expect(!plan.ok && plan.reason).toMatch(/back already/);
  });

  it('relinks the other side when it is still free', () => {
    const c = change([{ kind: 'delete', space: 'personal', id: 'a', before: was, relink }]);
    expect(planUndo(c, [tx('b', { transferId: null })])).toEqual({ ok: true, writes: [{ kind: 'restore', row: was, relink }] });
    expect(planUndo(c, [tx('b')])).toEqual({ ok: true, writes: [{ kind: 'restore', row: was, relink }] });
    expect(planUndo(c, [tx('b', { transferId: 'a' })])).toEqual({ ok: true, writes: [{ kind: 'restore', row: was, relink }] });
  });

  it('restores it freed, without the relink, when the other side is gone or linked to something else', () => {
    const c = change([{ kind: 'delete', space: 'personal', id: 'a', before: was, relink }]);
    const freed = { ...was, transferId: null };
    expect(planUndo(c, [])).toEqual({ ok: true, writes: [{ kind: 'restore', row: freed }] });
    expect(planUndo(c, [tx('b', { transferId: 'z' })])).toEqual({ ok: true, writes: [{ kind: 'restore', row: freed }] });
  });

  it('frees it as unlinking does: its category from before the link, and no word of whose the other side was', () => {
    const linked = tx('a', { categoryId: 'move', categoryBeforeTransfer: 'food', transferId: 'b', transferOwner: 'b1' });
    const c = change([{ kind: 'delete', space: 'personal', id: 'a', before: linked, relink }]);
    expect(planUndo(c, [])).toEqual({ ok: true, writes: [{ kind: 'restore', row: { ...linked, transferId: null, categoryId: 'food', transferOwner: null } }] });
  });

  it('with nothing freed by the delete, keeps its link to a side that still links back, or that it can\'t read', () => {
    const c = change([{ kind: 'delete', space: 'personal', id: 'a', before: was }]);
    expect(planUndo(c, [tx('b', { transferId: 'a' })])).toEqual({ ok: true, writes: [{ kind: 'restore', row: was }] });
    expect(planUndo(c, [])).toEqual({ ok: true, writes: [{ kind: 'restore', row: was }] });
    // One read linked elsewhere: freed.
    expect(planUndo(c, [tx('b', { transferId: 'z' })])).toEqual({ ok: true, writes: [{ kind: 'restore', row: { ...was, transferId: null } }] });
  });

  it('puts both sides of a transfer deleted in one call back, linked', () => {
    // a deleted first (freeing b, its relink), then b, freed.
    const b = tx('b', { transferId: null, categoryId: null });
    const c = change([
      { kind: 'delete', space: 'personal', id: 'a', before: was, relink },
      { kind: 'delete', space: 'personal', id: 'b', before: b },
    ]);
    expect(planUndo(c, [])).toEqual({
      ok: true,
      writes: [
        { kind: 'restore', row: b },
        { kind: 'restore', row: was, relink },
      ],
    });
  });
});

describe('planUndo: several rows', () => {
  const c = change(
    [
      { kind: 'update', space: 'personal', id: 'a', before: { categoryId: null }, after: { categoryId: 'food' } },
      { kind: 'update', space: 'personal', id: 'b', before: { categoryId: 'fun' }, after: { categoryId: 'food' } },
    ],
    { tool: 'categorize_transactions' }
  );

  it('takes every row back', () => {
    const plan = planUndo(c, [tx('a', { categoryId: 'food' }), tx('b', { categoryId: 'food' })]);
    expect(plan).toEqual({
      ok: true,
      writes: [
        { kind: 'update', id: 'b', patch: { categoryId: 'fun' } },
        { kind: 'update', id: 'a', patch: { categoryId: null } },
      ],
    });
  });

  it('is all or nothing: one row changed since refuses the whole change, saying why', () => {
    const plan = planUndo(c, [tx('a', { categoryId: 'food' }), tx('b', { categoryId: 'housing', description: 'Gym' })]);
    expect(plan).toEqual({ ok: false, reason: '“Gym” was changed since, so putting it back would undo that too.' });
  });

  it('refuses a change already undone', () => {
    expect(planUndo({ ...c, undoneAt: 5 }, [])).toEqual({ ok: false, reason: 'It was undone already.' });
  });

  it('accepts the current rows as a map', () => {
    const rows = new Map([
      ['a', tx('a', { categoryId: 'food' })],
      ['b', tx('b', { categoryId: 'food' })],
    ]);
    expect(planUndo(c, rows).ok).toBe(true);
    // The caller's map isn't changed.
    expect(rows.get('a')?.categoryId).toBe('food');
  });
});

describe('undoLanded', () => {
  const writes: UndoWrite[] = [
    { kind: 'update', id: 'a', patch: { categoryId: null, notes: '' } },
    { kind: 'delete', row: tx('n') },
    { kind: 'restore', row: tx('r', { transferId: 'b' }), relink: { id: 'b', patch: { transferId: 'r' } } },
  ];
  const landed = [tx('a'), tx('r', { transferId: 'b' }), tx('b', { transferId: 'r' })];

  it('reads back each row written, and each other side relinked', () => {
    expect(rowsWritten(writes)).toEqual(['a', 'n', 'r', 'b']);
  });

  it('says yes once the server has every write', () => {
    expect(undoLanded(writes, landed)).toBe(true);
  });

  it.each([
    ['a field put back', [tx('a', { categoryId: 'food' }), ...landed.slice(1)]],
    ['a row deleted', [...landed, tx('n')]],
    ['a row restored', landed.filter((t) => t.id !== 'r')],
    ['an other side relinked', [...landed.slice(0, 2), tx('b', { transferId: null })]],
  ])('says no when the server didn\'t keep %s', (_what, rows) => {
    expect(undoLanded(writes, rows)).toBe(false);
  });
});
