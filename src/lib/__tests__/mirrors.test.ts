import { mirrorsOf } from '../../../functions/src/mirror';
import { businessSpaceCategories } from '../business';
import { summarizeBusiness } from '../business-summary';
import { defaultCategories } from '../defaults';
import { hstPeriods, hstReturn, hstRows, type ReceiptTaxes } from '../hst';
import { paidByAccountId, paidByAccounts, withoutOwnMirrors } from '../mirrors';
import { expandSplits, householdTransactions } from '../splits';
import type { Account, BusinessDoc, HstRegistration, Member, Transaction } from '../types';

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
const row = (id: string, accountId: string, amountCents: number, patch: Partial<Transaction> = {}): Transaction => ({
  id,
  accountId,
  date: '2026-10-03',
  amountCents,
  description: id,
  categoryId: null,
  notes: '',
  source: 'csv',
  createdAt: 0,
  ...patch,
});
const member = (role: Member['role'], name: string): Member => ({ role, email: null, name, since: 0, addedBy: 'pat' });
const doc = (id: string, patch: Partial<BusinessDoc> = {}): BusinessDoc => ({
  id,
  name: id,
  ownerUid: 'pat',
  ownerName: 'Pat',
  ownerNames: ['Pat'],
  members: { pat: member('owner', 'Pat'), sam: member('editor', 'Sam'), alex: member('viewer', 'Alex') },
  memberUids: ['pat', 'sam', 'alex'],
  hst: null,
  registrationCovers: 2,
  status: 'active',
  createdAt: 0,
  schema: 1,
  ...patch,
});

describe('withoutOwnMirrors', () => {
  it('leaves out the viewer’s own rows’ mirrors, and keeps everyone else’s', () => {
    const own = row('m-pat-1', 'paid-by:acme:pat:CAD', -100, { source: 'mirror', mirrorOf: { uid: 'pat', transactionId: '1' } });
    const sams = row('m-sam-2', 'paid-by:acme:sam:CAD', -100, { source: 'mirror', mirrorOf: { uid: 'sam', transactionId: '2' } });
    const plain = row('t', 'acme-chq', -100);
    expect(withoutOwnMirrors([own, sams, plain], 'pat')).toEqual([sams, plain]);
    expect(withoutOwnMirrors([own, sams, plain], undefined)).toEqual([own, sams, plain]);
  });
});

describe('paidByAccounts', () => {
  it('makes an account per other member and currency of each active business the viewer can open', () => {
    const accounts = paidByAccounts([doc('acme'), doc('beta', { status: 'migrating' }), doc('gamma', { members: { pat: member('owner', 'Pat') } })], 'alex');
    expect(accounts.map((a) => a.id).sort()).toEqual(['paid-by:acme:pat:CAD', 'paid-by:acme:pat:USD', 'paid-by:acme:sam:CAD', 'paid-by:acme:sam:USD']);
    const sam = accounts.find((a) => a.id === paidByAccountId('acme', 'sam', 'USD'))!;
    expect(sam).toMatchObject({ name: 'Paid personally by Sam', businessId: 'acme', type: 'other', currency: 'USD' });
  });
});

/**
 * Sam (a bookkeeper of Pat's business, Acme) paid three of its expenses with his own cards. On his own screens they're
 * his rows filed to Acme; on Pat's and Alex's, their mirrors. Acme's numbers are the same either way.
 */
