/**
 * firestore.rules against the Firestore emulator (`npm run test:rules`). Documents are built with the app's
 * own defaults and MAX_* constants where it has them, so the rules and the app can't drift apart unnoticed.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';

import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestContext, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, deleteDoc, deleteField, doc, getDoc, getDocs, limit, orderBy, query, setDoc, updateDoc, where, writeBatch } from 'firebase/firestore';

import { DEFAULT_TARGETS, defaultCategories } from '@/lib/defaults';
import { randomId } from '@/lib/hash';
import { MAX_INVOICE_PAYMENT_IDS, MAX_NOT_INVOICE_MATCH } from '@/lib/invoice-match';
import { DEFAULT_RECEIPT_CATEGORIES, MAX_RECEIPT_CATEGORIES } from '@/lib/receipt-log';
import { MAX_SPLITS } from '@/lib/splits';
import {
  MAX_AUTO_TRANSFERS,
  MAX_BEFORE_APP_CENTS,
  MAX_BUSINESSES,
  MAX_DESCRIPTION_COLUMNS,
  MAX_DESCRIPTION_LENGTH,
  MAX_DISMISSED_CAPITAL_CHECKS,
  MAX_DISMISSED_PAYMENT_CHECKS,
  MAX_DISMISSED_RECURRING,
  MAX_FILE_NAME_LENGTH,
  MAX_IMPORT_SIGNATURE_LENGTH,
  MAX_NAME_LENGTH,
  MAX_NOT_TRANSFER_WITH,
  MAX_NOTES_LENGTH,
  MAX_OWN_NAMES,
  type Business,
  type Profile,
  type Split,
} from '@/lib/types';

let env: RulesTestEnvironment;
let db: ReturnType<RulesTestContext['firestore']>;

const UID = 'alice';
const OTHER = 'mallory';
const ID_128 = 'x'.repeat(128);

const path = (...parts: string[]) => ['users', UID, ...parts].join('/');

/** Writes `data` past the rules, as a document stored before them. */
async function seed(at: string, data: Record<string, unknown>) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), at), data);
  });
}

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-budget',
    firestore: { rules: readFileSync(resolve(__dirname, '../../firestore.rules'), 'utf8') },
  });
});

beforeEach(async () => {
  await env.clearFirestore();
  db = env.authenticatedContext(UID).firestore();
});

afterAll(async () => {
  await env.cleanup();
});

describe('owner-only access', () => {
  const collections = ['transactions', 'accounts', 'categories', 'rules', 'imports', 'receipts', 'receiptLog', 'invoices', 'invoicePayments', 'creditNotes', 'projects', 'timeEntries', 'projectCosts', 'receiptScans', 'scanBatches'];

  test.each(collections)('%s: nobody else reads or deletes', async (name) => {
    await seed(path(name, 'a'), { any: 1 });
    const other = env.authenticatedContext(OTHER).firestore();
    const anonymous = env.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(other, path(name, 'a'))));
    await assertFails(getDoc(doc(anonymous, path(name, 'a'))));
    await assertFails(deleteDoc(doc(other, path(name, 'a'))));
  });

  test('nobody else reads, writes or deletes the profile', async () => {
    await seed(path(), { displayName: 'Alice', createdAt: 1 });
    const other = env.authenticatedContext(OTHER).firestore();
    await assertFails(getDoc(doc(other, path())));
    await assertFails(setDoc(doc(other, path()), { displayName: 'Mallory' }, { merge: true }));
    await assertFails(deleteDoc(doc(other, path())));
    await assertSucceeds(getDoc(doc(db, path())));
  });

  test('nobody writes into another user’s collections, even a valid document', async () => {
    const other = env.authenticatedContext(OTHER).firestore();
    await assertFails(setDoc(doc(other, path('rules', 'r')), { pattern: 'LOBLAWS', categoryId: 'groceries', createdAt: 1 }));
    await assertFails(setDoc(doc(env.unauthenticatedContext().firestore(), path('rules', 'r')), { pattern: 'LOBLAWS', categoryId: 'groceries', createdAt: 1 }));
  });

  test('anything outside users/{uid} is refused, and so is users/{uid}/meta', async () => {
    await assertFails(setDoc(doc(db, 'anything/else'), { a: 1 }));
    await assertFails(getDoc(doc(db, path('meta', 'receiptReads'))));
    await assertFails(setDoc(doc(db, path('meta', 'receiptReads')), { count: 0 }));
  });

  // The connector's records (README, "Connector"): only its functions touch them, with the Admin SDK. Not even the
  // person a connection is theirs reads one: a token's hash, or a refresh token's, is the connector's business.
  test.each(['connectorClients', 'connectorRequests', 'connectorCodes', 'connectorGrants', 'connectorTokens'])('%s: closed to everyone', async (name) => {
    await seed(`${name}/x`, { uid: UID, clientId: 'mbc_x', scopes: ['budget.read'], expiresAt: Date.now() + 60_000 });
    await assertFails(getDoc(doc(db, `${name}/x`)));
    await assertFails(getDocs(query(collection(db, name), where('uid', '==', UID))));
    await assertFails(setDoc(doc(db, `${name}/y`), { uid: UID, scopes: ['budget.read'] }));
    await assertFails(deleteDoc(doc(db, `${name}/x`)));
    await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), `${name}/x`)));
  });
});

