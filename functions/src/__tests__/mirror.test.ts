import { mirrorId, mirrorsOf, mirrorWrites, paidByAccountId, sameData, taggedBusinesses, type MirrorTarget } from '../mirror';

const row = (patch: Record<string, unknown> = {}) => ({
  id: 'tx1',
  accountId: 'visa',
  date: '2026-10-03',
  amountCents: -10000,
  description: 'STAPLES #12',
  categoryId: 'biz-office',
  notes: 'birthday card for mom too',
  source: 'csv',
  createdAt: 7,
  ...patch,
});

const active: MirrorTarget = { active: true, role: 'editor' };

describe('mirrorsOf', () => {
  it('mirrors a row tagged to a business whole, without the personal notes', () => {
    const mirrors = mirrorsOf(row({ businessId: 'acme', receiptId: 'r1' }), 'u1');
    expect([...mirrors.keys()]).toEqual(['acme']);
    expect(mirrors.get('acme')).toEqual({
      accountId: 'paid-by:acme:u1:CAD',
      date: '2026-10-03',
      description: 'STAPLES #12',
      amountCents: -10000,
      categoryId: 'biz-office',
      notes: '',
      source: 'mirror',
      mirrorOf: { uid: 'u1', transactionId: 'tx1' },
      currency: 'CAD',
      businessId: 'acme',
      receiptId: 'r1',
      createdAt: 7,
    });
  });

  it('mirrors nothing for a personal row', () => {
    expect(mirrorsOf(row(), 'u1').size).toBe(0);
    expect(mirrorsOf(row({ businessId: null }), 'u1').size).toBe(0);
  });

  it('mirrors each business’s parts of a split row to it, as parts, and none of the personal ones', () => {
    const split = row({
      businessId: 'acme',
      categoryId: null,
      receiptId: 'r1',
      splits: [
        { amountCents: -5000, categoryId: 'biz-office' },
        { amountCents: -1000, categoryId: 'biz-meals' },
        { amountCents: -3000, categoryId: 'biz-supplies', businessId: 'beta' },
        { amountCents: -1000, categoryId: 'groceries', businessId: null },
      ],
    });
    const mirrors = mirrorsOf(split, 'u1', 'USD');
    expect([...mirrors.keys()].sort()).toEqual(['acme', 'beta']);
    const acme = mirrors.get('acme')!;
    expect(acme.amountCents).toBe(-6000);
    expect(acme.categoryId).toBeNull();
    expect(acme.splits).toEqual([
      { amountCents: -5000, categoryId: 'biz-office' },
      { amountCents: -1000, categoryId: 'biz-meals' },
    ]);
    expect(acme.accountId).toBe('paid-by:acme:u1:USD');
    expect(acme.currency).toBe('USD');
    // The whole receipt goes to each business it's split with.
    expect(acme.receiptId).toBe('r1');
    const beta = mirrors.get('beta')!;
    expect(beta.amountCents).toBe(-3000);
    expect(beta.splits).toEqual([{ amountCents: -3000, categoryId: 'biz-supplies' }]);
  });

  it('mirrors the parts of a personal row that are a business’s', () => {
    const split = row({ categoryId: null, splits: [{ amountCents: -2500, categoryId: 'biz-office', businessId: 'acme' }, { amountCents: -7500, categoryId: 'groceries' }] });
    const mirrors = mirrorsOf(split, 'u1');
    expect([...mirrors.keys()]).toEqual(['acme']);
    expect(mirrors.get('acme')!.amountCents).toBe(-2500);
  });

  it('skips a linked transfer (a draw or a contribution), and its parts', () => {
    expect(mirrorsOf(row({ businessId: 'acme', transferId: 'acme-tx' }), 'u1').size).toBe(0);
    expect(mirrorsOf(row({ transferId: 'x', splits: [{ amountCents: -10000, categoryId: null, businessId: 'acme' }] }), 'u1').size).toBe(0);
  });

  it('copies what counts a deposit as an invoice payment, so a member counts it as the payer does', () => {
    const deposit = mirrorsOf(row({ amountCents: 11300, categoryId: 'biz-sales', businessId: 'acme', invoicePaymentIds: ['p1'], notInvoicePayment: false }), 'u1').get('acme')!;
    expect(deposit.invoicePaymentIds).toEqual(['p1']);
    expect(deposit).not.toHaveProperty('notInvoicePayment');
    expect(deposit).not.toHaveProperty('invoiceIds');
  });

  it('copies nothing it can’t check: a bad amount, date or part', () => {
    expect(mirrorsOf(row({ businessId: 'acme', amountCents: 1.5 }), 'u1').size).toBe(0);
    expect(mirrorsOf(row({ businessId: 'acme', date: 'yesterday' }), 'u1').size).toBe(0);
    const odd = mirrorsOf(row({ businessId: 'acme', categoryId: 'a/b', splits: [{ amountCents: 'x', categoryId: 'biz-office' }, { amountCents: -100, categoryId: 5 }] }), 'u1').get('acme')!;
    expect(odd.splits).toEqual([{ amountCents: -100, categoryId: null }]);
    expect(mirrorsOf(row({ businessId: 'acme', description: 'x'.repeat(900) }), 'u1').get('acme')!.description).toHaveLength(500);
  });
});

