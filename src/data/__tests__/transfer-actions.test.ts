import { summarizeMonth } from '@/lib/budget';
import { businessOf, missingBusinessCategories } from '@/lib/business';
import { categorize, rulePatternFor } from '@/lib/categorize';
import { DEFAULT_TARGETS, defaultCategories } from '@/lib/defaults';
import { findCrossFormatRows } from '@/lib/imports';
import { findOneSidedTransfers, findTransferPairs, otherSide, SIDE_TAKEN } from '@/lib/transfers';
import { MAX_AUTO_TRANSFERS, MAX_NOT_TRANSFER_WITH, type Account, type AutoTransfer, type NewTransaction, type Transaction } from '@/lib/types';

import { createMemoryStore } from '../memory-store';
import {
  addOtherSide,
  addOtherSideEveryTime,
  applyAutoTransfers,
  autoTransfersAfterImport,
  deleteTransaction,
  freeDanglingTransferLinks,
  linkPair,
  linkPairs,
  markNotPair,
  markNotTransfer,
  markOneSided,
  notPairedWith,
  pruneAutoTransfers,
  removeAutoTransfer,
  saveAutoTransfer,
  undoLinkPairs,
  undoNotPair,
  undoNotTransfer,
  undoOneSided,
  unlink,
} from '../transfer-actions';

const account = (id: string, type: Account['type']): Account => ({ id, name: id, institution: '', type, currency: 'CAD', balanceCents: 0, balanceUpdatedAt: null, createdAt: 0 });
const accounts = [account('chq', 'chequing'), account('visa', 'credit'), account('sav', 'savings'), account('tfsa', 'tfsa')];
const accountsById = new Map(accounts.map((a) => [a.id, a]));
const categories = defaultCategories();
/** deleteTransaction's question about a row's receipt, answered yes. */
const yes = async () => true;
/** The undo deleteTransaction resolved to, failing the test when there's none. */
function undoOf(result: Awaited<ReturnType<typeof deleteTransaction>>) {
  if (typeof result !== 'function') throw new Error(`No undo: ${result}`);
  return result;
}
const tx =(id: string, accountId: string, amountCents: number, description = id): NewTransaction => ({
  id,
  accountId,
  date: '2026-10-01',
  amountCents,
  description,
  categoryId: null,
  notes: '',
  source: 'csv',
});

function latest(store: ReturnType<typeof createMemoryStore>): Promise<Transaction[]> {
  return new Promise((resolve) => {
    const unsubscribe = store.watchTransactions({ from: '2026-01-01', to: '2026-12-31' }, (value) => {
      unsubscribe();
      resolve(value);
    });
  });
}

async function setup(rows: NewTransaction[]) {
  const store = createMemoryStore(() => ({ accounts, categories, rules: [], transactions: [] }));
  await store.ensureSetup('Test');
  await store.addTransactions(rows);
  const byId = async () => new Map((await latest(store)).map((t) => [t.id, t]));
  return { store, byId };
}