describe('profile', () => {
  const business = (i: number): Business => ({
    id: randomId(),
    name: 'B'.repeat(MAX_NAME_LENGTH),
    webhookSecretAt: Date.now(),
    revenueBasis: 'invoices',
    revenueBasisFrom: `${2020 + (i % 5)}-01-01`,
  });

  test('ensureSetup’s new profile is accepted', async () => {
    const profile: Profile = { displayName: 'Alice', monthlyIncomeCents: null, targets: DEFAULT_TARGETS, layout: 2, createdAt: Date.now() };
    await assertSucceeds(setDoc(doc(db, path()), profile));
  });

  test('says where the businesses live: 1 or 2, nothing else', async () => {
    await assertSucceeds(setDoc(doc(db, path()), { layout: 1 }, { merge: true }));
    await assertFails(setDoc(doc(db, path()), { layout: 3 }, { merge: true }));
    await assertFails(setDoc(doc(db, path()), { layout: '2' }, { merge: true }));
  });

  /** Every field at its largest, as the app writes them: Settings saves one at a time, with a merging write. */
  const largest: Required<Profile> = {
    displayName: 'A'.repeat(MAX_NAME_LENGTH),
    monthlyIncomeCents: 600000,
    targets: DEFAULT_TARGETS,
    ownNames: Array.from({ length: MAX_OWN_NAMES }, () => 'N'.repeat(MAX_NAME_LENGTH)),
    businesses: Array.from({ length: MAX_BUSINESSES }, (_, i) => business(i)),
    hst: { registered: true, method: 'quick', quickRate: 'services', period: 'quarterly', registeredFrom: '2025-07-01', itcSource: 'receipts' },
    taxSetAsidePercent: 25,
    taxSavingsAccountId: randomId(),
    dismissedRecurring: Array.from({ length: MAX_DISMISSED_RECURRING }, (_, i) => `${'M'.repeat(MAX_DESCRIPTION_LENGTH - 4)}${i}`),
    dismissedPaymentChecks: Array.from({ length: MAX_DISMISSED_PAYMENT_CHECKS }, (_, i) => `${ID_128}:${ID_128.slice(0, 120)}${i}`),
    dismissedCapitalChecks: Array.from({ length: MAX_DISMISSED_CAPITAL_CHECKS }, (_, i) => `${ID_128.slice(0, 120)}${i}`),
    receiptCategories: Array.from({ length: MAX_RECEIPT_CATEGORIES }, (_, i) => ({ ...DEFAULT_RECEIPT_CATEGORIES[0], id: `c-${i}`, label: 'L'.repeat(30) })),
    moneyBeforeApp: Array.from({ length: MAX_BUSINESSES }, () => ({ id: ID_128, putInBeforeCents: MAX_BEFORE_APP_CENTS, takenOutBeforeCents: MAX_BEFORE_APP_CENTS })),
    transferLinksCheckedAt: Date.now(),
    layout: 2,
    createdAt: Date.now(),
  };

  test.each(Object.keys(largest) as (keyof Profile)[])('%s at its largest is accepted, beside every other field at its largest', async (key) => {
    await seed(path(), largest);
    const { [key]: value } = largest;
    await assertSucceeds(setDoc(doc(db, path()), { [key]: value }, { merge: true }));
    await env.clearFirestore();
    await assertSucceeds(setDoc(doc(db, path()), { [key]: value }, { merge: true }));
  });

  test('Settings’ merging writes are accepted, even with no profile yet', async () => {
    await assertSucceeds(setDoc(doc(db, path()), { taxSetAsidePercent: 30 }, { merge: true }));
    await assertSucceeds(setDoc(doc(db, path()), { moneyBeforeApp: [{ id: 'acme', putInBeforeCents: 1250000, takenOutBeforeCents: 0 }] }, { merge: true }));
    await assertSucceeds(setDoc(doc(db, path()), { businesses: [business(0)] }, { merge: true }));
    await assertSucceeds(setDoc(doc(db, path()), { ownNames: ['Pavel Mekhov'] }, { merge: true }));
  });

  test('the fields sibling PRs add (itcSource, dismissedCapitalChecks, transferLinksCheckedAt) are accepted', async () => {
    await seed(path(), { displayName: 'Alice', createdAt: 1 });
    await assertSucceeds(setDoc(doc(db, path()), { hst: { registered: true, itcSource: 'receipts' } }, { merge: true }));
    await assertSucceeds(setDoc(doc(db, path()), { dismissedCapitalChecks: Array.from({ length: 500 }, () => ID_128) }, { merge: true }));
    await assertSucceeds(setDoc(doc(db, path()), { transferLinksCheckedAt: Date.now() }, { merge: true }));
    await assertFails(setDoc(doc(db, path()), { hst: { registered: true, itcSource: 'guess' } }, { merge: true }));
    await assertFails(setDoc(doc(db, path()), { dismissedCapitalChecks: Array.from({ length: 501 }, () => 't') }, { merge: true }));
    await assertFails(setDoc(doc(db, path()), { transferLinksCheckedAt: 'today' }, { merge: true }));
  });

  test('an older profile, with a business still holding gstRegistered, stays updatable', async () => {
    await seed(path(), {
      displayName: 'Alice',
      monthlyIncomeCents: 412345.5,
      targets: { needs: 50, wants: 30, savings: 20 },
      businesses: [{ id: 'acme', name: 'Acme', gstRegistered: true }],
      createdAt: 1700000000000,
    });
    await assertSucceeds(setDoc(doc(db, path()), { displayName: 'Alice M.' }, { merge: true }));
  });

  test.each([
    ['an unknown field', { notes: 'x' }],
    ['a name over MAX_NAME_LENGTH', { displayName: 'A'.repeat(MAX_NAME_LENGTH + 1) }],
    ['more than MAX_OWN_NAMES other names', { ownNames: Array.from({ length: MAX_OWN_NAMES + 1 }, () => 'N') }],
    ['other names longer than the cap allows', { ownNames: Array.from({ length: MAX_OWN_NAMES }, () => 'N'.repeat(MAX_NAME_LENGTH + 1)) }],
    ['a target that isn’t a number', { targets: { needs: '50', wants: 30, savings: 20 } }],
    ['an unknown target', { targets: { needs: 50, wants: 30, savings: 20, fun: 1 } }],
    ['more than MAX_BUSINESSES businesses', { businesses: Array.from({ length: MAX_BUSINESSES + 1 }, (_, i) => business(i)) }],
    ['a business with an unknown field', { businesses: [{ ...business(0), logo: 'x'.repeat(1000) }] }],
    ['a business with a long ID and name', { businesses: [{ ...business(0), id: ID_128, name: 'B'.repeat(MAX_NAME_LENGTH + 1) }] }],
    ['a business whose name isn’t a string', { businesses: [{ ...business(0), name: 1 }] }],
    ['a business with no ID', { businesses: [{ name: 'Acme' }] }],
    ['a business’s revenue basis mid-year', { businesses: [{ ...business(0), revenueBasisFrom: '2026-03-01' }] }],
    ['a business entry holding money put in before the app (it goes in moneyBeforeApp)', { businesses: [{ ...business(0), putInBeforeCents: 100 }] }],
    ['money put in before the app with a fraction of a cent', { moneyBeforeApp: [{ id: 'acme', putInBeforeCents: 100.5 }] }],
    ['money put in before the app over MAX_BEFORE_APP_CENTS', { moneyBeforeApp: [{ id: 'acme', putInBeforeCents: MAX_BEFORE_APP_CENTS + 1 }] }],
    ['money taken out before the app that’s negative', { moneyBeforeApp: [{ id: 'acme', takenOutBeforeCents: -100 }] }],
    ['money taken out before the app as text', { moneyBeforeApp: [{ id: 'acme', takenOutBeforeCents: '100' }] }],
    ['money before the app with no business ID', { moneyBeforeApp: [{ putInBeforeCents: 100 }] }],
    ['money before the app with an unknown field', { moneyBeforeApp: [{ id: 'acme', putInBeforeCents: 100, note: 'loan' }] }],
    ['money before the app for more than MAX_BUSINESSES businesses', { moneyBeforeApp: Array.from({ length: MAX_BUSINESSES + 1 }, (_, i) => ({ id: `b${i}`, putInBeforeCents: 1 })) }],
    ['too many dismissed merchants', { dismissedRecurring: Array.from({ length: MAX_DISMISSED_RECURRING + 1 }, () => 'X') }],
    ['dismissed merchants too long in all', { dismissedRecurring: ['X'.repeat(MAX_DISMISSED_RECURRING * MAX_DESCRIPTION_LENGTH + 1)] }],
    ['too many dismissed payment checks', { dismissedPaymentChecks: Array.from({ length: MAX_DISMISSED_PAYMENT_CHECKS + 1 }, () => 'a:b') }],
    ['an unknown GST/HST field', { hst: { registered: true, number: '123' } }],
    ['a tax set-aside over 100', { taxSetAsidePercent: 101 }],
    ['a receipt category with a long name', { receiptCategories: [{ id: 'food', label: 'F'.repeat(31), key: 'f' }] }],
  ])('%s is refused', async (_, patch) => {
    await seed(path(), { displayName: 'Alice', createdAt: 1 });
    await assertFails(setDoc(doc(db, path()), patch, { merge: true }));
  });
});

