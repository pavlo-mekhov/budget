import { invoiceIsNewer, paymentIsNewer, planMigration, type Doc, type MigrationSnapshot } from '../migration-plan';
import { spaceReceiptFileOf, webhookTarget } from '../spaces';

const doc = (id: string, data: Record<string, unknown>): Doc => ({ id, data });
const row = (id: string, accountId: string, patch: Record<string, unknown> = {}) => doc(id, { accountId, date: '2026-10-01', amountCents: -100, description: id, categoryId: null, notes: '', source: 'csv', createdAt: 0, ...patch });

/** A user with two businesses: acme (chequing and a card) and beta (chequing), and their own chequing. */
function snapshot(patch: Partial<MigrationSnapshot> = {}): MigrationSnapshot {
  return {
    uid: 'u1',
    email: 'pat@example.com',
    profile: {
      displayName: 'Pat',
      ownNames: ['Pavlo P'],
      businesses: [
        { id: 'acme', name: 'Acme', revenueBasis: 'invoices', revenueBasisFrom: '2026-01-01', webhookSecretAt: 5 },
        { id: 'beta', name: 'Beta' },
      ],
      hst: { registered: true, method: 'regular' },
      dismissedPaymentChecks: ['acme:p1', 'beta:p2', 'gone:p3'],
      // A deleted business's entry is left behind, as nothing has written the list since.
      moneyBeforeApp: [
        { id: 'acme', putInBeforeCents: 250000, takenOutBeforeCents: 0 },
        { id: 'gone', putInBeforeCents: 100 },
      ],
    },
    accounts: [doc('chq', { name: 'Chequing', businessId: null }), doc('acme-chq', { name: 'Acme chq', businessId: 'acme' }), doc('acme-visa', { name: 'Acme visa', businessId: 'acme' }), doc('beta-chq', { name: 'Beta chq', businessId: 'beta' }), doc('old', { name: 'Deleted biz', businessId: 'gone' })],
    transactions: [
      row('coffee', 'chq'),
      row('lunch', 'chq', { businessId: 'acme', categoryId: 'biz-meals' }),
      row('sale', 'acme-chq', { amountCents: 5000, receiptId: 'r1' }),
      // Pay from acme into personal chequing, linked.
      row('draw', 'acme-chq', { amountCents: -3000, transferId: 'pay' }),
      row('pay', 'chq', { amountCents: 3000, transferId: 'draw', categoryId: 'owner-draw' }),
      // Acme paying its own card: both sides in acme.
      row('cc-out', 'acme-chq', { amountCents: -2000, transferId: 'cc-in' }),
      row('cc-in', 'acme-visa', { amountCents: 2000, transferId: 'cc-out' }),
      // Acme lending to beta.
      row('loan-out', 'acme-chq', { amountCents: -700, transferId: 'loan-in' }),
      row('loan-in', 'beta-chq', { amountCents: 700, transferId: 'loan-out' }),
      // On acme's card, filed to beta: reported, copied as it is.
      row('beta-thing', 'acme-visa', { businessId: 'beta' }),
      row('old-row', 'old'),
    ],
    imports: [doc('i1', { accountId: 'acme-chq', count: 1 }), doc('i2', { accountId: 'chq', count: 1 })],
    receipts: [
      doc('r1', { transactionId: 'sale', path: 'users/u1/receipts/r1', status: 'read' }),
      doc('r0', { transactionId: 'sale', path: 'users/u1/receipts/r0', status: 'failed' }),
      doc('r2', { transactionId: 'coffee', path: 'users/u1/receipts/r2', status: 'read' }),
    ],
    categories: [doc('groceries', { group: 'needs' }), doc('transfer', { group: 'transfer' }), doc('biz-sales', { group: 'business' })],
    rules: [doc('loblaws', { categoryId: 'groceries' }), doc('business--client', { categoryId: 'biz-sales' })],
    invoices: [doc('acme:inv1', { id: 'inv1', businessId: 'acme', updatedAt: 10 }), doc('acme:inv2', { id: 'inv2', businessId: 'acme', updatedAt: 10 }), doc('beta:inv1', { id: 'inv1', businessId: 'beta', updatedAt: 3 })],
    payments: [doc('acme:pay1', { id: 'pay1', businessId: 'acme' }), doc('beta:pay1', { id: 'pay1', businessId: 'beta' })],
    creditNotes: [doc('acme:cn1', { id: 'cn1', businessId: 'acme', updatedAt: 10 })],
    secrets: [doc('acme', { secret: 'a'.repeat(64), createdAt: 1 })],
    existing: {},
    now: 100,
    ...patch,
  };
}

