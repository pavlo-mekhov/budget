import { businessSpaceCategories, missingOwnerCategories } from '@/lib/business';
import { summarizeBusiness } from '@/lib/business-summary';
import { defaultCategories } from '@/lib/defaults';
import { crossFormatLookupDates, findCrossFormatRows } from '@/lib/imports';
import { findTransferPairs } from '@/lib/transfers';
import type { Account, BusinessDoc, Category, ImportBatch, Invoice, Rule, Transaction } from '@/lib/types';

import { buildDemoData } from '../demo-data';
import { categoriesOfSpace, createMergedStore, mergeCategories, mergeRules, personSpaces, type MergedStore } from '../merged-store';
import { clearDemoData, createMemoryRoot, type Seed } from '../memory-store';
import { PERSONAL } from '../space-store';
import type { FinanceRoot } from '../store';
import { addOtherSide, autoTransfersAfterImport, deleteTransaction, freeDanglingTransferLinks, linkPair, unlink } from '../transfer-actions';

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
const row = (id: string, accountId: string, amountCents = -100, patch: Partial<Transaction> = {}): Transaction => ({
  id,
  accountId,
  date: '2026-10-01',
  amountCents,
  description: id,
  categoryId: null,
  notes: '',
  source: 'csv',
  createdAt: 0,
  ...patch,
});
const invoice = (id: string, businessId: string): Invoice => ({
  id,
  businessId,
  number: id,
  client: { id: 'c', name: 'Client' },
  issueDate: '2026-10-01',
  dueDate: null,
  currency: 'CAD',
  subtotalCents: 100,
  taxCents: 13,
  totalCents: 113,
  status: 'sent',
  url: null,
  updatedAt: 1,
  receivedAt: 1,
});

const personalCategories = [...defaultCategories(), ...missingOwnerCategories(defaultCategories())];
const RANGE = { from: '2026-01-01', to: '2026-12-31' };

// The stores notify on a microtask, like a Firestore snapshot.
function latest<T>(watch: (cb: (value: T) => void) => () => void): Promise<T> {
  return new Promise((resolve) => {
    const unsubscribe = watch((value) => {
      queueMicrotask(unsubscribe);
      resolve(value);
    });
  });
}

/** A user with a chequing account of their own, and two businesses they own (acme, beta), each with an account. */
async function setup(extra: Partial<Seed> = {}) {
  const seed = (): Seed => ({
    accounts: [account('chq')],
    categories: personalCategories,
    rules: [],
    transactions: [row('coffee', 'chq')],
    businesses: [
      { id: 'acme', name: 'Acme', accounts: [account('acme-chq', { createdAt: 1 })], categories: businessSpaceCategories(defaultCategories()), transactions: [row('sale', 'acme-chq', 5000)] },
      { id: 'beta', name: 'Beta', accounts: [account('beta-chq', { createdAt: 2 })], categories: businessSpaceCategories(defaultCategories()), transactions: [] },
    ],
    ...extra,
  });
  const root = createMemoryRoot(seed, 'u1');
  await root.personal.ensureSetup('Pat');
  const store = merged(root);
  const rows = async (s: { watchTransactions: MergedStore['watchTransactions'] } = store) => new Map((await latest<Transaction[]>((cb) => s.watchTransactions(RANGE, cb))).map((t) => [t.id, t]));
  return { root, store, rows };
}

const merged = (root: FinanceRoot, ids = ['acme', 'beta'], roles: Record<string, 'owner' | 'editor'> = {}) =>
  createMergedStore(root.personal, new Map(ids.map((id) => [id, root.spaceFor(id)])), {
    layout: 2,
    roles: new Map(ids.map((id) => [id, roles[id] ?? 'owner'])),
    moveAccount: root.sharing.moveAccount,
    across: root.across,
  });

beforeEach(() => clearDemoData());