describe('transactions', () => {
  const imported = {
    accountId: 'acct1',
    date: '2026-10-03',
    amountCents: -4599,
    description: 'LOBLAWS #1234',
    categoryId: 'groceries',
    notes: '',
    source: 'csv',
    importId: 'imp1',
    createdAt: Date.now(),
  };

  test('an imported row, a manual one and a transfer’s other side are accepted', async () => {
    await assertSucceeds(setDoc(doc(db, path('transactions', 'csv-1')), imported));
    const { importId: _, ...manual } = imported;
    await assertSucceeds(setDoc(doc(db, path('transactions', 'manual-1')), { ...manual, source: 'manual', businessId: null, notes: 'Lunch' }));
    await assertSucceeds(setDoc(doc(db, path('transactions', 'xfer-1')), { ...imported, source: 'transfer', transferId: 'csv-1', categoryId: 'transfer' }));
  });

  test('a deleted row is put back whole, its other side linked back in the same write (restoreTransaction)', async () => {
    const row = { ...imported, notes: 'Lunch', transferId: 'other', categoryId: 'cc-payment', categoryBeforeTransfer: 'groceries', notTransferWith: ['x1'], statementRowId: 'pdf-1' };
    await seed(path('transactions', 'csv-2'), row);
    await seed(path('transactions', 'other'), { ...imported, transferId: 'csv-2', categoryId: 'cc-payment' });
    await assertSucceeds(deleteDoc(doc(db, path('transactions', 'csv-2'))));
    await assertSucceeds(updateDoc(doc(db, path('transactions', 'other')), { transferId: null, categoryId: null }));
    const batch = writeBatch(db);
    batch.set(doc(db, path('transactions', 'csv-2')), row);
    batch.update(doc(db, path('transactions', 'other')), { transferId: 'csv-2', categoryId: 'cc-payment' });
    await assertSucceeds(batch.commit());
  });

  test('an added transfer side can be marked as a statement’s row, handed to its import, and the mark cleared on undo', async () => {
    await assertSucceeds(setDoc(doc(db, path('transactions', 'xfer-2')), { ...imported, source: 'transfer', transferId: 'csv-1', categoryId: 'transfer' }));
    await assertSucceeds(updateDoc(doc(db, path('transactions', 'xfer-2')), { statementRowId: 'pdf-0123456789abcdef' }));
    // Its own import undone first (sidesTakenOver).
    await assertSucceeds(updateDoc(doc(db, path('transactions', 'xfer-2')), { importId: 'imp2' }));
    await assertSucceeds(updateDoc(doc(db, path('transactions', 'xfer-2')), { statementRowId: deleteField() }));
    await assertFails(updateDoc(doc(db, path('transactions', 'xfer-2')), { statementRowId: 'x'.repeat(129) }));
  });

  test('a row with every field at its largest is accepted, and then split into MAX_SPLITS parts', async () => {
    await assertSucceeds(
      setDoc(doc(db, path('transactions', 't1')), {
        ...imported,
        description: 'D'.repeat(MAX_DESCRIPTION_LENGTH),
        notes: 'N'.repeat(MAX_NOTES_LENGTH),
        notDuplicate: true,
        transferId: ID_128,
        categoryBeforeTransfer: ID_128,
        businessId: ID_128,
        receiptId: randomId(),
        notTransfer: false,
        notTransferWith: Array.from({ length: MAX_NOT_TRANSFER_WITH }, () => ID_128),
        noOtherSide: false,
        invoicePaymentIds: Array.from({ length: MAX_INVOICE_PAYMENT_IDS }, () => ID_128),
        invoiceIds: Array.from({ length: MAX_INVOICE_PAYMENT_IDS }, () => ID_128),
        notInvoicePayment: false,
        notInvoiceMatch: Array.from({ length: MAX_NOT_INVOICE_MATCH }, () => `invoice:${ID_128}`),
        projectId: ID_128,
      })
    );
    const splits: Split[] = Array.from({ length: MAX_SPLITS }, (_, i) => ({ amountCents: -100 - i, categoryId: ID_128, businessId: i % 2 ? null : ID_128 }));
    // As the editor saves a split: every field it shows, with the parts, the project changed too.
    await assertSucceeds(
      updateDoc(doc(db, path('transactions', 't1')), {
        description: 'E'.repeat(MAX_DESCRIPTION_LENGTH),
        amountCents: -4599,
        date: '2026-10-04',
        categoryId: null,
        notes: 'M'.repeat(MAX_NOTES_LENGTH),
        businessId: ID_128,
        projectId: 'p'.repeat(128),
        splits,
      })
    );
  });

  test('a field stored before the rules that they’d refuse today doesn’t block other changes, but can’t be rewritten', async () => {
    await seed(path('transactions', 'legacy'), { ...imported, notes: 'N'.repeat(MAX_NOTES_LENGTH + 1) });
    await assertSucceeds(updateDoc(doc(db, path('transactions', 'legacy')), { categoryId: 'dining' }));
    await assertFails(updateDoc(doc(db, path('transactions', 'legacy')), { notes: 'N'.repeat(MAX_NOTES_LENGTH + 2) }));
    await assertSucceeds(updateDoc(doc(db, path('transactions', 'legacy')), { notes: 'Shorter' }));
  });

  test('a row holding fields no longer written (learnedPayerNameId, postedDate) stays updatable', async () => {
    await seed(path('transactions', 'old'), { ...imported, learnedPayerNameId: 'name1', postedDate: '2026-10-04' });
    await assertSucceeds(updateDoc(doc(db, path('transactions', 'old')), { categoryId: 'dining', notes: 'Edited' }));
    await assertSucceeds(updateDoc(doc(db, path('transactions', 'old')), { learnedPayerNameId: null, invoicePaymentIds: [] }));
  });

  test('a row from before createdAt, source and notes stays updatable', async () => {
    await seed(path('transactions', 'oldest'), { accountId: 'acct1', date: '2025-01-02', amountCents: 100, description: 'X', categoryId: null });
    await assertSucceeds(updateDoc(doc(db, path('transactions', 'oldest')), { categoryId: 'income' }));
  });

  test('the readReceipt function’s receiptId and an undo’s cleared split are accepted', async () => {
    await seed(path('transactions', 't'), { ...imported, receiptId: randomId(), splits: [{ amountCents: -4599, categoryId: 'groceries' }] });
    await assertSucceeds(updateDoc(doc(db, path('transactions', 't')), { splits: [], categoryId: 'groceries' }));
  });

  test.each([
    ['an unknown field', { extra: 'x' }],
    ['a description over MAX_DESCRIPTION_LENGTH', { description: 'D'.repeat(MAX_DESCRIPTION_LENGTH + 1) }],
    ['notes over MAX_NOTES_LENGTH', { notes: 'N'.repeat(MAX_NOTES_LENGTH + 1) }],
    ['an unknown source', { source: 'plaid' }],
    ['a long ID', { categoryId: 'x'.repeat(129) }],
    ['an amount that isn’t a whole number of cents', { amountCents: 1.5 }],
    ['a bad date', { date: '2026-1-3' }],
    ['more than MAX_SPLITS parts', { splits: Array.from({ length: MAX_SPLITS + 1 }, () => ({ amountCents: 1, categoryId: null })) }],
    ['a part with an unknown field', { splits: [{ amountCents: 1, categoryId: null, memo: 'x' }] }],
    ['a part whose amount isn’t cents', { splits: [{ amountCents: '1', categoryId: null }] }],
    ['more than MAX_NOT_TRANSFER_WITH not-pairs', { notTransferWith: Array.from({ length: MAX_NOT_TRANSFER_WITH + 1 }, () => 'a') }],
    ['not-pairs too long in all', { notTransferWith: ['x'.repeat(MAX_NOT_TRANSFER_WITH * 128 + 1)] }],
    ['too many invoice payments', { invoicePaymentIds: Array.from({ length: MAX_INVOICE_PAYMENT_IDS + 1 }, () => 'p') }],
    ['too many not-invoice matches', { notInvoiceMatch: Array.from({ length: MAX_NOT_INVOICE_MATCH + 1 }, () => 'invoice:i') }],
    ['a flag that isn’t a boolean', { notTransfer: 'yes' }],
  ])('%s is refused', async (_, patch) => {
    await seed(path('transactions', 't'), imported);
    await assertFails(setDoc(doc(db, path('transactions', 't')), { ...imported, ...patch }));
    await assertFails(updateDoc(doc(db, path('transactions', 't')), patch));
  });

  test('a row missing its account, date, amount or description is refused', async () => {
    const { description: _, ...rest } = imported;
    await assertFails(setDoc(doc(db, path('transactions', 't')), rest));
  });
});