const paths = (plan: ReturnType<typeof planMigration>, businessId: string | null, kind?: string) =>
  plan.writes.filter((w) => w.businessId === businessId && (!kind || w.kind === kind)).map((w) => w.path);

describe('planMigration', () => {
  it('makes a document per business, owned by the user, with their registration and its own dismissed checks', () => {
    const plan = planMigration(snapshot());
    expect(plan.businesses.map((b) => b.id)).toEqual(['acme', 'beta']);
    expect(plan.businesses[0].doc).toEqual({
      name: 'Acme',
      revenueBasis: 'invoices',
      revenueBasisFrom: '2026-01-01',
      webhookSecretAt: 5,
      putInBeforeCents: 250000,
      takenOutBeforeCents: 0,
      ownerUid: 'u1',
      ownerName: 'Pat',
      ownerNames: ['Pat', 'Pavlo P'],
      members: { u1: { role: 'owner', email: 'pat@example.com', name: 'Pat', since: 100, addedBy: 'u1' } },
      memberUids: ['u1'],
      hst: { registered: true, method: 'regular' },
      registrationCovers: 2,
      dismissedPaymentChecks: ['acme:p1'],
      createdAt: 100,
      migratedFrom: 'u1',
      schema: 1,
    });
    expect(plan.businesses[1].doc).not.toHaveProperty('revenueBasis');
    expect(plan.businesses[1].doc).not.toHaveProperty('putInBeforeCents');
  });

  it('moves each business’s accounts with their rows and imports, and leaves personal money where it is', () => {
    const plan = planMigration(snapshot());
    expect(paths(plan, 'acme', 'accounts')).toEqual(['businesses/acme/accounts/acme-chq', 'businesses/acme/accounts/acme-visa']);
    expect(paths(plan, 'acme', 'transactions').map((p) => p.split('/').pop())).toEqual(['sale', 'draw', 'cc-out', 'cc-in', 'loan-out', 'beta-thing']);
    expect(paths(plan, 'beta', 'transactions')).toEqual(['businesses/beta/transactions/loan-in']);
    expect(paths(plan, 'acme', 'imports')).toEqual(['businesses/acme/imports/i1']);
    // The account no longer says whose it is: its space does.
    expect(plan.writes.find((w) => w.path.endsWith('accounts/acme-chq'))?.data).toEqual({ name: 'Acme chq' });
    // A personal card's business lunch, and a deleted business's account, stay personal.
    expect(plan.writes.some((w) => /lunch|old-row|accounts\/old$|accounts\/chq$/.test(w.path))).toBe(false);
    expect(plan.counts.acme).toEqual(expect.objectContaining({ accounts: 2, transactions: 6, imports: 1, receipts: 2 }));
  });

  it('copies the receipts of moved rows with their path rewritten, and their files', () => {
    const plan = planMigration(snapshot());
    expect(plan.writes.filter((w) => w.kind === 'receipts').map((w) => [w.path, w.data.path])).toEqual([
      ['businesses/acme/receipts/r1', 'businesses/acme/receipts/r1'],
      ['businesses/acme/receipts/r0', 'businesses/acme/receipts/r0'],
    ]);
    expect(plan.files).toEqual([
      { from: 'users/u1/receipts/r1', to: 'businesses/acme/receipts/r1' },
      { from: 'users/u1/receipts/r0', to: 'businesses/acme/receipts/r0' },
    ]);
  });

  it('says on both sides of a pair it splits across spaces whose the other side is, and nothing on a pair it keeps together', () => {
    const plan = planMigration(snapshot());
    const data = (path: string) => plan.writes.find((w) => w.path === path)?.data;
    expect(data('businesses/acme/transactions/draw')?.transferOwner).toBeNull();
    expect(plan.writes.filter((w) => w.businessId === null)).toEqual([
      { path: 'users/u1/transactions/pay', data: { transferOwner: 'acme' }, merge: true, kind: 'transfers', businessId: null },
    ]);
    expect(data('businesses/acme/transactions/loan-out')?.transferOwner).toBe('beta');
    expect(data('businesses/beta/transactions/loan-in')?.transferOwner).toBe('acme');
    expect(data('businesses/acme/transactions/cc-out')).not.toHaveProperty('transferOwner');
  });

  it('reports a business account’s row filed to another business', () => {
    expect(planMigration(snapshot()).skipped).toEqual([{ transactionId: 'beta-thing', accountId: 'acme-visa', businessId: 'beta' }]);
  });

  it('copies the business and transfer categories, the rules pointing at them, and the invoice sync secret', () => {
    const plan = planMigration(snapshot());
    expect(paths(plan, 'acme', 'categories')).toEqual(['businesses/acme/categories/transfer', 'businesses/acme/categories/biz-sales']);
    expect(paths(plan, 'beta', 'rules')).toEqual(['businesses/beta/rules/business--client']);
    expect(plan.writes.filter((w) => w.kind === 'secrets').map((w) => w.path)).toEqual(['businesses/acme/secrets/webhook']);
  });

  it('copies invoices a space doesn’t have or has an older copy of, and payments it doesn’t have', () => {
    const fresh = planMigration(snapshot());
    expect(paths(fresh, 'acme', 'invoices')).toEqual(['businesses/acme/invoices/acme:inv1', 'businesses/acme/invoices/acme:inv2']);
    expect(paths(fresh, 'beta', 'payments')).toEqual(['businesses/beta/invoicePayments/beta:pay1']);
    const again = planMigration(
      snapshot({ existing: { acme: { invoices: { 'acme:inv1': 10, 'acme:inv2': 7 }, payments: { 'acme:pay1': null }, creditNotes: {} }, beta: { invoices: { 'beta:inv1': 4 }, payments: {}, creditNotes: {} } } })
    );
    expect(paths(again, 'acme', 'invoices')).toEqual(['businesses/acme/invoices/acme:inv2']);
    expect(paths(again, 'acme', 'payments')).toEqual([]);
    // The webhook stored a newer one in the space: the older one under the user doesn't overwrite it.
    expect(paths(again, 'beta', 'invoices')).toEqual([]);
    expect([invoiceIsNewer(undefined, 1), invoiceIsNewer(1, 2), invoiceIsNewer(2, 2), invoiceIsNewer(3, 2)]).toEqual([true, true, false, false]);
  });

  it('copies a payment by its last change, so a reversed one isn’t brought back and one recorded again goes over it', () => {
    const recorded = { id: 'pay1', businessId: 'acme', receivedAt: 5 };
    const reversed = { ...recorded, reversedAt: 8, reversalReason: 'deleted' };
    const plan = (user: Record<string, unknown>, space: unknown) =>
      paths(planMigration(snapshot({ payments: [doc('acme:pay1', user)], existing: { acme: { invoices: {}, payments: { 'acme:pay1': space }, creditNotes: {} } } })), 'acme', 'payments');
    // Reversed in the space since: the user's copy, still counted, doesn't overwrite it.
    expect(plan(recorded, 8)).toEqual([]);
    // Reversed under the user since: that goes over the space's counted copy.
    expect(plan(reversed, 5)).toEqual(['businesses/acme/invoicePayments/acme:pay1']);
    // Recorded again after it was reversed: the newer record wins.
    expect(plan({ ...recorded, receivedAt: 9 }, 8)).toEqual(['businesses/acme/invoicePayments/acme:pay1']);
    // The same copy: nothing.
    expect(plan(reversed, 8)).toEqual([]);
    expect(paymentIsNewer(undefined, {})).toBe(true);
    expect(paymentIsNewer(null, reversed)).toBe(false);
  });

  it('copies credit notes a space doesn’t have or has an older copy of', () => {
    expect(paths(planMigration(snapshot()), 'acme', 'credit notes')).toEqual(['businesses/acme/creditNotes/acme:cn1']);
    const plan = (stored: unknown) =>
      paths(planMigration(snapshot({ existing: { acme: { invoices: {}, payments: {}, creditNotes: { 'acme:cn1': stored } } } })), 'acme', 'credit notes');
    expect([plan(9), plan(10), plan(11)]).toEqual([['businesses/acme/creditNotes/acme:cn1'], [], []]);
    expect(paths(planMigration(snapshot()), 'beta', 'credit notes')).toEqual([]);
  });

  it('plans the same writes from the same data, so running it again is safe', () => {
    expect(planMigration(snapshot())).toEqual(planMigration(snapshot()));
  });

  it('plans nothing for a user with no businesses', () => {
    const plan = planMigration(snapshot({ profile: { displayName: 'Pat', businesses: [] } }));
    expect([plan.businesses, plan.writes, plan.files, plan.skipped]).toEqual([[], [], [], []]);
  });
});