describe('createMergedStore: reading', () => {
  it('shows every space’s accounts, a business’s stamped with its ID', async () => {
    const { store } = await setup();
    const accounts = await latest<Account[]>(store.watchAccounts);
    expect(accounts.map((a) => [a.id, a.businessId ?? null])).toEqual([
      ['chq', null],
      ['acme-chq', 'acme'],
      ['beta-chq', 'beta'],
    ]);
  });

  it('prefers a business’s copy of an account and its rows over the old one left in the user’s space', async () => {
    // The migration copies with the same IDs and leaves the old copies until cleanup.
    const { store, rows } = await setup({
      accounts: [account('chq'), account('acme-chq', { businessId: 'acme', name: 'old copy' })],
      transactions: [row('coffee', 'chq'), row('sale', 'acme-chq', 4000, { description: 'old copy' })],
    });
    const accounts = await latest<Account[]>(store.watchAccounts);
    expect(accounts.filter((a) => a.id === 'acme-chq').map((a) => a.name)).toEqual(['acme-chq']);
    const all = await rows();
    expect(all.size).toBe(2);
    expect(all.get('sale')?.amountCents).toBe(5000);
    expect((await store.getTransactionsOn(['2026-10-01'])).map((t) => t.id).sort()).toEqual(['coffee', 'sale']);
  });

  it('leaves out the old copies once the business’s are deleted, but keeps a personal account’s row filed to a business', async () => {
    // As the migration leaves them: the account, its rows and an import, under the same IDs as the business's.
    const { root, store, rows } = await setup({
      accounts: [account('chq'), account('acme-chq', { businessId: 'acme', name: 'old copy' })],
      transactions: [row('coffee', 'chq'), row('lunch', 'chq', -2000, { businessId: 'acme' }), row('sale', 'acme-chq', 4000), row('dup', 'acme-chq')],
    });
    await root.personal.addTransactions([{ ...row('imported', 'acme-chq'), date: '2026-10-05' }], { accountId: 'acme-chq', format: 'csv', fileName: 'sep.csv' });
    // 'dup' was deleted from the business after the migration.
    expect([...(await rows()).keys()].sort()).toEqual(['coffee', 'lunch', 'sale']);
    expect(await latest<ImportBatch[]>(store.watchImports)).toEqual([]);
    expect((await store.getTransactionsOn(['2026-10-01', '2026-10-05'])).map((t) => t.id).sort()).toEqual(['coffee', 'lunch', 'sale']);
    await store.deleteTransaction('sale');
    expect([...(await rows()).keys()].sort()).toEqual(['coffee', 'lunch']);
    await store.deleteAccount('acme-chq');
    expect((await latest<Account[]>(store.watchAccounts)).map((a) => a.id)).toEqual(['chq', 'beta-chq']);
  });

  it('merges categories by ID: a business category’s definition is the businesses’, others the user’s', async () => {
    const { store } = await setup({ categories: [...personalCategories, { id: 'biz-sales', name: 'Old sales', group: 'business', monthlyLimitCents: null, order: 99 }] });
    const bySpace = await latest<Map<string, Category[]>>(store.watchCategoriesBySpace);
    const all = mergeCategories(bySpace);
    expect(all.filter((c) => c.id === 'biz-sales').map((c) => c.name)).toEqual(['Sales, fees & commissions']);
    expect(new Set(all.map((c) => c.id)).size).toBe(all.length);
    // A business's own: its space's, then the user's.
    const acme = categoriesOfSpace(bySpace, 'acme');
    expect(acme.some((c) => c.id === 'groceries') && acme.some((c) => c.id === 'biz-meals')).toBe(true);
    expect(await latest<Category[]>(store.watchCategories)).toEqual(all);
  });

  it('keeps each person’s categories and rules to their own money', () => {
    const category = (id: string, group: Category['group'], name = id): Category => ({ id, name, group, monthlyLimitCents: null, order: 0 });
    const rule = (id: string, categoryId: string): Rule => ({ id, pattern: id.toUpperCase(), categoryId, createdAt: 1 });
    // The user owns 'mine' and keeps the books of 'books', someone else's; their own space still has a copy of a
    // business category from before their business moved to its space.
    const categories = new Map<string, Category[]>([
      [PERSONAL, [category('groceries', 'needs'), category('household', 'needs'), category('biz-software', 'business', 'Software subs')]],
      ['mine', [category('biz-meals', 'business'), category('biz-software', 'business', 'Software subs')]],
      ['books', [category('biz-meals', 'business'), category('biz-studio', 'business')]],
    ]);
    const owned = new Set(['mine']);
    const ids = (list: Category[]) => list.map((c) => c.id).sort();
    // The user's own money: their space's and their businesses', never the shared business's.
    expect(ids(mergeCategories(personSpaces(categories, null, owned)))).toEqual(['biz-meals', 'biz-software', 'groceries', 'household']);
    expect(ids(mergeCategories(personSpaces(categories, 'mine', owned)))).toEqual(['biz-meals', 'biz-software', 'groceries', 'household']);
    // The shared business's: its owner's, with the built-in personal ones its owner has too (their own money on its
    // accounts), but not the user's business ones, nor a personal one the user added, which the owner doesn't have.
    expect(ids(categoriesOfSpace(categories, 'books', true))).toEqual(['biz-meals', 'biz-studio', 'groceries']);
    expect(ids(categoriesOfSpace(categories, 'mine'))).toEqual(['biz-meals', 'biz-software', 'groceries', 'household']);

    const rules = new Map<string, Rule[]>([
      [PERSONAL, [rule('coffee', 'groceries')]],
      ['mine', [rule('business--adobe', 'biz-software')]],
      ['books', [rule('business--rent', 'biz-studio')]],
    ]);
    const ruleIds = (business: string | null) => mergeRules(personSpaces(rules, business, owned)).map((r) => r.id).sort();
    // A bookkeeper's own ADOBE rule doesn't file the business's statement, and its rules don't file theirs.
    expect(ruleIds('books')).toEqual(['business--rent']);
    expect(ruleIds(null)).toEqual(['business--adobe', 'coffee']);
    expect(ruleIds('mine')).toEqual(['business--adobe', 'coffee']);
    // With no business of anyone else's, the user's own are every space's, as before shared businesses.
    expect(mergeRules(personSpaces(new Map([[PERSONAL, rules.get(PERSONAL)!], ['mine', rules.get('mine')!]]), null, owned))).toEqual(
      mergeRules(new Map([[PERSONAL, rules.get(PERSONAL)!], ['mine', rules.get('mine')!]]))
    );
  });

  it('keeps the latest of a rule saved in several spaces', () => {
    const rule = (createdAt: number, categoryId: string): Rule => ({ id: 'business--tim', pattern: 'TIM', categoryId, createdAt });
    expect(mergeRules(new Map([[PERSONAL, [rule(1, 'biz-meals')]], ['acme', [rule(2, 'biz-supplies')]]]))).toEqual([rule(2, 'biz-supplies')]);
  });

  it('reads invoices from the business spaces on layout 2, and from the user’s space in legacy mode', async () => {
    // The user's space still has the old copy the migration left (cleanup deletes it).
    const { root } = await setup({ invoices: [invoice('old', 'acme')] });
    const store = merged(root);
    expect(await latest<Invoice[]>(store.watchInvoices)).toEqual([]);
    const legacy = createMergedStore(root.personal, new Map(), { layout: 1, roles: new Map(), across: root.across });
    expect((await latest<Invoice[]>(legacy.watchInvoices)).map((i) => i.id)).toEqual(['old']);
  });

  it('answers empty for invoices on layout 2 with no business', async () => {
    const { root } = await setup();
    const none = createMergedStore(root.personal, new Map(), { layout: 2, roles: new Map(), across: root.across });
    expect(await latest<Invoice[]>(none.watchInvoices)).toEqual([]);
  });
});