describe('accounts', () => {
  const account = {
    name: 'Everyday Chequing',
    institution: 'CIBC',
    type: 'chequing',
    currency: 'CAD',
    balanceCents: 123456,
    balanceUpdatedAt: null,
    businessId: null,
    createdAt: Date.now(),
  };
  /** An auto-transfer (AutoTransfer) as "Do this every time" saves it. */
  const autoTransfer = (i = 0) => ({ pattern: `TFSA CONTRIBUTION ${i}`, toAccountId: `tfsa${i}`, direction: 'out', createdAt: Date.now() });
  /** MAX_AUTO_TRANSFERS of them, each at its largest. */
  const largestAutoTransfers = Array.from({ length: MAX_AUTO_TRANSFERS }, (_, i) => ({
    ...autoTransfer(i),
    pattern: 'P'.repeat(MAX_DESCRIPTION_LENGTH),
    toAccountId: ID_128,
    direction: i % 2 ? 'in' : 'out',
  }));

  test('a new account is accepted, and one with every field at its largest', async () => {
    await assertSucceeds(setDoc(doc(db, path('accounts', 'a')), account));
    await assertSucceeds(
      setDoc(doc(db, path('accounts', 'b')), {
        ...account,
        name: 'N'.repeat(MAX_NAME_LENGTH),
        institution: 'I'.repeat(MAX_NAME_LENGTH),
        businessId: ID_128,
        balanceUpdatedAt: Date.now(),
        accountNumberLast4: '1234',
        balanceAnchor: { cents: 100, date: '2026-10-31', source: 'pdf' },
        autoTransfers: largestAutoTransfers,
        importProfile: {
          signature: 'S'.repeat(MAX_IMPORT_SIGNATURE_LENGTH),
          mapping: {
            hasHeader: true,
            dateColumn: 0,
            dateFormat: 'MDY',
            descriptionColumns: Array.from({ length: MAX_DESCRIPTION_COLUMNS }, (_, i) => i + 100),
            amountMode: 'split',
            amountColumn: -1,
            debitColumn: 2,
            creditColumn: 3,
            invertAmounts: false,
          },
        },
      })
    );
  });

  test('an import’s patch and its undo (unsetting fields) are accepted', async () => {
    await seed(path('accounts', 'a'), account);
    await assertSucceeds(
      updateDoc(doc(db, path('accounts', 'a')), { accountNumberLast4: '9876', balanceAnchor: { cents: 5000, date: '2026-10-31', source: 'ofx' } })
    );
    await assertSucceeds(updateDoc(doc(db, path('accounts', 'a')), { accountNumberLast4: deleteField(), balanceAnchor: deleteField(), balanceCents: 1 }));
  });

  test('auto-transfers are accepted up to MAX_AUTO_TRANSFERS, at their largest, and can be removed', async () => {
    await seed(path('accounts', 'a'), account);
    await assertSucceeds(updateDoc(doc(db, path('accounts', 'a')), { autoTransfers: [autoTransfer()] }));
    await assertSucceeds(
      updateDoc(doc(db, path('accounts', 'a')), { autoTransfers: largestAutoTransfers, name: 'N'.repeat(MAX_NAME_LENGTH), businessId: ID_128 })
    );
    await assertSucceeds(updateDoc(doc(db, path('accounts', 'a')), { autoTransfers: [] }));
    await assertSucceeds(setDoc(doc(db, path('accounts', 'b')), { ...account, autoTransfers: [autoTransfer()] }));
  });

  test.each([
    ['too many auto-transfers', Array.from({ length: MAX_AUTO_TRANSFERS + 1 }, (_, i) => autoTransfer(i))],
    ['an auto-transfer that isn’t a list', autoTransfer()],
    ['an auto-transfer with an unknown field', [{ ...autoTransfer(), amountCents: 50000 }]],
    ['an auto-transfer missing its target', [{ pattern: 'TFSA', direction: 'out', createdAt: 1 }]],
    ['an auto-transfer with a pattern that isn’t text', [{ ...autoTransfer(), pattern: ['TFSA'] }]],
    ['an auto-transfer with a target that isn’t text', [{ ...autoTransfer(), toAccountId: 7 }]],
    ['an auto-transfer with a long pattern', [{ ...autoTransfer(), pattern: 'P'.repeat(MAX_DESCRIPTION_LENGTH + 1) }]],
    ['an auto-transfer with a long target ID', [{ ...autoTransfer(), toAccountId: `${ID_128}x` }]],
    ['an auto-transfer with an unknown direction', [{ ...autoTransfer(), direction: 'both' }]],
    ['an auto-transfer with a fractional time', [{ ...autoTransfer(), createdAt: 1.5 }]],
    ['a bad auto-transfer past the first', [autoTransfer(0), autoTransfer(1), { ...autoTransfer(2), direction: 'sideways' }]],
    ['a bad auto-transfer in the last place', [...Array.from({ length: MAX_AUTO_TRANSFERS - 1 }, (_, i) => autoTransfer(i)), { ...autoTransfer(MAX_AUTO_TRANSFERS), note: 'x' }]],
  ])('%s is refused', async (_, autoTransfers) => {
    await seed(path('accounts', 'a'), account);
    await assertFails(setDoc(doc(db, path('accounts', 'b')), { ...account, autoTransfers }));
    await assertFails(updateDoc(doc(db, path('accounts', 'a')), { autoTransfers }));
  });

  test('an older account, missing fields added since, stays updatable', async () => {
    await seed(path('accounts', 'old'), { name: 'Visa', institution: 'TD', type: 'credit', balanceCents: 10.5, balanceUpdatedAt: null, createdAt: 1 });
    await assertSucceeds(updateDoc(doc(db, path('accounts', 'old')), { name: 'TD Visa' }));
  });

  test('a new account missing a field is refused', async () => {
    const { currency: _, ...rest } = account;
    await assertFails(setDoc(doc(db, path('accounts', 'a')), rest));
  });

  test.each([
    ['an unknown field', { color: 'red' }],
    ['a long name', { name: 'N'.repeat(MAX_NAME_LENGTH + 1) }],
    ['a long institution', { institution: 'I'.repeat(MAX_NAME_LENGTH + 1) }],
    ['an unknown type', { type: 'crypto' }],
    ['an unknown currency', { currency: 'EUR' }],
    ['a long account number', { accountNumberLast4: '12345' }],
    ['a balance anchor with an unknown field', { balanceAnchor: { cents: 1, date: '2026-10-31', source: 'pdf', note: 'x' } }],
    ['a CSV balance anchor', { balanceAnchor: { cents: 1, date: '2026-10-31', source: 'csv' } }],
    ['a long CSV signature', { importProfile: { signature: 'S'.repeat(MAX_IMPORT_SIGNATURE_LENGTH + 1), mapping: {} } }],
    ['an import profile with an unknown field', { importProfile: { signature: 's', mapping: {}, extra: 1 } }],
    ['a CSV mapping with an unknown field', { importProfile: { signature: 's', mapping: { notes: 'x' } } }],
    ['too many description columns', { importProfile: { signature: 's', mapping: { descriptionColumns: Array.from({ length: MAX_DESCRIPTION_COLUMNS + 1 }, () => 1) } } }],
  ])('%s is refused', async (_, patch) => {
    await seed(path('accounts', 'a'), account);
    await assertFails(setDoc(doc(db, path('accounts', 'b')), { ...account, ...patch }));
    await assertFails(updateDoc(doc(db, path('accounts', 'a')), patch));
  });
});

describe('categories', () => {
  test('every default category is accepted, as ensureSetup writes it', async () => {
    for (const { id, ...data } of defaultCategories()) await assertSucceeds(setDoc(doc(db, path('categories', id)), data));
  });

  test('the editors’ merging saves are accepted, on an older category too', async () => {
    await seed(path('categories', 'dining'), { name: 'Dining', group: 'wants', monthlyLimitCents: null, order: 3 });
    await assertSucceeds(setDoc(doc(db, path('categories', 'dining')), { name: 'Dining out', group: 'wants', monthlyLimitCents: 30000, order: 3 }, { merge: true }));
    await assertSucceeds(
      setDoc(doc(db, path('categories', 'biz-meals')), { name: 'Meals', group: 'business', monthlyLimitCents: null, order: 40, t2125: { line: '8523', kind: 'expense', deductiblePercent: 50 }, hst: 'taxable' })
    );
  });

  test.each([
    ['an unknown field', { icon: 'x' }],
    ['a long name', { name: 'N'.repeat(MAX_NAME_LENGTH + 1) }],
    ['an unknown group', { group: 'fun' }],
    ['an unknown GST/HST treatment', { hst: 'zero' }],
    ['a T2125 line with an unknown field', { t2125: { line: '8810', kind: 'expense', note: 'x' } }],
    ['a long T2125 line', { t2125: { line: '8'.repeat(11), kind: 'expense' } }],
    ['an unknown T2125 kind', { t2125: { line: '8810', kind: 'other' } }],
  ])('%s is refused', async (_, patch) => {
    await assertFails(setDoc(doc(db, path('categories', 'c')), { name: 'C', group: 'needs', monthlyLimitCents: null, order: 1, ...patch }));
  });

  test('a new category without a name or group is refused', async () => {
    await assertFails(setDoc(doc(db, path('categories', 'c')), { monthlyLimitCents: 100 }, { merge: true }));
  });
});