describe('transfer actions', () => {
  it('takes back a link, a "not a pair", a "not a transfer" and a one-sided transfer', async () => {
    const { store, byId } = await setup([tx('pay', 'chq', -50000, 'VISA PAYMENT'), tx('rcv', 'visa', 50000, 'PAYMENT THANK YOU'), tx('one', 'chq', -2000, 'TRANSFER TO TFSA')]);
    const before = await byId();
    const [pair] = findTransferPairs([...before.values()]);
    await linkPair(store, pair, accountsById, categories, []);
    await undoLinkPairs(store, [pair]);
    let rows = await byId();
    expect([rows.get('pay'), rows.get('rcv')].map((t) => [t?.transferId, t?.categoryId])).toEqual([
      [null, null],
      [null, null],
    ]);
    expect(findTransferPairs([...rows.values()])).toHaveLength(1);

    await markNotPair(store, pair);
    expect(findTransferPairs([...(await byId()).values()])).toHaveLength(0);
    await undoNotPair(store, pair);
    expect(findTransferPairs([...(await byId()).values()])).toHaveLength(1);

    const one = before.get('one')!;
    await markNotTransfer(store, [one]);
    await undoNotTransfer(store, [one]);
    expect((await byId()).get('one')?.notTransfer).toBe(false);

    await markOneSided(store, one, accountsById, categories);
    await undoOneSided(store, one);
    rows = await byId();
    expect([rows.get('one')?.categoryId, rows.get('one')?.noOtherSide]).toEqual([one.categoryId, false]);
  });

  it('links every suggested pair in one write, and takes them all back in one', async () => {
    const { store, byId } = await setup([
      tx('pay1', 'chq', -50000, 'VISA PAYMENT'),
      tx('rcv1', 'visa', 50000, 'PAYMENT THANK YOU'),
      tx('pay2', 'chq', -20000, 'VISA PAYMENT B'),
      tx('rcv2', 'visa', 20000, 'PAYMENT RECEIVED B'),
    ]);
    const pairs = findTransferPairs([...(await byId()).values()]);
    expect(pairs).toHaveLength(2);
    const writes = jest.spyOn(store, 'updateTransactions');
    await linkPairs(store, pairs, accountsById, categories, []);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(findTransferPairs([...(await byId()).values()])).toHaveLength(0);
    await undoLinkPairs(store, pairs);
    expect(writes).toHaveBeenCalledTimes(2);
    const rows = await byId();
    expect(['pay1', 'rcv1', 'pay2', 'rcv2'].map((id) => rows.get(id)?.transferId)).toEqual([null, null, null, null]);
    expect(findTransferPairs([...rows.values()])).toHaveLength(2);
  });

  it('deletes a row at once, and its undo adds it back as it was', async () => {
    const { store, byId } = await setup([{ ...tx('coffee', 'chq', -450, 'TIM HORTONS'), categoryId: 'dining', importId: 'imp1', notes: 'with Sam' }]);
    const before = (await byId()).get('coffee')!;
    const undo = await deleteTransaction(store, before, categories, yes);
    expect((await byId()).has('coffee')).toBe(false);
    await undoOf(undo)();
    expect((await byId()).get('coffee')).toEqual(before);
  });

  it('asks first about a row with a receipt, which is deleted with it and has no undo', async () => {
    const { store, byId } = await setup([{ ...tx('coffee', 'chq', -450, 'TIM HORTONS'), receiptId: 'r1' }]);
    const ask = jest.fn(yes);
    expect(await deleteTransaction(store, (await byId()).get('coffee')!, categories, ask)).toBeNull();
    expect(ask).toHaveBeenCalledTimes(1);
    expect((await byId()).has('coffee')).toBe(false);
  });

  it('asks about a receipt read after the caller’s copy, and writes nothing when the answer is no', async () => {
    const { store, byId } = await setup([
      { ...tx('loblaws', 'chq', -5000, 'LOBLAWS'), categoryId: 'groceries' },
      { ...tx('refund', 'visa', 5000, 'AMAZON REFUND'), date: '2026-10-03' },
    ]);
    await linkPair(store, findTransferPairs([...(await byId()).values()])[0], accountsById, categories, []);
    const opened = (await byId()).get('refund')!;
    // Read in the open editor: the row has the receipt, the editor's copy doesn't.
    await store.updateTransaction('refund', { receiptId: 'r1' });
    const before = await byId();
    const writes = jest.spyOn(store, 'updateTransactions');
    const deletes = jest.spyOn(store, 'deleteTransaction');
    const ask = jest.fn(async () => false);
    expect(await deleteTransaction(store, opened, categories, ask)).toBe('cancelled');
    expect(ask).toHaveBeenCalledTimes(1);
    expect([writes, deletes].map((spy) => spy.mock.calls.length)).toEqual([0, 0]);
    expect(await byId()).toEqual(before);
  });

  it('asks from the caller’s copy when the row can’t be read offline', async () => {
    const { store, byId } = await setup([{ ...tx('coffee', 'chq', -450, 'TIM HORTONS'), receiptId: 'r1' }]);
    const unreachable = () => Promise.reject(new Error('Can’t reach the server'));
    const offline = { ...store, getTransactionsById: unreachable };
    const ask = jest.fn(async () => false);
    expect(await deleteTransaction(offline, (await byId()).get('coffee')!, categories, ask)).toBe('cancelled');
    expect(ask).toHaveBeenCalledTimes(1);
    expect((await byId()).has('coffee')).toBe(true);
  });

  it('deletes an unlinked row offline, and its undo puts it back offline too', async () => {
    const { store, byId } = await setup([{ ...tx('coffee', 'chq', -450, 'TIM HORTONS'), categoryId: 'dining', importId: 'imp1', notes: 'with Sam' }]);
    const before = (await byId()).get('coffee')!;
    // As the Firestore store is offline: what reads the server fails, background writes still apply.
    const unreachable = () => Promise.reject(new Error('Can’t reach the server'));
    const offline = { ...store, getTransactionsById: unreachable, getTransactionsOn: unreachable, addTransactions: unreachable };
    const undo = await deleteTransaction(offline, before, categories, yes);
    expect((await byId()).has('coffee')).toBe(false);
    await undoOf(undo)();
    expect((await byId()).get('coffee')).toEqual(before);
  });

  it('puts back the row as it was when deleted, not as the caller last saw it', async () => {
    const { store, byId } = await setup([{ ...tx('coffee', 'chq', -450, 'TIM HORTONS'), categoryId: 'dining' }]);
    const opened = (await byId()).get('coffee')!;
    // Written while the editor held `opened` (an edit on another device).
    await store.updateTransaction('coffee', { notes: 'from the phone' });
    const undo = await deleteTransaction(store, opened, categories, yes);
    await undoOf(undo)();
    expect((await byId()).get('coffee')?.notes).toBe('from the phone');
    // A receipt the readReceipt function linked meanwhile goes with the row, so there's no undo.
    await store.updateTransaction('coffee', { receiptId: 'r1' });
    expect(await deleteTransaction(store, opened, categories, yes)).toBeNull();
  });

  it('deletes a linked side, freeing the other, and its undo links them again', async () => {
    const { store, byId } = await setup([
      { ...tx('loblaws', 'chq', -5000, 'LOBLAWS'), categoryId: 'groceries' },
      { ...tx('refund', 'visa', 5000, 'AMAZON REFUND'), date: '2026-10-03' },
    ]);
    await linkPair(store, findTransferPairs([...(await byId()).values()])[0], accountsById, categories, []);
    let rows = await byId();
    const bulk = jest.spyOn(store, 'updateTransactions');
    const deletes = jest.spyOn(store, 'deleteTransaction');
    const undo = await deleteTransaction(store, rows.get('refund')!, categories, yes);
    // In one write: a server that turns down freeing the other side keeps the row too.
    expect(bulk).not.toHaveBeenCalled();
    expect(deletes.mock.calls).toEqual([['refund', { id: 'loblaws', patch: { transferId: null, categoryId: 'groceries' } }]]);
    rows = await byId();
    expect(rows.has('refund')).toBe(false);
    expect([rows.get('loblaws')?.transferId, rows.get('loblaws')?.categoryId]).toEqual([null, 'groceries']);
    await undoOf(undo)();
    rows = await byId();
    expect([rows.get('loblaws'), rows.get('refund')].map((t) => [t?.transferId, t?.categoryId])).toEqual([
      ['refund', 'cc-payment'],
      ['loblaws', 'cc-payment'],
    ]);
  });

  it('links a card payment, filing both sides as one, and unlinks it putting the categories back', async () => {
    const { store, byId } = await setup([tx('pay', 'chq', -50000, 'VISA PAYMENT'), tx('rcv', 'visa', 50000, 'PAYMENT THANK YOU')]);
    const [pair] = findTransferPairs([...(await byId()).values()]);
    await linkPair(store, pair, accountsById, categories, []);
    let rows = await byId();
    expect([rows.get('pay'), rows.get('rcv')].map((t) => [t?.transferId, t?.categoryId])).toEqual([
      ['rcv', 'cc-payment'],
      ['pay', 'cc-payment'],
    ]);
    await unlink(store, rows.get('pay')!, categories);
    rows = await byId();
    expect([rows.get('pay'), rows.get('rcv')].map((t) => [t?.transferId, t?.categoryId])).toEqual([
      [null, null],
      [null, null],
    ]);
  });

  it('puts a wrongly linked purchase back in the budget when unlinked and dismissed', async () => {
    const { store, byId } = await setup([
      { ...tx('loblaws', 'chq', -5000, 'LOBLAWS'), categoryId: 'groceries' },
      { ...tx('refund', 'visa', 5000, 'AMAZON REFUND'), date: '2026-10-03' },
    ]);
    await linkPair(store, findTransferPairs([...(await byId()).values()])[0], accountsById, categories, []);
    let rows = await byId();
    expect(rows.get('loblaws')?.categoryId).toBe('cc-payment');
    // From the other side, as deleting or unlinking the refund would.
    await unlink(store, rows.get('refund')!, categories);
    const [again] = findTransferPairs([...(await byId()).values()]);
    await markNotPair(store, again);
    rows = await byId();
    expect([rows.get('loblaws'), rows.get('refund')].map((t) => [t?.transferId, t?.categoryId])).toEqual([
      [null, 'groceries'],
      [null, null],
    ]);
    expect(findTransferPairs([...rows.values()])).toEqual([]);
  });

  it('keeps a category chosen after linking', async () => {
    const { store, byId } = await setup([{ ...tx('a', 'chq', -5000), categoryId: 'groceries' }, { ...tx('b', 'sav', 5000), categoryId: 'dining' }]);
    await linkPair(store, findTransferPairs([...(await byId()).values()])[0], accountsById, categories, []);
    await store.updateTransaction('b', { categoryId: 'gifts' });
    await unlink(store, (await byId()).get('a')!, categories);
    const rows = await byId();
    expect([rows.get('a'), rows.get('b')].map((t) => [t?.transferId, t?.categoryId])).toEqual([
      [null, 'groceries'],
      [null, 'gifts'],
    ]);
  });

  it('unlinks a link made before the category was saved, keeping the categories', async () => {
    const { store, byId } = await setup([
      { ...tx('a', 'chq', -5000), categoryId: 'transfer', transferId: 'b' },
      { ...tx('b', 'sav', 5000), categoryId: 'transfer', transferId: 'a' },
    ]);
    await unlink(store, (await byId()).get('a')!, categories);
    const rows = await byId();
    expect([rows.get('a'), rows.get('b')].map((t) => [t?.transferId, t?.categoryId])).toEqual([
      [null, 'transfer'],
      [null, 'transfer'],
    ]);
  });

  it('adds the other side to an account with no statement, and unlinking frees both, keeping it', async () => {
    const { store, byId } = await setup([{ ...tx('neo', 'chq', -25000, 'Transfer to Savings'), categoryId: 'shopping' }]);
    await addOtherSide(store, (await byId()).get('neo')!, accountsById.get('sav')!, accountsById, categories, []);
    let rows = await byId();
    const side = [...rows.values()].find((t) => t.source === 'transfer')!;
    expect(side).toMatchObject({ accountId: 'sav', amountCents: 25000, transferId: 'neo', categoryId: 'transfer' });
    expect(rows.get('neo')).toMatchObject({ transferId: side.id, categoryId: 'transfer' });
    // From the created side too: it stays, out of the budget, and the original gets its category back.
    await unlink(store, side, categories);
    rows = await byId();
    expect(rows.get(side.id)).toMatchObject({ accountId: 'sav', amountCents: 25000, transferId: null, categoryId: 'transfer' });
    expect(rows.get('neo')).toMatchObject({ transferId: null, categoryId: 'shopping' });
  });

  it('links back a side added before and since unlinked, rather than adding it again', async () => {
    const { store, byId } = await setup([{ ...tx('neo', 'chq', -25000, 'Transfer to Savings'), categoryId: 'shopping' }]);
    await addOtherSide(store, (await byId()).get('neo')!, accountsById.get('sav')!, accountsById, categories, []);
    const side = [...(await byId()).values()].find((t) => t.source === 'transfer')!;
    await unlink(store, side, categories);
    await store.updateTransaction(side.id, { notes: 'kept' });
    await addOtherSide(store, (await byId()).get('neo')!, accountsById.get('sav')!, accountsById, categories, []);
    const rows = await byId();
    expect(rows.size).toBe(2);
    expect(rows.get(side.id)).toMatchObject({ transferId: 'neo', notes: 'kept' });
    expect(rows.get('neo')).toMatchObject({ transferId: side.id, categoryId: 'transfer' });
  });

  it('won’t take an added side linked to another transaction since', async () => {
    const { store, byId } = await setup([tx('neo', 'chq', -25000, 'Transfer to Savings'), tx('other', 'chq', -25000)]);
    await addOtherSide(store, (await byId()).get('neo')!, accountsById.get('sav')!, accountsById, categories, []);
    const side = [...(await byId()).values()].find((t) => t.source === 'transfer')!;
    await unlink(store, side, categories);
    await linkPair(store, { out: (await byId()).get('other')!, in: (await byId()).get(side.id)!, days: 0 }, accountsById, categories, []);
    await expect(addOtherSide(store, (await byId()).get('neo')!, accountsById.get('sav')!, accountsById, categories, [])).rejects.toThrow(SIDE_TAKEN);
    const rows = await byId();
    expect([rows.get('neo')?.transferId, rows.get(side.id)?.transferId, rows.get('other')?.transferId]).toEqual([null, 'other', side.id]);
  });

  describe('an added side a later statement skipped as its twin', () => {
    async function imported() {
      const { store, byId } = await setup([{ ...tx('chq-row', 'chq', -50000, 'Transfer to Savings'), date: '2026-10-03' }]);
      await addOtherSide(store, (await byId()).get('chq-row')!, accountsById.get('sav')!, accountsById, categories, []);
      const statement = [{ ...tx('sav-row', 'sav', 50000, 'Transfer from Chequing'), date: '2026-10-03', source: 'pdf' as const }];
      const { twins } = findCrossFormatRows(statement, [...(await byId()).values()]);
      expect(twins).toEqual(new Set(['sav-row']));
      await store.addTransactions(statement.filter((t) => !twins.has(t.id)));
      const savBalance = async () => [...(await byId()).values()].filter((t) => t.accountId === 'sav').reduce((sum, t) => sum + t.amountCents, 0);
      expect(await savBalance()).toBe(50000);
      return { store, byId, savBalance };
    }

    it('survives unlinking the original', async () => {
      const { store, byId, savBalance } = await imported();
      await unlink(store, (await byId()).get('chq-row')!, categories);
      expect(await savBalance()).toBe(50000);
    });

    it('survives deleting the original, as the editor does', async () => {
      const { store, byId, savBalance } = await imported();
      await deleteTransaction(store, (await byId()).get('chq-row')!, categories, yes);
      const rows = await byId();
      expect(rows.has('chq-row')).toBe(false);
      expect([...rows.values()]).toEqual([expect.objectContaining({ accountId: 'sav', source: 'transfer', transferId: null })]);
      expect(await savBalance()).toBe(50000);
    });
  });

  it('writes both sides of a link, an unlink and a dismissed pair in one write', async () => {
    const { store, byId } = await setup([tx('pay', 'chq', -50000, 'VISA PAYMENT'), tx('rcv', 'visa', 50000, 'PAYMENT THANK YOU'), tx('x', 'chq', -700), tx('y', 'sav', 700)]);
    const single = jest.spyOn(store, 'updateTransaction');
    const bulk = jest.spyOn(store, 'updateTransactions');
    const [pay, other] = findTransferPairs([...(await byId()).values()]);
    await linkPair(store, pay, accountsById, categories, []);
    await unlink(store, (await byId()).get('pay')!, categories);
    await markNotPair(store, other);
    await markNotTransfer(store, [(await byId()).get('pay')!, (await byId()).get('rcv')!]);
    expect(single).not.toHaveBeenCalled();
    expect(bulk.mock.calls.map(([writes]) => writes.map((w) => w.id))).toEqual([
      ['pay', 'rcv'],
      ['pay', 'rcv'],
      ['x', 'y'],
      ['pay', 'rcv'],
    ]);
  });

  it('unlinks a side whose other side was deleted, and leaves one linked elsewhere since', async () => {
    const { store, byId } = await setup([
      { ...tx('a', 'chq', -5000), categoryId: 'transfer', categoryBeforeTransfer: 'groceries', transferId: 'gone' },
      { ...tx('b', 'chq', -6000), transferId: 'c' },
      { ...tx('c', 'sav', 6000), transferId: 'd', categoryId: 'transfer', categoryBeforeTransfer: 'dining' },
    ]);
    await unlink(store, (await byId()).get('a')!, categories);
    await unlink(store, (await byId()).get('b')!, categories);
    const rows = await byId();
    expect(['a', 'b', 'c'].map((id) => [rows.get(id)?.transferId, rows.get(id)?.categoryId])).toEqual([
      [null, 'groceries'],
      [null, null],
      ['d', 'transfer'],
    ]);
  });

  describe('a statement imported with its signs flipped, linked, then undone', () => {
    it('frees the card’s side, which pairs with the statement imported again', async () => {
      const { store, byId } = await setup([{ ...tx('rcv', 'visa', 50000, 'PAYMENT THANK YOU'), categoryId: 'dining' }]);
      const flipped = await store.addTransactions([tx('pay-wrong', 'chq', -50000, 'VISA PAYMENT')], { accountId: 'chq', format: 'csv', fileName: 'chq.csv' });
      await linkPair(store, findTransferPairs([...(await byId()).values()])[0], accountsById, categories, []);
      expect((await byId()).get('rcv')).toMatchObject({ transferId: 'pay-wrong', categoryId: 'cc-payment' });
      await store.undoImport(flipped.importId!);
      expect((await byId()).get('rcv')).toMatchObject({ transferId: null, categoryId: 'dining' });
      await store.addTransactions([tx('pay', 'chq', -50000, 'VISA PAYMENT')], { accountId: 'chq', format: 'csv', fileName: 'chq.csv' });
      expect(findTransferPairs([...(await byId()).values()]).map((p) => [p.out.id, p.in.id])).toEqual([['pay', 'rcv']]);
    });
  });

  it('frees links to rows deleted before deletes freed them, once, and no others', async () => {
    const { store, byId } = await setup([
      { ...tx('orphan', 'visa', 5000), categoryId: 'cc-payment', categoryBeforeTransfer: null, transferId: 'deleted-long-ago' },
      { ...tx('a', 'chq', -6000), transferId: 'b', categoryId: 'transfer', categoryBeforeTransfer: 'dining' },
      { ...tx('b', 'sav', 6000), transferId: 'a', categoryId: 'transfer', categoryBeforeTransfer: null },
      // Its other side is there but no longer links back: not this pass's to change.
      { ...tx('one-way', 'chq', -700), transferId: 'c' },
      tx('c', 'sav', 700),
    ]);
    expect(await freeDanglingTransferLinks(store, categories)).toBe(1);
    const rows = await byId();
    expect(['orphan', 'a', 'b', 'one-way'].map((id) => [rows.get(id)?.transferId, rows.get(id)?.categoryId])).toEqual([
      [null, null],
      ['b', 'transfer'],
      ['a', 'transfer'],
      ['c', null],
    ]);
    expect(await freeDanglingTransferLinks(store, categories)).toBe(0);
  });

  it('remembers a transaction isn’t a transfer', async () => {
    const { store, byId } = await setup([tx('a', 'chq', -500), tx('b', 'sav', 500)]);
    await markNotTransfer(store, [(await byId()).get('b')!]);
    expect(findTransferPairs([...(await byId()).values()])).toEqual([]);
  });

  it('dismisses a wrong pair without blocking the real one', async () => {
    const { store, byId } = await setup([
      tx('pay', 'chq', -100000, 'CIBC VISA PAYMENT'),
      { ...tx('rent', 'chq', -100000, 'E-TRANSFER SENT JOHN LANDLORD'), date: '2026-10-02' },
      { ...tx('rcv', 'visa', 100000, 'PAYMENT THANK YOU'), date: '2026-10-02' },
    ]);
    const [wrong] = findTransferPairs([...(await byId()).values()]);
    expect([wrong.out.id, wrong.in.id]).toEqual(['rent', 'rcv']);
    await markNotPair(store, wrong);
    expect(findTransferPairs([...(await byId()).values()]).map((p) => [p.out.id, p.in.id])).toEqual([['pay', 'rcv']]);
  });

  it('marks a one-sided transfer, keeping money saved as saved, and stops listing it', async () => {
    const { store, byId } = await setup([{ ...tx('save', 'chq', -25000, 'Transfer to Savings'), categoryId: 'emergency-fund' }, tx('back', 'chq', 25000, 'Transfer from Savings')]);
    let rows = await byId();
    await markOneSided(store, rows.get('save')!, accountsById, categories);
    await markOneSided(store, rows.get('back')!, accountsById, categories);
    rows = await byId();
    expect([rows.get('save')?.categoryId, rows.get('back')?.categoryId]).toEqual(['emergency-fund', 'transfer']);
    expect(findOneSidedTransfers([...rows.values()], [], categories, [])).toEqual([]);
  });

  describe('a TFSA round trip nets to nothing saved', () => {
    const saved = (rows: Map<string, Transaction>) => summarizeMonth([...rows.values()], categories, { monthlyIncomeCents: null, targets: DEFAULT_TARGETS }, '2026-10').groups.savings.spentCents;
    const chequingSide = (id: string, amountCents: number, description: string, date: string): NewTransaction => ({
      ...tx(id, 'chq', amountCents, description),
      date,
      categoryId: categorize(description, amountCents, [], new Set(categories.map((c) => c.id))).categoryId,
    });

    it('with the TFSA account tracked and both pairs linked', async () => {
      const { store, byId } = await setup([
        chequingSide('to', -50000, 'TRANSFER TO TFSA', '2026-10-05'),
        { ...tx('dep', 'tfsa', 50000, 'CONTRIBUTION'), date: '2026-10-05', categoryId: 'tfsa' },
        { ...tx('wd', 'tfsa', -50000, 'WITHDRAWAL'), date: '2026-10-20', categoryId: 'tfsa' },
        chequingSide('from', 50000, 'TRANSFER FROM TFSA', '2026-10-20'),
      ]);
      for (const pair of findTransferPairs([...(await byId()).values()])) await linkPair(store, pair, accountsById, categories, []);
      const rows = await byId();
      expect(['to', 'dep', 'wd', 'from'].map((id) => [rows.get(id)?.transferId != null, rows.get(id)?.categoryId])).toEqual([
        [true, 'tfsa'],
        [true, 'transfer'],
        [true, 'transfer'],
        [true, 'tfsa'],
      ]);
      expect(saved(rows)).toBe(0);
    });

    it('with no TFSA statement, the sides marked or added', async () => {
      const { store, byId } = await setup([chequingSide('to', -50000, 'TRANSFER TO TFSA', '2026-10-05'), chequingSide('from', 50000, 'TRANSFER FROM TFSA', '2026-10-20')]);
      let rows = await byId();
      expect(saved(rows)).toBe(0);
      await markOneSided(store, rows.get('to')!, accountsById, categories);
      await addOtherSide(store, rows.get('from')!, accountsById.get('tfsa')!, accountsById, categories, []);
      rows = await byId();
      expect([rows.get('to')?.categoryId, rows.get('from')?.categoryId]).toEqual(['tfsa', 'tfsa']);
      expect([...rows.values()].find((t) => t.source === 'transfer')?.categoryId).toBe('transfer');
      expect(saved(rows)).toBe(0);
    });

    it('adding a chequing side to a TFSA deposit counts it as saved', async () => {
      const { store, byId } = await setup([{ ...tx('dep', 'tfsa', 50000, 'CONTRIBUTION'), categoryId: 'tfsa' }]);
      await addOtherSide(store, (await byId()).get('dep')!, accountsById.get('chq')!, accountsById, categories, []);
      const rows = await byId();
      expect([...rows.values()].map((t) => [t.accountId, t.categoryId])).toEqual(expect.arrayContaining([
        ['tfsa', 'transfer'],
        ['chq', 'tfsa'],
      ]));
      expect(saved(rows)).toBe(50000);
    });
  });
});