describe('createMergedStore: writes go to the thing’s space', () => {
  it('edits a business’s row in its space, seen or not', async () => {
    const { root, store, rows } = await setup();
    // Not watched yet: looked up.
    await store.updateTransaction('sale', { notes: 'invoice 12' });
    expect((await root.spaceFor('acme').getTransaction('sale'))?.notes).toBe('invoice 12');
    expect(await root.personal.getTransaction('sale')).toBeNull();
    await rows();
    await store.recategorize(['sale', 'coffee'], 'transfer');
    const after = await rows();
    expect([after.get('sale')?.categoryId, after.get('coffee')?.categoryId]).toEqual(['transfer', 'transfer']);
    expect((await root.personal.getTransaction('coffee'))?.categoryId).toBe('transfer');
    await store.deleteTransaction('sale');
    expect(await root.spaceFor('acme').getTransaction('sale')).toBeNull();
  });

  it('imports into the account’s space, and undoes the import there', async () => {
    const { root, store, rows } = await setup();
    const res = await store.addTransactions([{ ...row('a', 'acme-chq'), date: '2026-10-02' }, { ...row('b', 'acme-chq'), date: '2026-10-03' }], { accountId: 'acme-chq', format: 'csv', fileName: 'oct.csv' });
    expect(res).toEqual({ added: 2, skipped: 0, importId: expect.any(String) });
    expect((await root.spaceFor('acme').getTransaction('a'))?.importId).toBe(res.importId);
    expect((await latest<ImportBatch[]>(root.spaceFor('acme').watchImports)).map((i) => i.id)).toEqual([res.importId]);
    expect(await latest<ImportBatch[]>(root.personal.watchImports)).toEqual([]);
    // A new store (a reload) finds the import by reading the spaces.
    await merged(root).undoImport(res.importId!);
    expect([...(await rows()).keys()].sort()).toEqual(['coffee', 'sale']);
  });

  it('adds a hand-made row and a new account in the business’s space', async () => {
    const { root, store } = await setup();
    const id = await store.saveAccount({ name: 'Acme Visa', institution: '', type: 'credit', currency: 'CAD', balanceCents: 0, balanceUpdatedAt: null, businessId: 'acme' });
    const acme = await latest<Account[]>(root.spaceFor('acme').watchAccounts);
    expect(acme.find((a) => a.id === id)).toEqual(expect.not.objectContaining({ businessId: expect.anything() }));
    await store.addTransactions([{ ...row('manual-1', id), source: 'manual' }]);
    expect(await root.spaceFor('acme').getTransaction('manual-1')).not.toBeNull();
  });

  it('writes a business category to every business the user owns, a transfer one to every space, others to theirs', async () => {
    const { root, store } = await setup();
    const owned = merged(root, ['acme', 'beta'], { beta: 'editor' });
    const cats = async (s: { watchCategories: MergedStore['watchCategories'] }) => (await latest<Category[]>(s.watchCategories)).map((c) => c.id);
    const id = await owned.saveCategory({ name: 'Software', group: 'business', monthlyLimitCents: null, order: 50, t2125: { line: '8810', kind: 'expense' } });
    expect(await cats(root.spaceFor('acme'))).toContain(id);
    // Only the owner defines a business's categories: beta is shared with the user as a bookkeeper.
    expect(await cats(root.spaceFor('beta'))).not.toContain(id);
    expect(await cats(root.personal)).not.toContain(id);
    const transfer = await store.saveCategory({ name: 'Moves', group: 'transfer', monthlyLimitCents: null, order: 51 });
    for (const s of [root.personal, root.spaceFor('acme'), root.spaceFor('beta')]) expect(await cats(s)).toContain(transfer);
    const needs = await store.saveCategory({ name: 'Pets', group: 'needs', monthlyLimitCents: null, order: 52 });
    expect(await cats(root.personal)).toContain(needs);
    expect(await cats(root.spaceFor('acme'))).not.toContain(needs);
    // Deleted wherever it's used.
    await store.deleteCategory(transfer);
    for (const s of [root.personal, root.spaceFor('acme'), root.spaceFor('beta')]) expect(await cats(s)).not.toContain(transfer);
  });

  it('moves a category between the business group and a personal one in every space it’s in', async () => {
    const { root, store } = await setup();
    const group = async (s: { watchCategories: MergedStore['watchCategories'] }, id: string) => (await latest<Category[]>(s.watchCategories)).find((c) => c.id === id)?.group;
    // Watched, as the app does, so the store knows where each one is.
    const bySpace = await latest<Map<string, Category[]>>(store.watchCategoriesBySpace);
    const phone = bySpace.get(PERSONAL)!.find((c) => c.group === 'wants')!;
    await store.saveCategory({ ...phone, group: 'business', t2125: { line: '9220', kind: 'expense' } });
    expect(await group(store, phone.id)).toBe('business');
    for (const s of [root.personal, root.spaceFor('acme'), root.spaceFor('beta')]) expect(await group(s, phone.id)).toBe('business');
    // And back, with nothing watched: looked up.
    const { t2125: _, ...meals } = mergeCategories(bySpace).find((c) => c.id === 'biz-meals')!;
    await merged(root).saveCategory({ ...meals, group: 'wants' });
    expect(await group(store, 'biz-meals')).toBe('wants');
    expect(categoriesOfSpace(await latest<Map<string, Category[]>>(store.watchCategoriesBySpace), 'acme').find((c) => c.id === 'biz-meals')?.group).toBe('wants');
    for (const s of [root.personal, root.spaceFor('acme'), root.spaceFor('beta')]) expect(await group(s, 'biz-meals')).toBe('wants');
  });

  it('keeps a rule learned from a business’s money in its space', async () => {
    const { root, store } = await setup();
    await store.saveRule('STAPLES', 'biz-office', 'business', 'acme');
    await store.saveRule('LOBLAWS', 'groceries', 'personal', null);
    expect((await latest<Rule[]>(root.spaceFor('acme').watchRules)).map((r) => r.id)).toEqual(['business--staples']);
    expect((await latest<Rule[]>(root.personal.watchRules)).map((r) => r.id)).toEqual(['loblaws']);
    const rules = await latest<Map<string, Rule[]>>(store.watchRulesBySpace);
    await store.deleteRule('business--staples');
    expect(await latest<Rule[]>(root.spaceFor('acme').watchRules)).toEqual([]);
    expect(rules.get('acme')).toHaveLength(1);
  });

  it('deletes a rule from the user’s own spaces only, unless told which business’s it is', async () => {
    // A business's rule IDs are the same in every business: the user's own Acme and Beta, which they keep the books for.
    const { root } = await setup();
    await root.spaceFor('acme').saveRule('STAPLES', 'biz-office', 'business');
    await root.spaceFor('beta').saveRule('STAPLES', 'biz-office', 'business');
    const store = merged(root, ['acme', 'beta'], { beta: 'editor' });
    await latest(store.watchRulesBySpace);
    await store.deleteRule('business--staples');
    expect(await latest<Rule[]>(root.spaceFor('acme').watchRules)).toEqual([]);
    expect((await latest<Rule[]>(root.spaceFor('beta').watchRules)).map((r) => r.id)).toEqual(['business--staples']);
    // Taking back a rule just learned from Beta's money deletes it there.
    await store.deleteRule('business--staples', 'beta');
    expect(await latest<Rule[]>(root.spaceFor('beta').watchRules)).toEqual([]);
  });

  it('moves an account to the space of its new owner, with its rows', async () => {
    const { root, store, rows } = await setup();
    await latest(store.watchAccounts);
    await store.saveAccount({ id: 'chq', name: 'Chequing', institution: '', type: 'chequing', currency: 'CAD', balanceCents: 0, balanceUpdatedAt: null, businessId: 'acme' });
    expect((await latest<Account[]>(root.spaceFor('acme').watchAccounts)).map((a) => a.id)).toEqual(['chq', 'acme-chq']);
    expect(await latest<Account[]>(root.personal.watchAccounts)).toEqual([]);
    expect(await root.spaceFor('acme').getTransaction('coffee')).not.toBeNull();
    expect((await rows()).get('coffee')).toBeDefined();
    // And back, to personal: stored with no business.
    await merged(root).updateAccount('chq', { businessId: null });
    expect((await latest<Account[]>(root.personal.watchAccounts)).map((a) => [a.id, a.businessId])).toEqual([['chq', null]]);
  });

  it('saves an account’s other edits with a change of owner to the space it moves to', async () => {
    const { root } = await setup();
    // As Firestore's: a write resolves at once and reaches the server later, here after the move has run.
    const late = { ...root.personal, saveAccount: (a: Parameters<typeof root.personal.saveAccount>[0]) => (setTimeout(() => root.personal.saveAccount(a).catch(() => {})), Promise.resolve(a.id!)) };
    const store = createMergedStore(late, new Map([['acme', root.spaceFor('acme')], ['beta', root.spaceFor('beta')]]), {
      layout: 2,
      roles: new Map([['acme', 'owner'], ['beta', 'owner']]),
      moveAccount: root.sharing.moveAccount,
      across: root.across,
    });
    await store.saveAccount({ id: 'chq', name: 'Studio Chequing', institution: '', type: 'chequing', currency: 'CAD', balanceCents: 0, balanceUpdatedAt: null, businessId: 'acme' });
    const acme = await latest<Account[]>(root.spaceFor('acme').watchAccounts);
    expect(acme.find((a) => a.id === 'chq')).toEqual(expect.objectContaining({ name: 'Studio Chequing' }));
    expect(acme.find((a) => a.id === 'chq')).toEqual(expect.not.objectContaining({ businessId: expect.anything() }));
    await new Promise((resolve) => setTimeout(resolve));
    expect(await latest<Account[]>(root.personal.watchAccounts)).toEqual([]);
    // Edited after, in the space it's in now.
    await store.updateAccount('chq', { name: 'Acme Chequing' });
    expect((await latest<Account[]>(root.spaceFor('acme').watchAccounts)).find((a) => a.id === 'chq')?.name).toBe('Acme Chequing');
    expect(await latest<Account[]>(root.personal.watchAccounts)).toEqual([]);
  });

  it('moves a row to an account in another space, but not a linked transfer', async () => {
    const { root, store } = await setup({ transactions: [row('coffee', 'chq'), row('linked', 'chq', -100, { transferId: 'x' })] });
    await store.updateTransaction('coffee', { accountId: 'acme-chq', notes: 'a business coffee' });
    expect((await root.spaceFor('acme').getTransaction('coffee'))?.notes).toBe('a business coffee');
    expect(await root.personal.getTransaction('coffee')).toBeNull();
    await expect(store.updateTransaction('linked', { accountId: 'acme-chq' })).rejects.toThrow('Unlink this transfer first');
  });

  it('moves no row into or out of a business the user only keeps the books for', async () => {
    const { root } = await setup();
    await root.spaceFor('beta').putTransaction(row('fee', 'beta-chq', -2400));
    const store = merged(root, ['acme', 'beta'], { beta: 'editor' });
    await expect(store.updateTransaction('fee', { accountId: 'chq' })).rejects.toThrow('Only the business’s owner');
    await expect(store.updateTransaction('coffee', { accountId: 'beta-chq' })).rejects.toThrow('Only the business’s owner');
    expect(await root.spaceFor('beta').getTransaction('fee')).not.toBeNull();
    expect(await root.personal.getTransaction('coffee')).not.toBeNull();
    expect(await root.personal.getTransaction('fee')).toBeNull();
    // Between their own spaces, as before.
    await store.updateTransaction('coffee', { accountId: 'acme-chq' });
    expect(await root.spaceFor('acme').getTransaction('coffee')).not.toBeNull();
  });

  it('keeps a row with a receipt in its space, with the receipt', async () => {
    const { root, store } = await setup({ transactions: [row('lunch', 'chq', -2000, { receiptId: 'r1' })] });
    await expect(store.updateTransaction('lunch', { accountId: 'acme-chq' })).rejects.toThrow('has a receipt attached');
    expect(await root.personal.getTransaction('lunch')).toEqual(row('lunch', 'chq', -2000, { receiptId: 'r1' }));
    expect(await root.spaceFor('acme').getTransaction('lunch')).toBeNull();
    // Within its space it moves as before.
    await store.saveAccount({ name: 'Visa', institution: '', type: 'credit', currency: 'CAD', balanceCents: 0, balanceUpdatedAt: null, businessId: null });
    const visa = (await latest<Account[]>(root.personal.watchAccounts)).find((a) => a.name === 'Visa')!.id;
    await store.updateTransaction('lunch', { accountId: visa });
    expect((await root.personal.getTransaction('lunch'))?.accountId).toBe(visa);
  });

  it('keeps a row where it was when the space it’s moving to refuses it', async () => {
    const { root } = await setup();
    const refusing = { ...root.spaceFor('acme'), putTransaction: () => Promise.reject(new Error('Missing or insufficient permissions.')) };
    const store = createMergedStore(root.personal, new Map([['acme', refusing], ['beta', root.spaceFor('beta')]]), { layout: 2, roles: new Map([['acme', 'owner'], ['beta', 'owner']]), across: root.across });
    await expect(store.updateTransaction('coffee', { accountId: 'acme-chq' })).rejects.toThrow('insufficient permissions');
    expect(await root.personal.getTransaction('coffee')).not.toBeNull();
  });

  it('moves an imported row to the user’s own account whole, over the old copy the migration left', async () => {
    const { root, store, rows } = await setup({
      accounts: [account('chq'), account('acme-chq', { businessId: 'acme' })],
      transactions: [row('coffee', 'chq'), row('sale', 'acme-chq', 4000)],
    });
    await root.spaceFor('acme').putTransaction(row('sale', 'acme-chq', 5000, { importId: 'imp1', createdAt: 7 }));
    await store.updateTransaction('sale', { accountId: 'chq' });
    expect(await root.spaceFor('acme').getTransaction('sale')).toBeNull();
    expect(await root.personal.getTransaction('sale')).toEqual(row('sale', 'chq', 5000, { importId: 'imp1', createdAt: 7 }));
    expect((await rows()).get('sale')?.accountId).toBe('chq');
  });

  it('links a transfer across spaces with whose each other side is, and unlinking clears it', async () => {
    const { store, rows } = await setup({ transactions: [row('pay', 'chq', 300000, { description: 'E-TRANSFER RECEIVED' })] });
    await store.addTransactions([row('draw', 'acme-chq', -300000, { description: 'E-TRANSFER SENT' })]);
    const all = await rows();
    const accountsById = new Map((await latest<Account[]>(store.watchAccounts)).map((a) => [a.id, a]));
    const categories = mergeCategories(await latest<Map<string, Category[]>>(store.watchCategoriesBySpace));
    const businesses = [{ id: 'acme' }, { id: 'beta' }];
    const [pair] = findTransferPairs([...all.values()]);
    await linkPair(store, pair, accountsById, categories, businesses, { shared: true });
    let linked = await rows();
    expect([linked.get('draw')?.transferOwner, linked.get('pay')?.transferOwner]).toEqual([null, 'acme']);
    // Someone who sees only the business's side still sees a draw.
    expect(summarizeBusiness([linked.get('draw')!], categories, accountsById, businesses, 'acme', '2026').drawsCents).toBe(300000);
    await unlink(store, linked.get('draw')!, categories);
    linked = await rows();
    expect([linked.get('draw')?.transferId, linked.get('pay')?.transferId, linked.get('pay')?.transferOwner]).toEqual([null, null, null]);
  });

  it('doesn’t write whose the other side is in legacy mode', async () => {
    const { store, rows } = await setup({ transactions: [row('pay', 'chq', 7000)] });
    await store.addTransactions([row('out', 'acme-chq', -7000)]);
    const [pair] = findTransferPairs([...(await rows()).values()]);
    const accountsById = new Map((await latest<Account[]>(store.watchAccounts)).map((a) => [a.id, a]));
    await linkPair(store, pair, accountsById, personalCategories, [{ id: 'acme' }]);
    const linked = await rows();
    expect(linked.get('pay')?.transferId).toBe('out');
    expect(linked.get('pay')).not.toHaveProperty('transferOwner');
    expect(linked.get('out')).not.toHaveProperty('transferOwner');
  });
});