describe('webhookTarget', () => {
  it('sends a business in its own space there, whatever ?u= says', () => {
    const space = { kind: 'space', businessId: 'b1', base: 'businesses/b1', secretPath: 'businesses/b1/secrets/webhook' };
    expect(webhookTarget(undefined, 'b1', 'active')).toEqual(space);
    // A URL made before the migration keeps working.
    expect(webhookTarget('u1', 'b1', 'active')).toEqual(space);
  });

  it('sends any other business to its owner’s, by ?u=, as before', () => {
    const user = { kind: 'user', uid: 'u1', businessId: 'b1', base: 'users/u1', secretPath: 'users/u1/webhookSecrets/b1', profilePath: 'users/u1' };
    for (const status of [undefined, 'migrating', 'rolledBack']) expect(webhookTarget('u1', 'b1', status)).toEqual(user);
  });

  it('refuses a URL without a business, or with a malformed one, as a bad request', () => {
    expect(webhookTarget('u1', undefined, undefined)).toEqual({ error: expect.stringContaining('?b=') });
    expect(webhookTarget('u1', 'b/1', 'active')).toEqual({ error: expect.any(String) });
    expect(webhookTarget(['u1'], 'b1', 'active')).toEqual({ error: expect.any(String) });
  });

  it('sends a rolled-back business without ?u= (a URL shown on layout 2) to the owner its document names', () => {
    const user = { kind: 'user', uid: 'u1', businessId: 'b1', base: 'users/u1', secretPath: 'users/u1/webhookSecrets/b1', profilePath: 'users/u1' };
    for (const status of ['migrating', 'rolledBack']) expect(webhookTarget(undefined, 'b1', status, 'u1')).toEqual(user);
    // ?u= still says whose, as before.
    expect(webhookTarget('u1', 'b1', 'rolledBack', 'u2')).toEqual(user);
  });

  it('refuses a business that isn’t in a space of its own, without ?u= or an owner, as it refuses a bad signature', () => {
    expect(webhookTarget(undefined, 'b1', undefined)).toEqual({ unauthorized: 'no such business' });
    expect(webhookTarget(undefined, 'b1', 'rolledBack')).toEqual({ unauthorized: 'no such business' });
    expect(webhookTarget(undefined, 'b1', 'rolledBack', 'not/a/uid')).toEqual({ unauthorized: 'no such business' });
  });
});

describe('spaceReceiptFileOf', () => {
  it('reads a receipt file’s space and ID from its path, the user’s own or a business’s', () => {
    expect(spaceReceiptFileOf('users/u1/receipts/r1')).toEqual({ base: 'users/u1', receiptId: 'r1' });
    expect(spaceReceiptFileOf('businesses/b1/receipts/r1')).toEqual({ base: 'businesses/b1', receiptId: 'r1' });
  });

  it('takes nothing else', () => {
    for (const name of ['users/u1/other/r1', 'businesses/b1/receipts/r1/x', 'teams/t1/receipts/r1', 'users/u 1/receipts/r1', 'businesses/b1/receipts/']) {
      expect(spaceReceiptFileOf(name)).toBeNull();
    }
  });
});