describe('a member counts a mirror as its payer counts the row', () => {
  const categories = [...defaultCategories(), ...businessSpaceCategories(defaultCategories())].filter((c, i, all) => all.findIndex((d) => d.id === c.id) === i);
  const registration: HstRegistration = { registered: true, method: 'regular' };
  const acmeChq = account('acme-chq', { businessId: 'acme' });
  const own = [
    // Whole, with a read receipt: its tax is the receipt's.
    row('staples', 'visa', -11300, { businessId: 'acme', categoryId: 'biz-office', receiptId: 'r1', notes: 'mine' }),
    // Split three ways, with a receipt for the whole purchase: each business part's tax is estimated.
    row('costco', 'visa', -20000, {
      receiptId: 'r2',
      splits: [
        { amountCents: -8000, categoryId: 'biz-supplies', businessId: 'acme' },
        { amountCents: -2000, categoryId: 'biz-meals', businessId: 'acme' },
        { amountCents: -10000, categoryId: 'groceries' },
      ],
    }),
    // On his USD card: left out of the CAD totals, as in his view.
    row('github', 'amex-usd', -400, { businessId: 'acme', categoryId: 'biz-licences' }),
    row('lunch', 'visa', -3000, { categoryId: 'dining' }),
  ];
  const business = [row('sale', 'acme-chq', 113000, { categoryId: 'biz-sales' })];
  const receipts: ReceiptTaxes = new Map([
    ['r1', { taxCents: 1000, currency: 'CAD' }],
    ['r2', { taxCents: 2300, currency: 'CAD' }],
  ]);
  const currencyOf = new Map([['visa', 'CAD' as const], ['amex-usd', 'USD' as const]]);
  const mirrors = own.flatMap((t) => [...mirrorsOf(t as never, 'sam', currencyOf.get(t.accountId)).values()].map((m) => ({ ...m, id: `m-sam-${t.id}` }) as Transaction));

  const sams = {
    transactions: [...own, ...business],
    accountsById: new Map([account('visa'), account('amex-usd', { currency: 'USD' }), acmeChq].map((a) => [a.id, a])),
  };
  const alexs = {
    transactions: [...mirrors, ...business],
    accountsById: new Map([...paidByAccounts([doc('acme')], 'alex'), acmeChq].map((a) => [a.id, a])),
  };
  const businesses = [{ id: 'acme' }];
  const numbers = (view: typeof sams) => {
    const parts = expandSplits(view.transactions);
    const hst = hstRows(parts, categories, view.accountsById, businesses, registration, '2026', receipts);
    const summary = summarizeBusiness(parts, categories, view.accountsById, businesses, 'acme', '2026', { hst });
    const { period: _, ...annual } = hstReturn(hst, registration, hstPeriods(registration, '2026')[0], businesses);
    return { summary, annual };
  };

  it('mirrors only the business’s portion, none of the personal money', () => {
    expect(mirrors.map((m) => [m.id, m.amountCents])).toEqual([
      ['m-sam-staples', -11300],
      ['m-sam-costco', -10000],
      ['m-sam-github', -400],
    ]);
    expect(mirrors.every((m) => m.notes === '')).toBe(true);
  });

  it('gives the same T2125 lines, totals and GST/HST return', () => {
    const sam = numbers(sams);
    const alex = numbers(alexs);
    expect(alex.summary).toEqual({ ...sam.summary, onPersonalCategories: [] });
    expect(sam.summary.onPersonalCategories).toEqual([]);
    expect(alex.annual).toEqual(sam.annual);
    expect(sam.summary.expensesCents).toBeGreaterThan(0);
    expect(sam.summary.otherCurrencies).toEqual([{ currency: 'USD', count: 1, inCents: 0, outCents: 400 }]);
    // The whole row's receipt, and the split's parts estimated.
    expect(sam.annual.fromReceipts).toBe(1);
    expect(sam.annual.estimated).toBe(2);
  });

  it('keeps a removed payer’s USD mirror out of the CAD totals', () => {
    // Pat removed Sam: his mirrors stay, frozen and counted, with no made-up account to say their currency.
    const left = doc('acme', { members: { pat: member('owner', 'Pat'), alex: member('viewer', 'Alex') }, memberUids: ['pat', 'alex'] });
    const frozen = { ...alexs, accountsById: new Map([...paidByAccounts([left], 'alex'), acmeChq].map((a) => [a.id, a])) };
    expect(frozen.accountsById.has(paidByAccountId('acme', 'sam', 'USD'))).toBe(false);
    const alex = numbers(frozen);
    expect(alex.summary.otherCurrencies).toEqual([{ currency: 'USD', count: 1, inCents: 0, outCents: 400 }]);
    expect(alex).toEqual(numbers(alexs));
  });

  it('keeps mirrors out of the member’s household budget', () => {
    expect(householdTransactions(alexs.transactions, alexs.accountsById, businesses).parts).toEqual([]);
  });
});