describe('createMergedStore: writes across spaces', () => {
  it('reads an account’s rows from its own space, not the old copies, and keeps an auto-transfer on a business’s account there', async () => {
    const { root, store } = await setup({
      accounts: [account('chq'), account('acme-chq', { businessId: 'acme', name: 'old copy' })],
      transactions: [row('coffee', 'chq'), row('old-sale', 'acme-chq', 1)],
    });
    expect((await store.getAccountTransactions('acme-chq')).map((t) => t.id)).toEqual(['sale']);
    expect((await store.getAccountTransactions('chq')).map((t) => t.id)).toEqual(['coffee']);
    // Read this way, a row's space is known: a write to it goes there.
    await store.updateTransaction('sale', { notes: 'seen' });
    expect((await root.spaceFor('acme').getTransaction('sale'))?.notes).toBe('seen');

    const autoTransfers = [{ pattern: 'TRANSFER TO SAVINGS', toAccountId: 'acme-sav', direction: 'out' as const, createdAt: 1 }];
    await store.updateAccount('acme-chq', { autoTransfers });
    const [inSpace] = await latest<Account[]>(root.spaceFor('acme').watchAccounts);
    expect(inSpace).toMatchObject({ id: 'acme-chq', autoTransfers });
    expect(inSpace).not.toHaveProperty('businessId');
  });

  it('reads rows by ID and every linked row from every space, without the old copies', async () => {
    const { store } = await setup({
      accounts: [account('chq'), account('acme-chq', { businessId: 'acme', name: 'old copy' })],
      transactions: [row('pay', 'chq', 300, { transferId: 'sale' }), row('sale', 'acme-chq', 1, { description: 'old copy' })],
    });
    await store.updateTransaction('sale', { transferId: 'pay' });
    expect((await store.getTransactionsById(['pay', 'sale', 'gone'])).map((t) => [t.id, t.amountCents])).toEqual([
      ['pay', 300],
      ['sale', 5000],
    ]);
    expect((await store.getLinkedTransactions()).map((t) => t.id).sort()).toEqual(['pay', 'sale']);
  });

  it('frees no link in a business shared with the user whose other side they can’t read', async () => {
    const { root } = await setup({ transactions: [row('pay', 'chq', 300, { transferId: 'gone' })] });
    // Beta is shared with the user as its bookkeeper. Its draw's other side is in its owner's own money; the move's
    // in Acme, which the user opens; the old row's, unknown.
    await root.spaceFor('beta').putTransaction(row('draw', 'beta-chq', -5000, { transferId: 'owners-own', transferOwner: null }));
    await root.spaceFor('beta').putTransaction(row('move', 'beta-chq', -700, { transferId: 'acme-gone', transferOwner: 'acme' }));
    await root.spaceFor('beta').putTransaction(row('old', 'beta-chq', -100, { transferId: 'somewhere' }));
    const store = merged(root, ['acme', 'beta'], { beta: 'editor' });
    expect((await store.getLinkedTransactions()).map((t) => t.id).sort()).toEqual(['move', 'pay']);
    const categories = mergeCategories(await latest<Map<string, Category[]>>(store.watchCategoriesBySpace));
    expect(await freeDanglingTransferLinks(store, categories)).toBe(2);
    expect((await root.spaceFor('beta').getTransaction('draw'))?.transferId).toBe('owners-own');
    expect((await root.spaceFor('beta').getTransaction('old'))?.transferId).toBe('somewhere');
    expect((await root.spaceFor('beta').getTransaction('move'))?.transferId).toBeNull();
    expect((await root.personal.getTransaction('pay'))?.transferId).toBeNull();
  });

  it('updates rows in several spaces in one write', async () => {
    const { root, store } = await setup();
    await store.updateTransactions([
      { id: 'coffee', patch: { notes: 'mine' } },
      { id: 'sale', patch: { notes: 'acme' } },
    ]);
    expect((await root.personal.getTransaction('coffee'))?.notes).toBe('mine');
    expect((await root.spaceFor('acme').getTransaction('sale'))?.notes).toBe('acme');
  });

  it('adds the other side of a transfer in another space, linked both ways with whose each side is', async () => {
    const { root, store } = await setup({ transactions: [row('pay', 'chq', 3000)] });
    const accountsById = new Map((await latest<Account[]>(store.watchAccounts)).map((a) => [a.id, a]));
    const categories = mergeCategories(await latest<Map<string, Category[]>>(store.watchCategoriesBySpace));
    const pay = (await root.personal.getTransaction('pay'))!;
    await addOtherSide(store, pay, accountsById.get('acme-chq')!, accountsById, categories, [{ id: 'acme' }, { id: 'beta' }], { shared: true });
    const added = (await latest<Transaction[]>(root.spaceFor('acme').watchTransactions.bind(null, RANGE))).find((t) => t.transferId === 'pay');
    expect(added).toEqual(expect.objectContaining({ accountId: 'acme-chq', amountCents: -3000, transferOwner: null }));
    expect(await root.personal.getTransaction('pay')).toEqual(expect.objectContaining({ transferId: added!.id, transferOwner: 'acme' }));
  });

  it('undoing an import deletes the other side its auto-transfer added in another of the user’s spaces', async () => {
    const { root, store } = await setup();
    const accountsById = new Map((await latest<Account[]>(store.watchAccounts)).map((a) => [a.id, a]));
    // The owner's personal chequing puts money into their business's chequing.
    accountsById.set('chq', { ...accountsById.get('chq')!, autoTransfers: [{ pattern: 'ACME', toAccountId: 'acme-chq', direction: 'out', createdAt: 1 }] });
    const categories = mergeCategories(await latest<Map<string, Category[]>>(store.watchCategoriesBySpace));
    const file = [{ ...row('loan', 'chq', -50000), description: 'TRANSFER TO ACME' }];
    const { importId } = await store.addTransactions(file, { accountId: 'chq', format: 'csv', fileName: 'oct.csv' });
    const ctx = { accountsById, categories, businesses: [{ id: 'acme' }, { id: 'beta' }], roleOf: () => 'owner' as const, shared: true };
    expect(await autoTransfersAfterImport(store, 'chq', importId, file, ctx)).toEqual({ linked: 1, failed: 0, error: null });
    const sideId = (await root.personal.getTransaction('loan'))!.transferId!;
    expect(await root.spaceFor('acme').getTransaction(sideId)).toMatchObject({ accountId: 'acme-chq', amountCents: 50000, importId });

    // A new store (a reload), as the undo button may be pressed any time later.
    await merged(root).undoImport(importId!);
    expect([await root.personal.getTransaction('loan'), await root.spaceFor('acme').getTransaction(sideId)]).toEqual([null, null]);
    expect(await latest<ImportBatch[]>(root.personal.watchImports)).toEqual([]);
  });

  it('takes back a side in another space that its statement stood in for once both imports are undone, in either order', async () => {
    for (const order of ['source first', 'statement first'] as const) {
      clearDemoData();
      const { root, store } = await setup();
      const accountsById = new Map((await latest<Account[]>(store.watchAccounts)).map((a) => [a.id, a]));
      accountsById.set('chq', { ...accountsById.get('chq')!, autoTransfers: [{ pattern: 'ACME', toAccountId: 'acme-chq', direction: 'out', createdAt: 1 }] });
      const categories = mergeCategories(await latest<Map<string, Category[]>>(store.watchCategoriesBySpace));
      const file = [{ ...row('loan', 'chq', -50000), description: 'TRANSFER TO ACME' }];
      const source = (await store.addTransactions(file, { accountId: 'chq', format: 'csv', fileName: 'oct.csv' })).importId!;
      const ctx = { accountsById, categories, businesses: [{ id: 'acme' }, { id: 'beta' }], roleOf: () => 'owner' as const, shared: true };
      expect(await autoTransfersAfterImport(store, 'chq', source, file, ctx)).toMatchObject({ linked: 1 });
      const sideId = (await root.personal.getTransaction('loan'))!.transferId!;
      // The business chequing's statement, as the import screen brings it in: its $500 is the side, so it's skipped.
      const statement = [row('acme-loan', 'acme-chq', 50000, { source: 'pdf', date: '2026-10-02' }), row('acme-fee', 'acme-chq', -500, { source: 'pdf' })];
      const { twins, statementRows } = findCrossFormatRows(statement, await store.getTransactionsOn(crossFormatLookupDates(statement)));
      expect(statementRows).toEqual(new Map([[sideId, 'acme-loan']]));
      const target = (
        await store.addTransactions(
          statement.filter((t) => !twins.has(t.id)),
          { accountId: 'acme-chq', format: 'pdf', fileName: 'acme.pdf', statementRows: Object.fromEntries(statementRows) }
        )
      ).importId!;
      await store.updateTransaction(sideId, { statementRowId: 'acme-loan' });

      // A new store (a reload) for each, as the undo button may be pressed any time later.
      await merged(root).undoImport(order === 'source first' ? source : target);
      expect(await root.spaceFor('acme').getTransaction(sideId)).toMatchObject({ amountCents: 50000 });
      await merged(root).undoImport(order === 'source first' ? target : source);
      expect([order, await root.spaceFor('acme').getTransaction(sideId), await root.personal.getTransaction('loan')]).toEqual([order, null, null]);
    }
  });

  it('a bookkeeper’s import fills an account of the business, and their undo of the owner’s import takes its side back', async () => {
    const { root } = await setup({
      businesses: [
        {
          id: 'acme',
          name: 'Acme',
          accounts: [account('acme-chq', { createdAt: 1 }), account('acme-sav', { type: 'savings', createdAt: 2 })],
          categories: businessSpaceCategories(defaultCategories()),
          transactions: [],
        },
      ],
    });
    const store = merged(root, ['acme']);
    const setting = { pattern: 'TO SAVINGS', toAccountId: 'acme-sav', direction: 'out' as const, createdAt: 1 };
    await store.updateAccount('acme-chq', { autoTransfers: [setting] });
    const categories = mergeCategories(await latest<Map<string, Category[]>>(store.watchCategoriesBySpace));
    const bookkeeper = merged(root, ['acme'], { acme: 'editor' });
    const accountsById = new Map((await latest<Account[]>(bookkeeper.watchAccounts)).map((a) => [a.id, a]));
    const ctx = { accountsById, categories, businesses: [{ id: 'acme' }], roleOf: () => 'editor' as const, shared: true };
    const importInto = async (s: MergedStore, id: string) => {
      const file = [{ ...row(id, 'acme-chq', -20000), description: 'TRANSFER TO SAVINGS' }];
      const { importId } = await s.addTransactions(file, { accountId: 'acme-chq', format: 'csv', fileName: `${id}.csv` });
      expect(await autoTransfersAfterImport(s, 'acme-chq', importId, file, { ...ctx, roleOf: s === bookkeeper ? ctx.roleOf : () => 'owner' })).toEqual({ linked: 1, failed: 0, error: null });
      return { importId: importId!, sideId: (await root.spaceFor('acme').getTransaction(id))!.transferId! };
    };
    // The bookkeeper's own import: the side is in the business, where they can read it.
    const theirs = await importInto(bookkeeper, 'oct');
    expect(await root.spaceFor('acme').getTransaction(theirs.sideId)).toMatchObject({ accountId: 'acme-sav', amountCents: 20000 });
    // The owner's import, undone by the bookkeeper: its side goes with it.
    const owners = await importInto(store, 'nov');
    await bookkeeper.undoImport(owners.importId);
    expect([await root.spaceFor('acme').getTransaction('nov'), await root.spaceFor('acme').getTransaction(owners.sideId)]).toEqual([null, null]);
  });

  it('links no transfer between the user’s own money and a business they only keep the books for', async () => {
    const { root } = await setup({ transactions: [row('mine', 'chq', -50000)] });
    await root.spaceFor('beta').putTransaction(row('fee', 'beta-chq', 50000));
    await root.spaceFor('beta').putTransaction(row('refund', 'beta-chq', -800));
    await root.spaceFor('beta').putTransaction(row('back', 'beta-chq', 800));
    const store = merged(root, ['acme', 'beta'], { beta: 'editor' });
    const accountsById = new Map((await latest<Account[]>(store.watchAccounts)).map((a) => [a.id, a]));
    const categories = mergeCategories(await latest<Map<string, Category[]>>(store.watchCategoriesBySpace));
    const businesses = [{ id: 'acme' }, { id: 'beta' }];
    const mine = (await root.personal.getTransaction('mine'))!;
    const fee = (await root.spaceFor('beta').getTransaction('fee'))!;
    const refuse = 'Only one person’s money links as a transfer';
    await expect(linkPair(store, { out: mine, in: fee, days: 0 }, accountsById, categories, businesses, { shared: true })).rejects.toThrow(refuse);
    await expect(addOtherSide(store, mine, accountsById.get('beta-chq')!, accountsById, categories, businesses, { shared: true })).rejects.toThrow(refuse);
    expect([(await root.personal.getTransaction('mine'))?.transferId, (await root.spaceFor('beta').getTransaction('fee'))?.transferId]).toEqual([undefined, undefined]);
    // Inside the business, and between their own spaces, as before.
    const [refund, back] = await Promise.all([root.spaceFor('beta').getTransaction('refund'), root.spaceFor('beta').getTransaction('back')]);
    await linkPair(store, { out: refund!, in: back!, days: 0 }, accountsById, categories, businesses, { shared: true });
    expect((await root.spaceFor('beta').getTransaction('refund'))?.transferId).toBe('back');
    await linkPair(store, { out: mine, in: (await root.spaceFor('acme').getTransaction('sale'))!, days: 0 }, accountsById, categories, businesses, { shared: true });
    expect((await root.personal.getTransaction('mine'))?.transferId).toBe('sale');
  });

  it('deletes a side and puts it back with its other side, in another space, relinked as it was', async () => {
    const { root, store } = await setup({ transactions: [row('pay', 'chq', 5000, { transferId: 'sale', transferOwner: 'acme' })] });
    await root.spaceFor('acme').updateTransaction('sale', { transferId: 'pay', transferOwner: null, categoryId: 'transfer' });
    const categories = mergeCategories(await latest<Map<string, Category[]>>(store.watchCategoriesBySpace));
    const undo = await deleteTransaction(store, (await root.personal.getTransaction('pay'))!, categories, async () => true);
    expect(await root.personal.getTransaction('pay')).toBeNull();
    expect((await root.spaceFor('acme').getTransaction('sale'))?.transferId).toBeNull();
    await (undo as () => Promise<void>)();
    expect((await root.personal.getTransaction('pay'))?.transferId).toBe('sale');
    expect(await root.spaceFor('acme').getTransaction('sale')).toEqual(expect.objectContaining({ transferId: 'pay', transferOwner: null, categoryId: 'transfer' }));
  });

  it('frees a link left in another space when the account its other side was on is deleted', async () => {
    const { root, store } = await setup({ transactions: [row('pay', 'chq', 5000, { transferId: 'sale', transferOwner: 'acme' })] });
    await root.spaceFor('acme').updateTransaction('sale', { transferId: 'pay' });
    await store.deleteAccount('acme-chq');
    expect((await root.personal.getTransaction('pay'))?.transferId).toBeNull();
    // Nothing left to free.
    expect(await freeDanglingTransferLinks(store, [])).toBe(0);
  });
});