describe('taggedBusinesses', () => {
  it('lists the businesses a row or any part names', () => {
    expect([...taggedBusinesses(row({ businessId: 'acme', splits: [{ amountCents: -1, businessId: 'beta' }, { amountCents: -1, businessId: null }] }))].sort()).toEqual(['acme', 'beta']);
    expect(taggedBusinesses(row()).size).toBe(0);
    expect(taggedBusinesses(null).size).toBe(0);
  });
});

describe('mirrorWrites', () => {
  const personal = { name: 'Visa', currency: 'CAD', businessId: null };
  const input = (patch: Partial<Parameters<typeof mirrorWrites>[0]> = {}) => ({
    uid: 'u1',
    txId: 'tx1',
    row: row({ businessId: 'acme' }),
    account: personal,
    candidates: ['acme'],
    targets: new Map([['acme', active]]),
    ...patch,
  });

  it('writes the mirror to an active business where the payer can change the money', () => {
    const { set, remove } = mirrorWrites(input());
    expect([...set.keys()]).toEqual(['acme']);
    expect(remove).toEqual([]);
    expect(mirrorWrites(input({ targets: new Map([['acme', { active: true, role: 'owner' }]]) })).set.size).toBe(1);
  });

  it('deletes it once the row is untagged, deleted, or moved to another business', () => {
    expect(mirrorWrites(input({ row: row({ businessId: null }) }))).toEqual({ set: new Map(), remove: ['acme'] });
    expect(mirrorWrites(input({ row: null }))).toEqual({ set: new Map(), remove: ['acme'] });
    const moved = mirrorWrites(input({ row: row({ businessId: 'beta' }), candidates: ['acme', 'beta'], targets: new Map([['acme', active], ['beta', active]]) }));
    expect([...moved.set.keys()]).toEqual(['beta']);
    expect(moved.remove).toEqual(['acme']);
  });

  it('deletes it from a business that isn’t active or is gone', () => {
    expect(mirrorWrites(input({ targets: new Map([['acme', { active: false, role: 'owner' }]]) })).remove).toEqual(['acme']);
    expect(mirrorWrites(input({ targets: new Map() })).remove).toEqual(['acme']);
  });

  it('leaves a removed member’s or a viewer’s mirror as it was, frozen: no write, no delete', () => {
    const none = { set: new Map(), remove: [] };
    for (const role of ['viewer', null] as const) {
      const targets = new Map<string, MirrorTarget>([['acme', { active: true, role }]]);
      expect(mirrorWrites(input({ targets }))).toEqual(none);
      expect(mirrorWrites(input({ targets, row: null }))).toEqual(none);
      expect(mirrorWrites(input({ targets, row: row({ businessId: null }) }))).toEqual(none);
      expect(mirrorWrites(input({ targets, account: null }))).toEqual(none);
    }
  });

  it('mirrors only a personal account’s rows, in its currency', () => {
    // The migration's old copy of a business's account, and its rows, stay under the user until cleanup.
    expect(mirrorWrites(input({ account: { ...personal, businessId: 'acme' } })).remove).toEqual(['acme']);
    expect(mirrorWrites(input({ account: null })).remove).toEqual(['acme']);
    const usd = mirrorWrites(input({ account: { ...personal, currency: 'USD' } })).set.get('acme')!;
    expect(usd.accountId).toBe(paidByAccountId('acme', 'u1', 'USD'));
    expect(usd.currency).toBe('USD');
  });
});

describe('sameData', () => {
  it('compares maps by key in any order, and lists in order', () => {
    expect(sameData({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1 })).toBe(true);
    expect(sameData({ a: 1, b: { c: [1, 2] } }, { a: 1, b: { c: [2, 1] } })).toBe(false);
    expect(sameData({ a: 1 }, { a: 1, receiptId: 'r1' })).toBe(false);
    expect(sameData({ a: 1 }, { a: 1, receiptId: undefined })).toBe(true);
  });
});

it('names a mirror by its payer and row', () => {
  expect(mirrorId('u1', 'tx1')).toBe('m-u1-tx1');
});