describe('learned rules', () => {
  test('a rule as saveRule writes it is accepted', async () => {
    await assertSucceeds(setDoc(doc(db, path('rules', 'loblaws')), { pattern: 'P'.repeat(MAX_DESCRIPTION_LENGTH), categoryId: 'groceries', createdAt: Date.now() }));
  });

  test.each([
    ['an unknown field', { side: 'business' }],
    ['a long pattern', { pattern: 'P'.repeat(MAX_DESCRIPTION_LENGTH + 1) }],
    ['no category', { categoryId: null }],
  ])('%s is refused', async (_, patch) => {
    await assertFails(setDoc(doc(db, path('rules', 'r')), { pattern: 'LOBLAWS', categoryId: 'groceries', createdAt: 1, ...patch }));
  });
});

describe('imports', () => {
  const record = {
    accountId: 'acct1',
    format: 'pdf',
    fileName: 'F'.repeat(MAX_FILE_NAME_LENGTH),
    count: 12,
    from: '2026-10-01',
    to: '2026-10-31',
    createdAt: Date.now(),
    accountChange: {
      before: { balanceCents: 100, balanceUpdatedAt: null, balanceAnchor: null, accountNumberLast4: null },
      after: { balanceCents: 200, balanceUpdatedAt: Date.now(), balanceAnchor: { cents: 200, date: '2026-10-31', source: 'pdf' }, accountNumberLast4: '1234' },
    },
    statementBalance: { cents: 200, date: '2026-10-31', openingCents: 100 },
  };

  test('an import record is accepted, and can’t be changed afterwards', async () => {
    await assertSucceeds(setDoc(doc(db, path('imports', 'i')), record));
    await assertFails(updateDoc(doc(db, path('imports', 'i')), { count: 13 }));
    await assertSucceeds(deleteDoc(doc(db, path('imports', 'i'))));
  });

  test('an import that paired added transfer sides keeps their marks, for undo to clear', async () => {
    const statementRows = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`xfer-${i}`, `pdf-${i}`]));
    await assertSucceeds(setDoc(doc(db, path('imports', 'i')), { ...record, statementRows }));
    await assertFails(setDoc(doc(db, path('imports', 'j')), { ...record, statementRows: { ...statementRows, 'xfer-extra': 'pdf-extra' } }));
    await assertFails(setDoc(doc(db, path('imports', 'k')), { ...record, statementRows: ['xfer-1'] }));
  });

  test.each([
    ['an unknown field', { extra: 1 }],
    ['a long file name', { fileName: 'F'.repeat(MAX_FILE_NAME_LENGTH + 1) }],
    ['an unknown format', { format: 'qif' }],
    ['a range that isn’t dates', { from: 'x'.repeat(1000) }],
    ['an account change with a bad anchor', { accountChange: { before: {}, after: { balanceAnchor: { cents: 1, date: '2026-10-31', source: 'pdf', x: 1 } } } }],
  ])('%s is refused', async (_, patch) => {
    await assertFails(setDoc(doc(db, path('imports', 'i')), { ...record, ...patch }));
  });
});

describe('projects', () => {
  const project = { name: 'Kitchen', businessId: 'studio', categoryId: 'materials', hourlyRateCents: 8000, archived: false, createdAt: Date.now() };
  const entry = { projectId: 'p1', start: 1_700_000_000_000, end: null, note: '', assign: null, createdAt: Date.now() };
  const cost = { projectId: 'p1', date: '2026-11-03', cents: 2500, description: 'Screws', assign: { businessId: null, categoryId: 'groceries' }, createdAt: Date.now() };

  test('a project, a running clock and its stop, and a typed-in cost are accepted', async () => {
    await assertSucceeds(setDoc(doc(db, path('projects', 'p1')), project));
    await assertSucceeds(setDoc(doc(db, path('projects', 'p2')), { ...project, businessId: null, categoryId: null, hourlyRateCents: null }));
    await assertSucceeds(setDoc(doc(db, path('timeEntries', 'e1')), entry));
    await assertSucceeds(setDoc(doc(db, path('timeEntries', 'e1')), { ...entry, end: entry.start + 3_600_000 }));
    await assertSucceeds(setDoc(doc(db, path('projectCosts', 'c1')), cost));
  });

  test.each([
    ['a project with no name', 'projects', { ...project, name: '' }],
    ['a project with a long name', 'projects', { ...project, name: 'x'.repeat(101) }],
    ['a project with a fractional rate', 'projects', { ...project, hourlyRateCents: 12.5 }],
    ['a project with an unknown field', 'projects', { ...project, color: 'red' }],
    ['a clock that ends before it starts', 'timeEntries', { ...entry, end: entry.start - 1 }],
    ['a clock with no project', 'timeEntries', { ...entry, projectId: '' }],
    ['a clock with a bad assignment', 'timeEntries', { ...entry, assign: { businessId: 'studio', extra: 1 } }],
    ['a clock with a long note', 'timeEntries', { ...entry, note: 'x'.repeat(501) }],
    ['a cost of nothing', 'projectCosts', { ...cost, cents: 0 }],
    ['a cost on no day', 'projectCosts', { ...cost, date: 'Nov 3' }],
    ['a cost with an assignment that isn’t a map', 'projectCosts', { ...cost, assign: 'studio' }],
  ])('%s is refused', async (_, name, data) => {
    await assertFails(setDoc(doc(db, path(name, 'x')), data));
  });

  test('a bank row can be tagged with a project, and the tag taken off', async () => {
    const row = { accountId: 'acct1', date: '2026-10-03', amountCents: -4599, description: 'LUMBER', categoryId: null, notes: '', source: 'csv', createdAt: Date.now() };
    await seed(path('transactions', 't1'), row);
    await assertSucceeds(updateDoc(doc(db, path('transactions', 't1')), { projectId: 'p1' }));
    await assertSucceeds(updateDoc(doc(db, path('transactions', 't1')), { projectId: null }));
    await assertFails(updateDoc(doc(db, path('transactions', 't1')), { projectId: 7 }));
  });
});