describe('memory store with spaces', () => {
  it('starts the demo with a business of its own, shared with a pretend accountant', async () => {
    const root = createMemoryRoot(() => buildDemoData(new Date('2026-10-20T12:00:00Z')), 'demo');
    await root.personal.ensureSetup('Demo');
    const profile = await latest(root.personal.watchProfile);
    expect(profile?.layout).toBe(2);
    const [business] = await latest<BusinessDoc[]>(root.sharing.watchBusinesses);
    expect(business).toEqual(expect.objectContaining({ id: 'demo-studio', ownerUid: 'demo', status: 'active', memberUids: ['demo', 'demo-accountant'] }));
    expect(business.members['demo-accountant'].role).toBe('viewer');
    const store = merged(root, ['demo-studio']);
    const rows = await latest<Transaction[]>((cb) => store.watchTransactions(RANGE, cb));
    const draws = rows.filter((t) => t.transferId && t.accountId === 'demo-studio-chq');
    expect(draws.length).toBeGreaterThan(0);
    // Each draw's personal side is in the user's own space, linked back, and says whose the other is.
    for (const d of draws) expect(rows.find((t) => t.id === d.transferId)).toEqual(expect.objectContaining({ accountId: 'demo-chq', transferId: d.id, transferOwner: 'demo-studio' }));
  });

  it('adds, renames and deletes a business; deleting moves its accounts back with their rows', async () => {
    const { root } = await setup();
    const id = await root.sharing.createBusiness('Gamma', businessSpaceCategories(defaultCategories()));
    let docs = await latest<BusinessDoc[]>(root.sharing.watchBusinesses);
    expect(docs.map((b) => [b.name, b.registrationCovers])).toEqual([
      ['Acme', 3],
      ['Beta', 3],
      ['Gamma', 3],
    ]);
    expect((await latest<Category[]>(root.spaceFor(id).watchCategories)).some((c) => c.id === 'biz-sales')).toBe(true);
    await root.sharing.updateBusiness(id, { name: 'Gamma Inc.', revenueBasis: 'invoices' });
    docs = await latest<BusinessDoc[]>(root.sharing.watchBusinesses);
    expect(docs.find((b) => b.id === id)).toEqual(expect.objectContaining({ name: 'Gamma Inc.', revenueBasis: 'invoices' }));
    await root.sharing.deleteBusiness('acme');
    docs = await latest<BusinessDoc[]>(root.sharing.watchBusinesses);
    expect(docs.map((b) => b.id)).toEqual(['beta', id]);
    expect((await latest<Account[]>(root.personal.watchAccounts)).map((a) => [a.id, a.businessId ?? null])).toEqual([
      ['chq', null],
      ['acme-chq', null],
    ]);
    expect(await root.personal.getTransaction('sale')).not.toBeNull();
  });

  it('moves an account, and each side of a transfer it splits says whose the other is', async () => {
    const { root } = await setup({
      accounts: [account('chq'), account('sav', { type: 'savings' })],
      transactions: [row('pay', 'chq', 5000, { transferId: 'out' }), row('out', 'sav', -5000, { transferId: 'pay' })],
    });
    await root.sharing.moveAccount('sav', null, 'beta');
    expect((await root.spaceFor('beta').getTransaction('out'))?.transferOwner).toBeNull();
    expect((await root.personal.getTransaction('pay'))?.transferOwner).toBe('beta');
  });

  it('moving an account to the user drops the old copies the migration left there of rows deleted since', async () => {
    const { root } = await setup({
      accounts: [account('chq'), account('acme-chq', { businessId: 'acme', name: 'old copy' })],
      transactions: [row('coffee', 'chq'), row('sale', 'acme-chq', 4000), row('dup', 'acme-chq')],
    });
    await root.personal.addTransactions([{ ...row('imported', 'acme-chq'), date: '2026-10-05' }], { accountId: 'acme-chq', format: 'csv', fileName: 'sep.csv' });
    await root.sharing.moveAccount('acme-chq', 'acme', null);
    expect((await latest<Account[]>(root.personal.watchAccounts)).map((a) => [a.id, a.name, a.businessId ?? null])).toEqual([
      ['chq', 'chq', null],
      ['acme-chq', 'acme-chq', null],
    ]);
    const mine = await latest<Transaction[]>((cb) => root.personal.watchTransactions(RANGE, cb));
    expect(mine.map((t) => [t.id, t.amountCents]).sort()).toEqual([
      ['coffee', -100],
      ['sale', 5000],
    ]);
    expect(await latest<ImportBatch[]>(root.personal.watchImports)).toEqual([]);
  });
});