describe('money between the user and their business', () => {
  const businesses = [{ id: 'acme' }];
  const biz: Account = { ...account('biz', 'chequing'), businessId: 'acme' };
  const bizAccounts = new Map([...accountsById, ['biz', biz]]);
  const withBusiness = [...categories, ...missingBusinessCategories(categories)];
  const valid = new Set(withBusiness.map((c) => c.id));
  const own = ['Pavlo Mekhov'];
  // The household budget's rows, as useBudgetTransactions picks them: personal money only.
  const household = (rows: Map<string, Transaction>) =>
    summarizeMonth(
      [...rows.values()].filter((t) => businessOf(t, bizAccounts, businesses) === null),
      withBusiness,
      { monthlyIncomeCents: null, targets: DEFAULT_TARGETS },
      '2026-10'
    );

  async function setupBiz(rows: NewTransaction[]) {
    const store = createMemoryStore(() => ({ accounts: [...accounts, biz], categories: withBusiness, rules: [], transactions: [] }));
    await store.ensureSetup('Pavlo Mekhov');
    await store.addTransactions(rows);
    const byId = async () => new Map((await latest(store)).map((t) => [t.id, t]));
    return { store, byId };
  }

  it('files pay drawn from the business as household income, not a transfer', async () => {
    const description = 'INTERAC E-TRANSFER FROM PAVLO A MEKHOV';
    // The own-name e-Transfer is filed as a transfer on import, before the business side is in.
    const pay = { ...tx('pay', 'chq', 300000, description), categoryId: categorize(description, 300000, [], valid, own).categoryId };
    expect(pay.categoryId).toBe('transfer');
    const { store, byId } = await setupBiz([pay, { ...tx('draw', 'biz', -300000, 'E-TRANSFER SENT PAVLO MEKHOV'), categoryId: 'biz-other' }]);
    expect(household(await byId()).incomeCents).toBe(0);
    // Still suggested as a pair though it's in a transfer category.
    const [pair] = findTransferPairs([...(await byId()).values()]);
    expect([pair.out.id, pair.in.id]).toEqual(['draw', 'pay']);
    await linkPair(store, pair, bizAccounts, withBusiness, businesses);
    let rows = await byId();
    expect([rows.get('draw')?.categoryId, rows.get('pay')?.categoryId]).toEqual(['transfer', 'owner-draw']);
    expect(household(rows).incomeCents).toBe(300000);
    // Unlinking puts back what each side had.
    await unlink(store, rows.get('pay')!, withBusiness);
    rows = await byId();
    expect([rows.get('draw')?.categoryId, rows.get('pay')?.categoryId]).toEqual(['biz-other', 'transfer']);
  });

  it('keeps the business’s side on the Business tab when the personal account it was linked to is deleted', async () => {
    const { store, byId } = await setupBiz([{ ...tx('pay', 'chq', 300000, 'E-TRANSFER FROM PAVLO MEKHOV'), categoryId: 'transfer' }, { ...tx('draw', 'biz', -300000, 'E-TRANSFER SENT PAVLO MEKHOV'), categoryId: 'biz-other' }]);
    await linkPair(store, findTransferPairs([...(await byId()).values()])[0], bizAccounts, withBusiness, businesses);
    expect((await byId()).get('draw')).toMatchObject({ transferId: 'pay', categoryId: 'transfer' });
    await store.deleteAccount('chq');
    expect([...(await byId()).values()]).toEqual([expect.objectContaining({ id: 'draw', transferId: null, categoryId: 'biz-other' })]);
  });

  it('files money put into the business as neither spending nor saving', async () => {
    const { store, byId } = await setupBiz([{ ...tx('lend', 'chq', -100000, 'E-TRANSFER SENT ACME'), categoryId: 'emergency-fund' }, tx('loan', 'biz', 100000, 'E-TRANSFER RECEIVED')]);
    await linkPair(store, findTransferPairs([...(await byId()).values()])[0], bizAccounts, withBusiness, businesses);
    const rows = await byId();
    expect([rows.get('lend')?.categoryId, rows.get('loan')?.categoryId]).toEqual(['owner-contribution', 'transfer']);
    const s = household(rows);
    expect([s.groups.savings.spentCents, s.uncategorizedOutCents, s.netCents]).toEqual([0, 0, 0]);
  });

  it('files an added other side in the business account the same way', async () => {
    const { store, byId } = await setupBiz([{ ...tx('pay', 'chq', 250000, 'E-TRANSFER FROM PAVLO MEKHOV'), categoryId: 'transfer' }]);
    await addOtherSide(store, (await byId()).get('pay')!, biz, bizAccounts, withBusiness, businesses);
    const rows = await byId();
    expect([...rows.values()].map((t) => [t.accountId, t.categoryId])).toEqual(expect.arrayContaining([
      ['chq', 'owner-draw'],
      ['biz', 'transfer'],
    ]));
    expect(household(rows).incomeCents).toBe(250000);
  });
});