describe('receipt log', () => {
  const entry = { year: 2026, categoryId: 'food', cents: 1234, createdAt: Date.now() };

  test('an entry is accepted, and its edit', async () => {
    await assertSucceeds(setDoc(doc(db, path('receiptLog', 'e')), entry));
    await assertSucceeds(updateDoc(doc(db, path('receiptLog', 'e')), { cents: 999, categoryId: 'fuel' }));
  });

  test('an entry may say which business it’s for, and be taken off it', async () => {
    await assertSucceeds(setDoc(doc(db, path('receiptLog', 'b')), { ...entry, businessId: 'studio' }));
    await assertSucceeds(updateDoc(doc(db, path('receiptLog', 'b')), { businessId: deleteField() }));
    await assertSucceeds(updateDoc(doc(db, path('receiptLog', 'b')), { businessId: null }));
  });

  test.each([
    ['an unknown field', { memo: 'x' }],
    ['a zero amount', { cents: 0 }],
    ['a year out of range', { year: 1800 }],
    ['a bad category ID', { categoryId: 'Food!' }],
    ['a business that isn’t an ID', { businessId: 7 }],
    ['an empty business', { businessId: '' }],
    ['a month out of range', { month: 13 }],
    ['a note too long', { note: 'x'.repeat(201) }],
    ['a scan that isn’t a file hash', { scanId: 'abc' }],
    ['a receipt with an unknown field', { receipt: { vendorName: 'x', memo: 'y' } }],
    ['a receipt with a bad date', { receipt: { date: 'March 14' } }],
    ['a receipt with a fractional amount', { receipt: { totalCents: 45.2 } }],
    ['a receipt paid some other way', { receipt: { paymentMethod: 'barter' } }],
    ['a receipt of another kind', { receipt: { kind: 'exchange' } }],
    ['a refund’s original dated wrong', { cents: -1498, receipt: { kind: 'refund', originalDate: '26/10/2026' } }],
    ['a purchase that says it refunds a sale', { refundOf: 'sale' }],
    ['a refund of something that isn’t an ID', { cents: -1498, refundOf: 7 }],
    ['linked scans that aren’t a list', { scanId: 'a'.repeat(64), linkedScanIds: 'b'.repeat(64) }],
    ['an empty list of linked scans', { linkedScanIds: [] }],
    ['more than 20 linked scans', { linkedScanIds: Array.from({ length: 21 }, (_, i) => String(i).padStart(64, '0')) }],
  ])('%s is refused', async (_, patch) => {
    await assertFails(setDoc(doc(db, path('receiptLog', 'e')), { ...entry, ...patch }));
  });

  test('an entry can have a month and a note, and a confirmed scan’s details', async () => {
    const scanned = {
      date: '2026-03-14', vendorName: 'Lakeshore Building Supply', vendorAddress: null, description: 'lumber', subtotalCents: 4000,
      taxCents: 520, otherTaxCents: null, tipCents: null, totalCents: 4520, redeemedCents: 262, gstNumber: '123456789 RT0001', recipientName: null,
      paymentMethod: 'card', cardType: 'Visa', cardLast4: '4242', currency: 'CAD',
    };
    await assertSucceeds(setDoc(doc(db, path('receiptLog', 'm')), { ...entry, month: 3, note: 'Lumber for the deck' }));
    await assertSucceeds(updateDoc(doc(db, path('receiptLog', 'm')), { scanId: 'a'.repeat(64), receipt: scanned, cents: 4520 }));
    await assertSucceeds(updateDoc(doc(db, path('receiptLog', 'm')), { scanId: null, receipt: null }));
  });

  test('a receipt of several files names its other scans', async () => {
    await assertSucceeds(setDoc(doc(db, path('receiptLog', 'k')), { ...entry, scanId: 'a'.repeat(64), linkedScanIds: ['b'.repeat(64), 'c'.repeat(64)] }));
    await assertSucceeds(updateDoc(doc(db, path('receiptLog', 'k')), { linkedScanIds: deleteField() }));
  });

  test('a refund is a negative amount, and may name the sale it refunds', async () => {
    const refund = {
      kind: 'refund', date: '2026-11-03', vendorName: 'RONA Inc.', subtotalCents: -1326, taxCents: -172, totalCents: -1498,
      documentNumber: null, originalReference: 'Orig Str 82641 Trx 28', originalDate: '2026-10-26',
    };
    await assertSucceeds(setDoc(doc(db, path('receiptLog', 'r')), { ...entry, cents: -1498, month: 11 }));
    await assertSucceeds(updateDoc(doc(db, path('receiptLog', 'r')), { scanId: 'a'.repeat(64), receipt: refund, refundOf: 'sale' }));
    // Made a purchase again, it can't still refund a sale.
    await assertFails(updateDoc(doc(db, path('receiptLog', 'r')), { cents: 1498 }));
    await assertSucceeds(updateDoc(doc(db, path('receiptLog', 'r')), { cents: 1498, refundOf: deleteField() }));
  });
});

describe('receipt scans', () => {
  const ID = 'a'.repeat(64);
  const scan = (id = ID) => ({ fileName: 'IMG_0001.jpg', path: `users/${UID}/receiptScans/${id}`, contentType: 'image/jpeg', bytes: 250_000, status: 'uploaded', review: 'needs_review', createdAt: Date.now() });

  test('a receipt reader creates an uploaded scan, filed under a month and category', async () => {
    await seed(`receiptReaders/${UID}`, {});
    await assertSucceeds(setDoc(doc(db, path('receiptScans', ID)), { ...scan(), hint: { year: 2026, month: 3, categoryId: 'gas' } }));
  });

  test('without a receiptReaders document, nobody can create one', async () => {
    await assertFails(setDoc(doc(db, path('receiptScans', ID)), scan()));
  });

  test.each([
    ['an ID that isn’t a file hash', { }, 'abc'],
    ['another user’s path', { path: `users/${OTHER}/receiptScans/${ID}` }, ID],
    ['another file type', { contentType: 'image/heic' }, ID],
    ['a file over 10 MB', { bytes: 10 * 1024 * 1024 }, ID],
    ['a reading already in it', { status: 'read', extracted: { totalCents: 1 } }, ID],
    ['already confirmed', { review: 'confirmed' }, ID],
    ['a month out of range', { hint: { year: 2026, month: 0, categoryId: null } }, ID],
  ])('%s is refused', async (_, patch, id) => {
    await seed(`receiptReaders/${UID}`, {});
    await assertFails(setDoc(doc(db, path('receiptScans', id)), { ...scan(id), path: `users/${UID}/receiptScans/${id}`, ...patch }));
  });

  test('the app confirms or unpairs a scan and refiles it, but can’t write a reading', async () => {
    await seed(path('receiptScans', ID), { ...scan(), status: 'read', extracted: { totalCents: 4520 }, flags: [], calls: [], costMicros: 540 });
    await assertSucceeds(updateDoc(doc(db, path('receiptScans', ID)), { review: 'confirmed', entryId: 'entry1' }));
    await assertSucceeds(updateDoc(doc(db, path('receiptScans', ID)), { review: 'needs_review', entryId: null, hint: { year: 2026, month: 4, categoryId: null } }));
    await assertFails(updateDoc(doc(db, path('receiptScans', ID)), { extracted: { totalCents: 1 } }));
    await assertFails(updateDoc(doc(db, path('receiptScans', ID)), { status: 'uploaded' }));
    await assertFails(updateDoc(doc(db, path('receiptScans', ID)), { costMicros: 0 }));
    await assertFails(updateDoc(doc(db, path('receiptScans', ID)), { review: 'approved' }));
  });

  test('the app turns a sideways scan a quarter at a time, and no other way', async () => {
    await seed(path('receiptScans', ID), { ...scan(), status: 'read', rotation: 90 });
    await assertSucceeds(updateDoc(doc(db, path('receiptScans', ID)), { rotation: 180 }));
    await assertSucceeds(updateDoc(doc(db, path('receiptScans', ID)), { rotation: 0 }));
    await assertFails(updateDoc(doc(db, path('receiptScans', ID)), { rotation: 45 }));
    await assertFails(updateDoc(doc(db, path('receiptScans', ID)), { rotation: '90' }));
    // Kept as it is, whatever's wrong with the photo.
    await assertSucceeds(updateDoc(doc(db, path('receiptScans', ID)), { kept: true }));
    await assertFails(updateDoc(doc(db, path('receiptScans', ID)), { kept: 'yes' }));
  });

  test('scan batches are read-only to their owner', async () => {
    await seed(path('scanBatches', 'msgbatch_1'), { uid: UID, done: false });
    await assertSucceeds(getDoc(doc(db, path('scanBatches', 'msgbatch_1'))));
    await assertFails(setDoc(doc(db, path('scanBatches', 'msgbatch_2')), { uid: UID, done: false }));
    await assertFails(updateDoc(doc(db, path('scanBatches', 'msgbatch_1')), { done: true }));
  });
});

describe('receipts', () => {
  const receipt = (id: string) => ({ transactionId: 'csv-1', path: `users/${UID}/receipts/${id}`, contentType: 'image/jpeg', status: 'pending', createdAt: Date.now() });

  test('a pending receipt is accepted; the app can’t change it afterwards', async () => {
    await assertSucceeds(setDoc(doc(db, path('receipts', 'r1')), receipt('r1')));
    await assertFails(updateDoc(doc(db, path('receipts', 'r1')), { status: 'pending' }));
  });

  test.each([
    ['another file’s path', { path: `users/${UID}/receipts/other` }],
    ['a status other than pending', { status: 'read' }],
    ['an unknown field', { result: {} }],
    ['an unknown file type', { contentType: 'text/html' }],
    ['a long transaction ID', { transactionId: 'x'.repeat(129) }],
  ])('%s is refused', async (_, patch) => {
    await assertFails(setDoc(doc(db, path('receipts', 'r1')), { ...receipt('r1'), ...patch }));
  });
});

describe('invoice sync', () => {
  test('credit notes are read-only', async () => {
    await seed(path('creditNotes', 'acme:cn1'), { id: 'cn1', businessId: 'acme' });
    await assertSucceeds(getDoc(doc(db, path('creditNotes', 'acme:cn1'))));
    await assertFails(setDoc(doc(db, path('creditNotes', 'acme:cn2')), { id: 'cn2', businessId: 'acme' }));
    await assertFails(updateDoc(doc(db, path('creditNotes', 'acme:cn1')), { status: 'void' }));
    await assertFails(deleteDoc(doc(db, path('creditNotes', 'acme:cn1'))));
  });

  test('invoices and payments are read-only', async () => {
    await seed(path('invoices', 'acme:1'), { id: '1', businessId: 'acme' });
    await seed(path('invoicePayments', 'acme:p1'), { id: 'p1', businessId: 'acme' });
    await assertSucceeds(getDoc(doc(db, path('invoices', 'acme:1'))));
    await assertSucceeds(getDoc(doc(db, path('invoicePayments', 'acme:p1'))));
    await assertFails(setDoc(doc(db, path('invoices', 'acme:2')), { id: '2', businessId: 'acme' }));
    await assertFails(updateDoc(doc(db, path('invoices', 'acme:1')), { status: 'paid' }));
    await assertFails(deleteDoc(doc(db, path('invoices', 'acme:1'))));
    await assertFails(setDoc(doc(db, path('invoicePayments', 'acme:p2')), { id: 'p2' }));
    await assertFails(deleteDoc(doc(db, path('invoicePayments', 'acme:p1'))));
  });

  test('a webhook secret is write-only', async () => {
    const secret = { secret: 'a'.repeat(64), createdAt: Date.now() };
    await assertSucceeds(setDoc(doc(db, path('webhookSecrets', 'acme')), secret));
    await assertSucceeds(setDoc(doc(db, path('webhookSecrets', 'acme')), { ...secret, secret: 'b'.repeat(64) }));
    await assertFails(getDoc(doc(db, path('webhookSecrets', 'acme'))));
    await assertSucceeds(deleteDoc(doc(db, path('webhookSecrets', 'acme'))));
  });

  test.each([
    ['a secret that isn’t 64 hex digits', { secret: 'A'.repeat(64), createdAt: 1 }],
    ['an unknown field', { secret: 'a'.repeat(64), createdAt: 1, note: 'x' }],
    ['no createdAt', { secret: 'a'.repeat(64) }],
  ])('%s is refused', async (_, data) => {
    await assertFails(setDoc(doc(db, path('webhookSecrets', 'acme')), data));
  });
});

describe('receiptReaders', () => {
  test('a user sees only whether their own exists, and writes none', async () => {
    await seed(`receiptReaders/${OTHER}`, {});
    await assertSucceeds(getDoc(doc(db, `receiptReaders/${UID}`)));
    await assertFails(getDoc(doc(db, `receiptReaders/${OTHER}`)));
    await assertFails(setDoc(doc(db, `receiptReaders/${UID}`), {}));
  });
});

// ---- Connected apps (the connector, README "Connector") ----
// The connector signs in as the person, with a custom token naming the connection (connector) and its scopes
// (connectorScopes). The rules are its backstop: it reads what the person reads, writes their transactions only as its
// scopes allow, and writes nothing else, whatever its own code does.
describe('connected apps', () => {
  const READ = ['budget.read'];
  const WRITE = ['budget.read', 'budget.write'];
  const DELETE = ['budget.read', 'budget.delete'];
  const ALL = ['budget.read', 'budget.write', 'budget.delete'];
  /** A connector session for UID, with these scopes (or none at all: the claim left out). */
  const connector = (scopes?: string[]): typeof db =>
    env.authenticatedContext(UID, scopes ? { connector: 'g1', connectorScopes: scopes } : { connector: 'g1' }).firestore();

  const row = { accountId: 'acct1', date: '2026-10-03', amountCents: -4599, description: 'LOBLAWS', categoryId: null, notes: '', source: 'manual', createdAt: 1 };
  const member = (role: string) => ({ role, email: null, name: role, since: 1, addedBy: OTHER });
  /** acme is UID's business; at beta, UID keeps the books (an editor). */
  const acme = { name: 'Acme', ownerUid: UID, ownerName: 'Alice', ownerNames: ['Alice'], members: { [UID]: member('owner'), [OTHER]: member('editor') }, memberUids: [UID, OTHER], status: 'active', createdAt: 1, schema: 1 };
  const beta = { ...acme, name: 'Beta', ownerUid: OTHER, members: { [OTHER]: member('owner'), [UID]: member('editor') } };
  const split = { mode: 'equal', parts: { me: 1, mal: 1 } };
  const group = {
    name: 'House', createdBy: UID, createdAt: 1, memberUids: [UID, OTHER], defaultSplit: split,
    parties: { me: { name: 'Alice', kind: 'person', uid: UID }, mal: { name: 'Mallory', kind: 'person', uid: OTHER } },
  };

  beforeEach(async () => {
    await seed(path(), { displayName: 'Alice', layout: 2, createdAt: 1 });
    await seed(path('transactions', 't1'), row);
    await seed(path('rules', 'r1'), { pattern: 'LOBLAWS', categoryId: 'groceries', createdAt: 1 });
    await seed(path('imports', 'i1'), { accountId: 'acct1', format: 'csv', fileName: 'a.csv', count: 1, from: '2026-10-01', to: '2026-10-31', createdAt: 1 });
    await seed('businesses/acme', acme);
    await seed('businesses/acme/transactions/t1', row);
    await seed('businesses/acme/transactions/m-mallory-p1', { ...row, source: 'mirror', accountId: `paid-by:acme:${OTHER}` });
    await seed('businesses/beta', beta);
    await seed('businesses/beta/transactions/t1', row);
    await seed('groups/house', group);
  });

  const spaces = [
    ['their own space', `users/${UID}`],
    ['a business they own', 'businesses/acme'],
    ['a business they keep the books of', 'businesses/beta'],
  ] as const;
  const scopeSets: [string, string[] | undefined, boolean, boolean][] = [
    ['no scopes claim', undefined, false, false],
    ['no scopes', [], false, false],
    ['budget.read', READ, false, false],
    ['budget.write', WRITE, true, false],
    ['budget.delete', DELETE, false, true],
    ['every scope', ALL, true, true],
  ];
  const cases = spaces.flatMap(([where_, at]) => scopeSets.map(([name, scopes, mayWrite, mayDelete]) => [where_, name, at, scopes, mayWrite, mayDelete] as const));

  test.each(cases)('in %s, with %s: adds and changes a transaction only with budget.write, deletes one only with budget.delete, and reads them', async (_, __, at, scopes, mayWrite, mayDelete) => {
    const app = connector(scopes);
    await assertSucceeds(getDoc(doc(app, `${at}/transactions/t1`)));
    await assertSucceeds(getDocs(collection(app, `${at}/transactions`)));
    await (mayWrite ? assertSucceeds : assertFails)(setDoc(doc(app, `${at}/transactions/new`), row));
    await (mayWrite ? assertSucceeds : assertFails)(updateDoc(doc(app, `${at}/transactions/t1`), { categoryId: 'groceries', notes: 'Filed by Claude' }));
    await (mayDelete ? assertSucceeds : assertFails)(deleteDoc(doc(app, `${at}/transactions/t1`)));
  });

  test('every scope still meets the checks the person meets: a valid row, their own spaces, no mirrors', async () => {
    const app = connector(ALL);
    await assertFails(setDoc(doc(app, path('transactions', 'bad')), { ...row, extra: 'x' }));
    await assertFails(updateDoc(doc(app, path('transactions', 't1')), { amountCents: 1.5 }));
    await assertFails(setDoc(doc(app, `users/${OTHER}/transactions/x`), row));
    await assertFails(getDoc(doc(app, `users/${OTHER}/transactions/x`)));
    await assertFails(setDoc(doc(app, 'businesses/acme/transactions/m-x'), row));
    await assertFails(updateDoc(doc(app, 'businesses/acme/transactions/m-mallory-p1'), { notes: 'x' }));
    await assertFails(deleteDoc(doc(app, 'businesses/acme/transactions/m-mallory-p1')));
    // Whose a business row is stays the owner's to say, as for the bookkeeper's own app.
    await assertFails(setDoc(doc(app, 'businesses/beta/transactions/x'), { ...row, businessId: 'acme' }));
  });

  test('reads what the person reads, and no more', async () => {
    const app = connector(READ);
    await assertSucceeds(getDoc(doc(app, path())));
    await assertSucceeds(getDoc(doc(app, path('rules', 'r1'))));
    await assertSucceeds(getDoc(doc(app, 'businesses/acme')));
    await assertSucceeds(getDoc(doc(app, 'groups/house')));
    await assertFails(getDoc(doc(app, `users/${OTHER}`)));
  });

  /** Writes the person's own app may make (each succeeds from it), refused to a connected app with every scope. */
  type Write = (fs: typeof db) => Promise<unknown>;
  const writes: [string, Write][] = [
    ['the profile', (fs) => setDoc(doc(fs, path()), { displayName: 'Claude' }, { merge: true })],
    ['an account', (fs) => setDoc(doc(fs, path('accounts', 'a')), { name: 'Chequing', institution: 'CIBC', type: 'chequing', currency: 'CAD', balanceCents: 0, createdAt: 1 })],
    ['a category', (fs) => setDoc(doc(fs, path('categories', 'c')), { name: 'C', group: 'needs', monthlyLimitCents: null, order: 1 })],
    ['a learned rule', (fs) => setDoc(doc(fs, path('rules', 'r2')), { pattern: 'METRO', categoryId: 'groceries', createdAt: 1 })],
    ['a learned rule’s delete', (fs) => deleteDoc(doc(fs, path('rules', 'r1')))],
    ['a receipt log entry', (fs) => setDoc(doc(fs, path('receiptLog', 'e')), { year: 2026, categoryId: 'food', cents: 1234, createdAt: 1 })],
    ['a receipt', (fs) => setDoc(doc(fs, path('receipts', 'r')), { transactionId: 't1', path: `users/${UID}/receipts/r`, contentType: 'image/jpeg', status: 'pending', createdAt: 1 })],
    ['an import', (fs) => setDoc(doc(fs, path('imports', 'i2')), { accountId: 'acct1', format: 'csv', fileName: 'b.csv', count: 1, from: '2026-10-01', to: '2026-10-31', createdAt: 1 })],
    ['an import’s undo', (fs) => deleteDoc(doc(fs, path('imports', 'i1')))],
    ['a project', (fs) => setDoc(doc(fs, path('projects', 'p')), { name: 'Kitchen', createdAt: 1 })],
    ['a webhook secret', (fs) => setDoc(doc(fs, path('webhookSecrets', 'acme')), { secret: 'a'.repeat(64), createdAt: 1 })],
    ['a business’s settings', (fs) => updateDoc(doc(fs, 'businesses/acme'), { name: 'Acme Inc.' })],
    ['a business’s account', (fs) => setDoc(doc(fs, 'businesses/acme/accounts/a'), { name: 'Chequing', institution: 'CIBC', type: 'chequing', currency: 'CAD', balanceCents: 0, createdAt: 1 })],
    ['a business’s category', (fs) => setDoc(doc(fs, 'businesses/acme/categories/c'), { name: 'Sales', group: 'business', order: 1 })],
    ['a business’s learned rule', (fs) => setDoc(doc(fs, 'businesses/beta/rules/r'), { pattern: 'METRO', categoryId: 'groceries', createdAt: 1 })],
    ['a business’s import', (fs) => setDoc(doc(fs, 'businesses/beta/imports/i'), { accountId: 'acct1', format: 'csv', fileName: 'b.csv', count: 1, from: '2026-10-01', to: '2026-10-31', createdAt: 1 })],
    ['a business’s webhook secret', (fs) => setDoc(doc(fs, 'businesses/acme/secrets/webhook'), { secret: 'a'.repeat(64), createdAt: 1 })],
    ['a new group', (fs) => setDoc(doc(fs, 'groups/new'), { ...group, memberUids: [UID], parties: { me: group.parties.me }, defaultSplit: { mode: 'equal', parts: { me: 1 } } })],
    ['a group’s name', (fs) => updateDoc(doc(fs, 'groups/house'), { name: 'Our house' })],
    ['a group expense', (fs) => setDoc(doc(fs, 'groups/house/expenses/e'), { date: '2026-11-01', cents: 2000, description: 'Milk', category: 'Groceries', paidBy: { me: 2000 }, split, createdBy: UID, createdAt: 1 })],
    ['the profile’s delete', (fs) => deleteDoc(doc(fs, path()))],
  ];

  test.each(writes)('is refused %s, which the person’s own app may write', async (_, write) => {
    await assertFails(write(connector(ALL)));
    await assertSucceeds(write(db));
  });
});