describe('notPairedWith', () => {
  it('adds the other side once, keeping at most MAX_NOT_TRANSFER_WITH (firestore.rules refuses more), the oldest dropped', () => {
    expect(notPairedWith({}, 'a')).toEqual(['a']);
    expect(notPairedWith({ notTransferWith: ['a', 'b'] }, 'a')).toEqual(['b', 'a']);
    const full = Array.from({ length: MAX_NOT_TRANSFER_WITH }, (_, i) => `t${i}`);
    const next = notPairedWith({ notTransferWith: full }, 'new');
    expect(next).toHaveLength(MAX_NOT_TRANSFER_WITH);
    expect(next[0]).toBe('t1');
    expect(next.at(-1)).toBe('new');
  });
});

describe('auto-transfers ("Do this every time")', () => {
  const setting: AutoTransfer = { pattern: 'TFSA CONTRIBUTION', toAccountId: 'tfsa', direction: 'out', createdAt: 1 };
  const deposit = (id: string, date: string): NewTransaction => ({ ...tx(id, 'chq', -50000, 'Internet Banking TFSA CONTRIBUTION 000123'), date });

  async function setupAuto(rows: NewTransaction[], chqSettings?: AutoTransfer[]) {
    const seeded = accounts.map((a) => (a.id === 'chq' && chqSettings ? { ...a, autoTransfers: chqSettings } : a));
    const store = createMemoryStore(() => ({ accounts: seeded, categories, rules: [], transactions: [] }));
    await store.ensureSetup('Test');
    await store.addTransactions(rows);
    const byId = async () => new Map((await latest(store)).map((t) => [t.id, t]));
    const live = () =>
      new Promise<Map<string, Account>>((resolve) => {
        const unsubscribe = store.watchAccounts((value) => {
          unsubscribe();
          resolve(new Map(value.map((a) => [a.id, a])));
        });
      });
    const ctx = async () => ({ accountsById: await live(), categories, businesses: [], roleOf: () => null });
    const inTfsa = async () => [...(await byId()).values()].filter((t) => t.accountId === 'tfsa');
    return { store, byId, live, ctx, inTfsa };
  }

  it('turning one on keeps it on the account and links the transfers like it already there, to the target’s own row where it has one', async () => {
    const { store, byId, live, ctx, inTfsa } = await setupAuto([
      deposit('aug', '2026-08-15'),
      deposit('sep', '2026-09-15'),
      deposit('oct', '2026-10-15'),
      // The TFSA's own statement row for September, imported before.
      { ...tx('tfsa-sep', 'tfsa', 50000, 'CONTRIBUTION'), date: '2026-09-16' },
      { ...tx('back', 'chq', 50000, 'TFSA CONTRIBUTION REVERSAL'), date: '2026-10-20' },
      tx('coffee', 'chq', -450, 'TIM HORTONS'),
    ]);
    const chq = (await live()).get('chq')!;
    expect(await saveAutoTransfer(store, chq, setting, await ctx())).toEqual({ linked: 3, failed: 0, error: null });
    expect((await live()).get('chq')?.autoTransfers).toEqual([setting]);
    const rows = await byId();
    expect(rows.get('sep')?.transferId).toBe('tfsa-sep');
    for (const id of ['aug', 'oct']) expect(rows.get(rows.get(id)!.transferId!)).toMatchObject({ accountId: 'tfsa', amountCents: 50000, source: 'transfer', transferId: id });
    // Money coming back isn't the setting's way; a coffee isn't its text.
    expect([rows.get('back')?.transferId, rows.get('coffee')?.transferId]).toEqual([undefined, undefined]);
    expect(await inTfsa()).toHaveLength(3);

    // Again, as a retry or another tab would: nothing more.
    expect(await applyAutoTransfers(store, [...(await byId()).values()], await ctx())).toEqual({ linked: 0, failed: 0, error: null });
    expect(await inTfsa()).toHaveLength(3);
  });

  it('after an import, adds the other side for the rows it added only, once however often it runs', async () => {
    const { store, byId, ctx, inTfsa } = await setupAuto([deposit('sep', '2026-09-15')], [setting]);
    const file = [deposit('sep', '2026-09-15'), deposit('oct', '2026-10-15'), tx('coffee', 'chq', -450, 'TIM HORTONS')];
    const { importId } = await store.addTransactions(file, { accountId: 'chq', format: 'csv', fileName: 'oct.csv' });
    const context = await ctx();
    // Two at once, as two tabs would: the added side's ID comes from its row's, so there's one.
    await Promise.all([1, 2].map(() => autoTransfersAfterImport(store, 'chq', importId, file, context)));
    const rows = await byId();
    expect(rows.get(rows.get('oct')!.transferId!)).toMatchObject({ accountId: 'tfsa', transferId: 'oct' });
    // Already there before this import (and maybe unlinked by the user since): left alone.
    expect(rows.get('sep')?.transferId).toBeUndefined();
    expect(await inTfsa()).toHaveLength(1);
    expect(await autoTransfersAfterImport(store, 'chq', importId, file, context)).toEqual({ linked: 0, failed: 0, error: null });
    // An import that added nothing has nothing to do.
    expect(await autoTransfersAfterImport(store, 'chq', null, file, context)).toEqual({ linked: 0, failed: 0, error: null });
  });

  it('undoing the import deletes the sides it added, not one a statement was found to have since, nor one added by hand', async () => {
    const { store, byId, ctx, inTfsa } = await setupAuto([deposit('aug', '2026-08-15')], [setting]);
    // August's side added with the button: no import's.
    await addOtherSide(store, (await byId()).get('aug')!, accountsById.get('tfsa')!, accountsById, categories, []);
    const file = [deposit('sep', '2026-09-15'), deposit('oct', '2026-10-15')];
    const { importId } = await store.addTransactions(file, { accountId: 'chq', format: 'csv', fileName: 'fall.csv' });
    expect(await autoTransfersAfterImport(store, 'chq', importId, file, await ctx())).toEqual({ linked: 2, failed: 0, error: null });
    let rows = await byId();
    const [sepSide, octSide] = [rows.get('sep')!.transferId!, rows.get('oct')!.transferId!];
    expect(rows.get(sepSide)).toMatchObject({ accountId: 'tfsa', importId });
    // The TFSA's October statement, imported since, skipped its row for October's side.
    await store.updateTransaction(octSide, { statementRowId: 'tfsa-oct' });
    expect(await inTfsa()).toHaveLength(3);

    await store.undoImport(importId!);
    rows = await byId();
    expect([rows.has('sep'), rows.has('oct'), rows.has(sepSide)]).toEqual([false, false, false]);
    expect(rows.get(octSide)).toMatchObject({ transferId: null, statementRowId: 'tfsa-oct' });
    expect(rows.get(rows.get('aug')!.transferId!)).toMatchObject({ accountId: 'tfsa', transferId: 'aug' });
    expect(await inTfsa()).toHaveLength(2);
  });

  it('takes back a side a statement stood in for once both imports are undone, in either order', async () => {
    for (const order of ['source first', 'statement first'] as const) {
      const { store, byId, ctx, inTfsa } = await setupAuto([], [setting]);
      const file = [deposit('oct', '2026-10-15')];
      const source = (await store.addTransactions(file, { accountId: 'chq', format: 'csv', fileName: 'chq.csv' })).importId!;
      expect(await autoTransfersAfterImport(store, 'chq', source, file, await ctx())).toMatchObject({ linked: 1 });
      // The TFSA's October statement, as the import screen brings it in: its $500 is the side, so it's skipped.
      const statement = [{ ...tx('tfsa-oct', 'tfsa', 50000, 'CONTRIBUTION'), date: '2026-10-16', source: 'pdf' as const }, { ...tx('tfsa-int', 'tfsa', 12, 'INTEREST'), source: 'pdf' as const }];
      const { twins, statementRows } = findCrossFormatRows(statement, [...(await byId()).values()]);
      const target = (
        await store.addTransactions(
          statement.filter((t) => !twins.has(t.id)),
          { accountId: 'tfsa', format: 'pdf', fileName: 'tfsa.pdf', statementRows: Object.fromEntries(statementRows) }
        )
      ).importId!;
      await Promise.all([...statementRows].map(([id, rowId]) => store.updateTransaction(id, { statementRowId: rowId })));
      expect(await inTfsa()).toHaveLength(2);

      await store.undoImport(order === 'source first' ? source : target);
      // Either way the TFSA still has its October $500: its statement's, or the chequing row's other side.
      expect((await inTfsa()).map((t) => t.amountCents).sort((a, b) => a - b)).toEqual(order === 'source first' ? [12, 50000] : [50000]);
      await store.undoImport(order === 'source first' ? target : source);
      expect([order, await inTfsa()]).toEqual([order, []]);
    }
  });

  it('counts a row it couldn’t link, and links the rest', async () => {
    const { store, byId, ctx } = await setupAuto([deposit('sep', '2026-09-15'), deposit('oct', '2026-10-15')], [setting]);
    // The side September's row would get (its ID comes from the row's) is there, linked to another row.
    const side = otherSide((await byId()).get('sep')!, { id: 'tfsa' }, 'chq', 'transfer');
    await store.addTransactions([
      { ...side, transferId: 'other' },
      { ...tx('other', 'sav', -50000), date: '2026-09-25', transferId: side.id },
    ]);
    expect(await applyAutoTransfers(store, [...(await byId()).values()], await ctx())).toEqual({ linked: 1, failed: 1, error: SIDE_TAKEN });
    expect((await byId()).get('oct')?.transferId).toBeTruthy();
  });

  it('doesn’t link again a transfer the user unlinked, before or after turning it on', async () => {
    const { store, byId, live, ctx, inTfsa } = await setupAuto([deposit('aug', '2026-08-15'), deposit('sep', '2026-09-15')]);
    // August was linked by hand once, and unlinked: its added side stays as a row of its own.
    await addOtherSide(store, (await byId()).get('aug')!, accountsById.get('tfsa')!, accountsById, categories, []);
    await unlink(store, (await byId()).get('aug')!, categories);
    expect(await saveAutoTransfer(store, (await live()).get('chq')!, setting, await ctx())).toMatchObject({ linked: 1 });
    let rows = await byId();
    expect(rows.get('aug')?.transferId).toBeNull();
    expect(rows.get('sep')?.transferId).toBeTruthy();
    // September unlinked after: a later catch-up or import leaves it.
    await unlink(store, rows.get('sep')!, categories);
    expect(await applyAutoTransfers(store, [...(await byId()).values()], await ctx())).toEqual({ linked: 0, failed: 0, error: null });
    rows = await byId();
    expect([rows.get('aug')?.transferId, rows.get('sep')?.transferId]).toEqual([null, null]);
    expect(await inTfsa()).toHaveLength(2);
  });

  it('works for a pre-authorized debit to an outside institution, which the review doesn’t list, keeping it counted as saved', async () => {
    const pad: NewTransaction = { ...tx('pad', 'chq', -25000, 'PREAUTHORIZED DEBIT INDUSTRIAL ALLIANCE'), date: '2026-09-01', categoryId: 'tfsa' };
    const { store, byId, live, ctx, inTfsa } = await setupAuto([pad]);
    const row = (await byId()).get('pad')!;
    expect(findOneSidedTransfers([row], [], categories, ['Pat Doe'])).toEqual([]);
    // "Moved to another of my accounts…" in its editor, with "Do this every time".
    const pattern = rulePatternFor(row.description);
    expect(pattern).toBe('DEBIT INDUSTRIAL');
    expect(await addOtherSideEveryTime(store, row, (await live()).get('tfsa')!, pattern, await ctx())).toEqual({ linked: 0, failed: 0, error: null });
    let rows = await byId();
    expect(rows.get('pad')).toMatchObject({ categoryId: 'tfsa', transferId: expect.any(String) });
    expect(rows.get(rows.get('pad')!.transferId!)).toMatchObject({ accountId: 'tfsa', amountCents: 25000, categoryId: 'transfer' });
    const saved = (month: string) => summarizeMonth([...rows.values()], categories, { monthlyIncomeCents: null, targets: DEFAULT_TARGETS }, month).groups.savings.spentCents;
    expect(saved('2026-09')).toBe(25000);

    // Next month's statement, filed TFSA by the rule Remember learned: the new debit gets its TFSA side as it's
    // imported, and still counts as saved.
    const rules = [{ id: 'r', pattern, categoryId: 'tfsa', createdAt: 1 }];
    const october = [{ ...pad, id: 'pad-oct', date: '2026-10-01', categoryId: categorize(pad.description, pad.amountCents, rules).categoryId }];
    const { importId } = await store.addTransactions(october, { accountId: 'chq', format: 'csv', fileName: 'oct.csv' });
    expect(await autoTransfersAfterImport(store, 'chq', importId, october, await ctx())).toEqual({ linked: 1, failed: 0, error: null });
    rows = await byId();
    expect(rows.get(rows.get('pad-oct')!.transferId!)).toMatchObject({ accountId: 'tfsa', amountCents: 25000 });
    expect(rows.get('pad-oct')?.categoryId).toBe('tfsa');
    expect(saved('2026-10')).toBe(25000);
    expect(await inTfsa()).toHaveLength(2);
  });

  it('stops when removed, keeping the links, with an undo; goes with its target; refuses one past the cap', async () => {
    const { store, live, byId, ctx } = await setupAuto([deposit('oct', '2026-10-15')], [setting]);
    await applyAutoTransfers(store, [...(await byId()).values()], await ctx());
    const putBack = await removeAutoTransfer(store, (await live()).get('chq')!, setting);
    expect((await live()).get('chq')?.autoTransfers).toEqual([]);
    expect((await byId()).get('oct')?.transferId).toBeTruthy();
    await putBack();
    expect((await live()).get('chq')?.autoTransfers).toEqual([setting]);

    await pruneAutoTransfers(store, [...(await live()).values()], 'tfsa', () => null);
    expect((await live()).get('chq')?.autoTransfers).toEqual([]);

    const full = Array.from({ length: MAX_AUTO_TRANSFERS }, (_, i) => ({ ...setting, pattern: `PATTERN ${i}` }));
    await expect(saveAutoTransfer(store, { ...(await live()).get('chq')!, autoTransfers: full }, setting, await ctx())).rejects.toThrow('Remove one');
  });

  it('refuses one from a business’s account to an account outside the business, before adding the side', async () => {
    const { store, byId, ctx, inTfsa } = await setupAuto([deposit('oct', '2026-10-15')]);
    const context = await ctx();
    // The business's chequing paying the owner's personal TFSA: a bookkeeper importing it couldn't open the TFSA.
    const accountsById = new Map(context.accountsById).set('chq', { ...context.accountsById.get('chq')!, businessId: 'acme' });
    const bizCtx = { ...context, accountsById, roleOf: () => 'owner' as const };
    const row = (await byId()).get('oct')!;
    await expect(addOtherSideEveryTime(store, row, accountsById.get('tfsa')!, 'TFSA CONTRIBUTION', bizCtx)).rejects.toThrow('another account of its business');
    await expect(saveAutoTransfer(store, accountsById.get('chq')!, setting, bizCtx)).rejects.toThrow('another account of its business');
    expect(await inTfsa()).toEqual([]);
    // Once, without "Do this every time", it still goes there.
    expect(await addOtherSideEveryTime(store, row, accountsById.get('tfsa')!, null, bizCtx)).toBeNull();
    expect(await inTfsa()).toHaveLength(1);
  });
});