describe('connectorChanges', () => {
  const change = {
    uid: UID, grantId: 'g1', clientName: 'Claude', clientHost: 'claude.ai', tool: 'categorize_transactions', summary: 'Filed 1 transaction as Groceries',
    changes: [{ kind: 'update', space: 'personal', id: 't1', before: { categoryId: null }, after: { categoryId: 'groceries' } }],
    createdAt: 1, expiresAt: 2, undoneAt: null,
  };
  const at = (id: string) => doc(db, 'connectorChanges', id);
  const connector = () => env.authenticatedContext(UID, { connector: 'g1', connectorScopes: ['budget.read', 'budget.write', 'budget.delete'] }).firestore();

  beforeEach(async () => {
    await seed('connectorChanges/c1', change);
    await seed('connectorChanges/c2', { ...change, uid: OTHER });
  });

  test('the person reads theirs, and lists them by asking for theirs', async () => {
    await assertSucceeds(getDoc(at('c1')));
    await assertSucceeds(getDocs(query(collection(db, 'connectorChanges'), where('uid', '==', UID), orderBy('createdAt', 'desc'), limit(50))));
    await assertFails(getDocs(collection(db, 'connectorChanges')));
    await assertFails(getDoc(at('c2')));
  });

  test('nobody else reads them', async () => {
    const other = env.authenticatedContext(OTHER).firestore();
    await assertFails(getDoc(doc(other, 'connectorChanges/c1')));
    await assertFails(getDocs(query(collection(other, 'connectorChanges'), where('uid', '==', UID))));
    await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), 'connectorChanges/c1')));
  });

  test('a connected app reads none, nor takes one back', async () => {
    const app = connector();
    await assertFails(getDoc(doc(app, 'connectorChanges/c1')));
    await assertFails(getDocs(query(collection(app, 'connectorChanges'), where('uid', '==', UID))));
    await assertFails(updateDoc(doc(app, 'connectorChanges/c1'), { undoneAt: Date.now() }));
  });

  test('the person takes one back once, by setting undoneAt', async () => {
    await assertSucceeds(updateDoc(at('c1'), { undoneAt: Date.now() }));
    await assertFails(updateDoc(at('c1'), { undoneAt: Date.now() + 1 }));
    await assertFails(updateDoc(at('c1'), { undoneAt: null }));
  });

  test.each([
    ['another field beside undoneAt', { undoneAt: 5, summary: 'Nothing happened' }],
    ['another field alone', { summary: 'Nothing happened' }],
    ['whose it is', { uid: OTHER }],
    ['undoneAt as text', { undoneAt: 'now' }],
    ['undoneAt with a fraction', { undoneAt: 1.5 }],
    ['undoneAt left null', { undoneAt: null }],
  ])('a change to %s is refused', async (_, patch) => {
    await assertFails(updateDoc(at('c1'), patch));
  });

  test('nobody else takes one back, and nobody creates or deletes one', async () => {
    await assertFails(updateDoc(doc(env.authenticatedContext(OTHER).firestore(), 'connectorChanges/c1'), { undoneAt: 5 }));
    await assertFails(setDoc(at('c3'), change));
    await assertFails(deleteDoc(at('c1')));
    await assertFails(deleteDoc(doc(connector(), 'connectorChanges/c1')));
  });
});
