import { missingBusinessCategories } from '../business';
import { defaultCategories } from '../defaults';
import { addDays } from '../dates';
import {
  CHEQUE_DAYS_AFTER,
  CHEQUE_DAYS_BEFORE,
  depositWindow,
  ETRANSFER_DAYS,
  invoiceBalances,
  isBusinessDeposit,
  MATCH_MARGIN_DAYS,
  nameMatchesClient,
  OTHER_DAYS_AFTER,
  OTHER_DAYS_BEFORE,
  paymentCheckKey,
  possibleInvoicePayments,
  reviewInvoices,
  type InvoiceReviewInput,
} from '../invoice-match';
import { newWebhookSecret, syncStatus, webhookUrl, WEBHOOK_SECRET } from '../invoice-sync';
import { MAX_TRANSFER_DAYS } from '../transfers';
import type { AccountType, Invoice, InvoicePayment, Transaction } from '../types';

import { possibleInvoicePayments as referencePossibleInvoicePayments, reviewInvoices as referenceReviewInvoices } from './invoice-match-reference';

const personal = defaultCategories();
const categories = [...personal, ...missingBusinessCategories(personal)];
const accountsById = new Map<string, { businessId: string | null; currency: 'CAD' | 'USD'; type: AccountType }>([
  ['biz-chq', { businessId: 'acme', currency: 'CAD', type: 'chequing' }],
  ['biz-usd', { businessId: 'acme', currency: 'USD', type: 'chequing' }],
  ['biz-sav', { businessId: 'acme', currency: 'CAD', type: 'savings' }],
  ['biz-card', { businessId: 'acme', currency: 'CAD', type: 'credit' }],
  ['other-chq', { businessId: 'other', currency: 'CAD', type: 'chequing' }],
  ['chq', { businessId: null, currency: 'CAD', type: 'chequing' }],
]);
const businesses = [{ id: 'acme' }, { id: 'other' }];

const tx = (id: string, date: string, amountCents: number, description = 'DEPOSIT', patch: Partial<Transaction> = {}): Transaction => ({
  id,
  accountId: 'biz-chq',
  date,
  amountCents,
  description,
  categoryId: null,
  notes: '',
  source: 'csv',
  createdAt: 0,
  ...patch,
});

const inv = (id: string, totalCents: number, patch: Partial<Invoice> = {}): Invoice => ({
  id,
  businessId: 'acme',
  number: id.replace('inv', ''),
  client: { id: 'c-ryan', name: 'Ryan Xu' },
  issueDate: '2026-09-01',
  dueDate: '2026-10-01',
  currency: 'CAD',
  subtotalCents: totalCents,
  taxCents: 0,
  totalCents,
  status: 'sent',
  url: null,
  updatedAt: 1,
  receivedAt: 1,
  ...patch,
});

const pay = (id: string, invoiceId: string, amountCents: number, date: string, method: InvoicePayment['method'] = 'etransfer', patch: Partial<InvoicePayment> = {}): InvoicePayment => ({
  id,
  businessId: 'acme',
  invoiceId,
  amountCents,
  date,
  method,
  reference: null,
  receivedAt: 1,
  ...patch,
});

/** reviewInvoices as it was before it was made fast: every test checks the two agree. */
function sameAsBefore(input: InvoiceReviewInput) {
  const result = reviewInvoices(input);
  expect(result).toEqual(referenceReviewInvoices(input));
  return result;
}

const review = (patch: Partial<InvoiceReviewInput>) =>
  sameAsBefore({ businessId: 'acme', invoices: [], payments: [], transactions: [], accountsById, businesses, categories, today: '2026-10-25', ...patch });

const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

describe('invoiceBalances', () => {
  it('adds up each invoice’s payments, and owes nothing on a paid or void one', () => {
    const invoices = [inv('inv1', 1000), inv('inv2', 1000, { status: 'partial', issueDate: '2026-09-05' }), inv('inv3', 1000, { status: 'paid' }), inv('inv4', 1000, { status: 'void' })];
    const payments = [pay('p1', 'inv2', 400, '2026-09-10'), pay('p2', 'inv3', 900, '2026-09-10'), pay('p3', 'inv2', 100, '2026-09-11', 'cash')];
    const b = invoiceBalances(invoices, payments);
    expect(b.map((x) => [x.invoice.id, x.paidCents, x.balanceCents])).toEqual([
      ['inv2', 500, 500],
      ['inv4', 0, 0],
      ['inv3', 900, 0],
      ['inv1', 0, 1000],
    ]);
  });

  it('owes nothing when overpaid, and sorts by issue date then number, numerically', () => {
    const b = invoiceBalances([inv('inv9', 100), inv('inv10', 100)], [pay('p', 'inv9', 150, '2026-09-02')]);
    expect(b.map((x) => [x.invoice.id, x.balanceCents])).toEqual([
      ['inv10', 100],
      ['inv9', 0],
    ]);
  });

  it('joins a payment to its own business’s invoice when another business has the same invoice ID', () => {
    const b = invoiceBalances([inv('inv1', 1000), inv('inv1', 1000, { businessId: 'other' })], [pay('p1', 'inv1', 400, '2026-09-10', 'etransfer', { businessId: 'other' })]);
    expect(b.map((x) => [x.invoice.businessId, x.paidCents]).sort()).toEqual([
      ['acme', 0],
      ['other', 400],
    ]);
  });
});

describe('depositWindow', () => {
  it('is a week either side for an e-Transfer, and from 3 days before to 14 after for a cheque', () => {
    expect(depositWindow({ date: '2026-10-10', method: 'etransfer' })).toEqual({ from: '2026-10-03', to: '2026-10-17' });
    expect(depositWindow({ date: '2026-10-10', method: 'cheque' })).toEqual({ from: '2026-10-07', to: '2026-10-24' });
  });

  it('is the week after for a card payout, and from 7 days before to 14 after with no method', () => {
    expect(depositWindow({ date: '2026-10-10', method: 'card' })).toEqual({ from: '2026-10-10', to: '2026-10-17' });
    expect(depositWindow({ date: '2026-10-10', method: 'other' })).toEqual({ from: '2026-10-03', to: '2026-10-24' });
  });
});

describe('nameMatchesClient', () => {
  it('matches the printed words to the client’s, in any order, initials included', () => {
    expect(nameMatchesClient(['RYAN', 'X'], 'Ryan Xu')).toBe(true);
    expect(nameMatchesClient(['XU', 'RYAN'], 'Ryan Xu')).toBe(true);
    expect(nameMatchesClient(['ACME', 'CORP'], 'Acme Corporation')).toBe(true);
    expect(nameMatchesClient(['ACME', 'INC'], 'Acme')).toBe(true);
    expect(nameMatchesClient(['ACME'], 'ACME Design Ltd.')).toBe(true);
    expect(nameMatchesClient(['ZOE'], 'Zoë Tremblay')).toBe(true);
  });

  it('needs every printed word, and one full word', () => {
    expect(nameMatchesClient(['JOHN', 'SMITH'], 'Ryan Smith')).toBe(false);
    expect(nameMatchesClient(['R', 'X'], 'Ryan Xu')).toBe(false);
    expect(nameMatchesClient(['RYAN', 'RYAN'], 'Ryan Xu')).toBe(false);
    expect(nameMatchesClient([], 'Ryan Xu')).toBe(false);
  });
});

describe('paymentCheckKey', () => {
  it('is one per business and payment ID, as the payment’s document ID is', () => {
    expect(paymentCheckKey(pay('p1', 'inv1', 100, '2026-10-01'))).toBe('acme:p1');
    expect(paymentCheckKey({ businessId: 'other', id: 'p1' })).not.toBe(paymentCheckKey({ businessId: 'acme', id: 'p1' }));
  });
});

describe('isBusinessDeposit', () => {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const is = (t: Transaction) => isBusinessDeposit(t, 'acme', accountsById, businesses, byId);

  it('takes the business’s money in, uncategorized or on an income line, in its accounts or set on a personal row', () => {
    expect(is(tx('a', '2026-10-01', 500))).toBe(true);
    expect(is(tx('a', '2026-10-01', 500, 'x', { categoryId: 'biz-sales' }))).toBe(true);
    expect(is(tx('a', '2026-10-01', 500, 'x', { accountId: 'chq', businessId: 'acme' }))).toBe(true);
  });

  it('leaves out money out, other owners, transfers, splits, refunds of costs and dismissed rows', () => {
    expect(is(tx('a', '2026-10-01', -500))).toBe(false);
    expect(is(tx('a', '2026-10-01', 500, 'x', { accountId: 'chq' }))).toBe(false);
    expect(is(tx('a', '2026-10-01', 500, 'x', { accountId: 'other-chq' }))).toBe(false);
    expect(is(tx('a', '2026-10-01', 500, 'x', { businessId: null }))).toBe(false);
    expect(is(tx('a', '2026-10-01', 500, 'x', { transferId: 'b' }))).toBe(false);
    expect(is(tx('a', '2026-10-01', 500, 'x', { categoryId: 'transfer' }))).toBe(false);
    expect(is(tx('a', '2026-10-01', 500, 'x', { categoryId: 'biz-licences' }))).toBe(false);
    expect(is(tx('a', '2026-10-01', 500, 'x', { notInvoicePayment: true }))).toBe(false);
    const splits = [
      { amountCents: 300, categoryId: 'biz-sales' },
      { amountCents: 200, categoryId: null },
    ];
    expect(is(tx('a', '2026-10-01', 500, 'x', { splits }))).toBe(false);
  });
});

describe('reviewInvoices: e-Transfers', () => {
  const invoices = [inv('inv1', 113000, { status: 'paid' })];

  it('suggests a deposit of the same amount from the client’s name, within a week', () => {
    const payments = [pay('p1', 'inv1', 113000, '2026-10-10')];
    const deposit = tx('d1', '2026-10-12', 113000, 'INTERAC E-TRANSFER RECEIVED RYAN X CA7Y2');
    const r = review({ invoices, payments, transactions: [deposit] });
    expect(r.suggestions).toEqual([{ deposit, payments, reason: 'name', days: 2 }]);
    expect([r.paidNoDeposit, r.waiting, r.depositUnpaid, r.unmatchedDeposits]).toEqual([[], [], [], []]);
  });

  it('reads the sender after CIBC’s channel and reference number, so it isn’t taken for a cheque', () => {
    const payments = [pay('p1', 'inv1', 113000, '2026-10-10')];
    const deposit = tx('d1', '2026-10-12', 113000, 'Internet Banking E-TRANSFER 105467123456 Ryan Xu');
    expect(review({ invoices, payments, transactions: [deposit] }).suggestions).toEqual([{ deposit, payments, reason: 'name', days: 2 }]);
    const cheque = [pay('p1', 'inv1', 113000, '2026-10-10', 'cheque')];
    expect(review({ invoices, payments: cheque, transactions: [deposit] }).suggestions).toEqual([]);
  });

  it('doesn’t suggest another amount, another sender, or a deposit more than a week off', () => {
    const payments = [pay('p1', 'inv1', 113000, '2026-10-10')];
    for (const deposit of [
      tx('d', '2026-10-12', 113001, 'E-TRANSFER RECEIVED RYAN X'),
      tx('d', '2026-10-12', 113000, 'E-TRANSFER RECEIVED JOHN SMITH'),
      tx('d', '2026-10-18', 113000, 'E-TRANSFER RECEIVED RYAN X'),
      tx('d', '2026-10-12', 113000, 'DEPOSIT'),
    ]) {
      expect(review({ invoices, payments, transactions: [deposit] }).suggestions).toEqual([]);
    }
  });

  describe('senders learned from confirmed matches', () => {
    const olga = { id: 'c-olga', name: 'Olga Petrova' };
    // An earlier e-Transfer, confirmed for the invoice `invoiceId`.
    const confirmed = (id: string, invoiceId: string, description = 'E-TRANSFER RECEIVED J SMITH', patch: Partial<Transaction> = {}) => ({
      payment: pay(`p-${id}`, invoiceId, 1000, '2026-09-10', 'etransfer', { businessId: patch.accountId === 'other-chq' ? 'other' : 'acme' }),
      deposit: tx(id, '2026-09-10', 1000, description, { invoicePaymentIds: [`p-${id}`], ...patch }),
    });
    const earlier = [inv('old-ryan', 1000, { status: 'paid' }), inv('old-olga', 1000, { status: 'paid', client: olga })];
    const ryanPays = pay('p1', 'inv1', 113000, '2026-10-10');
    const olgaPays = pay('p2', 'inv2', 70000, '2026-10-10');
    const open = [inv('inv1', 113000), inv('inv2', 70000, { client: olga })];
    const reasons = (before: { payment: InvoicePayment; deposit: Transaction }[], deposits: Transaction[]) =>
      review({
        invoices: [...earlier, ...open, inv('old-ryan', 1000, { businessId: 'other' })],
        payments: [...before.map((b) => b.payment), ryanPays, olgaPays],
        transactions: [...before.map((b) => b.deposit), ...deposits],
      }).suggestions.map((s) => [s.deposit.id, s.payments[0].id, s.reason]);
    const forRyan = tx('d1', '2026-10-10', 113000, 'E-TRANSFER RECEIVED J SMITH');
    const forOlga = tx('d2', '2026-10-10', 70000, 'E-TRANSFER RECEIVED J SMITH');

    it('suggests a sender confirmed for the client before, though the name isn’t theirs', () => {
      expect(reasons([], [forRyan])).toEqual([]);
      expect(reasons([confirmed('d0', 'old-ryan')], [forRyan])).toEqual([['d1', 'p1', 'learned-name']]);
      // Another business's match doesn't count.
      expect(reasons([confirmed('d0', 'old-ryan', undefined, { accountId: 'other-chq' })], [forRyan])).toEqual([]);
    });

    it('learns a sender who pays for two clients for both', () => {
      const both = [confirmed('d0', 'old-ryan'), confirmed('d9', 'old-olga')];
      expect(reasons(both, [forRyan, forOlga]).sort()).toEqual([
        ['d1', 'p1', 'learned-name'],
        ['d2', 'p2', 'learned-name'],
      ]);
    });

    it('still matches by name a client the sender wasn’t confirmed for', () => {
      const ryan = tx('d1', '2026-10-10', 113000, 'E-TRANSFER RECEIVED RYAN X');
      expect(reasons([confirmed('d0', 'old-olga', 'E-TRANSFER RECEIVED RYAN X')], [ryan])).toEqual([['d1', 'p1', 'name']]);
    });

    it('takes back what a mistaken confirm taught once it’s unmatched', () => {
      const before = [confirmed('d0', 'old-ryan')];
      const mistake = confirmed('d9', 'old-olga');
      expect(reasons(before, [forRyan, forOlga])).toEqual([['d1', 'p1', 'learned-name']]);
      // Confirmed for Olga by mistake: Ryan's sender still, and Olga's too for now.
      expect(reasons([...before, mistake], [forRyan, forOlga]).sort()).toEqual([
        ['d1', 'p1', 'learned-name'],
        ['d2', 'p2', 'learned-name'],
      ]);
      // Unmatched: as before it.
      const unmatched = { ...mistake, deposit: { ...mistake.deposit, invoicePaymentIds: [] } };
      expect(reasons([...before, unmatched], [forRyan, forOlga])).toEqual([['d1', 'p1', 'learned-name']]);
    });
  });

  it('pairs one to one: the surer reason first, then the closest day', () => {
    const two = [inv('inv1', 50000), inv('inv2', 50000)];
    const payments = [pay('p1', 'inv1', 50000, '2026-10-10'), pay('p2', 'inv2', 50000, '2026-10-12')];
    const d1 = tx('d1', '2026-10-10', 50000, 'E-TRANSFER RECEIVED RYAN X');
    const d2 = tx('d2', '2026-10-12', 50000, 'E-TRANSFER RECEIVED RYAN X');
    const r = review({ invoices: two, payments, transactions: [d1, d2] });
    expect(r.suggestions.map((s) => [s.deposit.id, s.payments[0].id]).sort()).toEqual([
      ['d1', 'p1'],
      ['d2', 'p2'],
    ]);
  });

  it('skips a pair the user dismissed, and a deposit in another currency', () => {
    const payments = [pay('p1', 'inv1', 113000, '2026-10-10')];
    const dismissed = tx('d1', '2026-10-10', 113000, 'E-TRANSFER RECEIVED RYAN X', { notInvoiceMatch: ['payment:p1'] });
    expect(review({ invoices, payments, transactions: [dismissed] }).suggestions).toEqual([]);
    const usd = tx('d1', '2026-10-10', 113000, 'E-TRANSFER RECEIVED RYAN X', { accountId: 'biz-usd' });
    expect(review({ invoices, payments, transactions: [usd] }).suggestions).toEqual([]);
  });

  it('finds one e-Transfer that paid several of the sender’s invoices', () => {
    const three = [inv('inv1', 30000), inv('inv2', 20000), inv('inv3', 45000)];
    const payments = [pay('p1', 'inv1', 30000, '2026-10-10'), pay('p2', 'inv2', 20000, '2026-10-10'), pay('p3', 'inv3', 45000, '2026-10-11')];
    const deposit = tx('d', '2026-10-11', 50000, 'E-TRANSFER RECEIVED RYAN X');
    const r = review({ invoices: three, payments, transactions: [deposit] });
    expect(r.suggestions).toEqual([{ deposit, payments: [payments[0], payments[1]], reason: 'etransfers', days: 1 }]);
    expect(ids(r.waiting)).toEqual(['p3']);
  });

  it('groups only payments on the sender’s invoices (by name or a learned name), in their days, and never cheques', () => {
    const deposit = tx('d', '2026-10-11', 50000, 'E-TRANSFER RECEIVED J SMITH');
    const invoices2 = [inv('inv1', 30000), inv('inv2', 20000, { client: { id: 'c-jane', name: 'Jane Smith' } })];
    const payments = [pay('p1', 'inv1', 30000, '2026-10-10'), pay('p2', 'inv2', 20000, '2026-10-10')];
    // inv1 is Ryan Xu's, and J SMITH isn't his name: only inv2 (Jane Smith's) is the sender's.
    expect(review({ invoices: invoices2, payments, transactions: [deposit] }).suggestions).toEqual([]);
    // J SMITH confirmed for Ryan before: inv1 is the sender's too.
    const old = inv('inv0', 1000, { status: 'paid' });
    const learned = { invoices: [old], payments: [pay('p0', 'inv0', 1000, '2026-09-10')], transactions: [tx('d0', '2026-09-10', 1000, 'E-TRANSFER RECEIVED J SMITH', { invoicePaymentIds: ['p0'] })] };
    const withLearned = (invoices: Invoice[], more: InvoicePayment[], t: Transaction) =>
      review({ invoices: [...learned.invoices, ...invoices], payments: [...learned.payments, ...more], transactions: [...learned.transactions, t] });
    expect(withLearned(invoices2, payments, deposit).suggestions.map((s) => [s.reason, ids(s.payments)])).toEqual([['etransfers', ['p1', 'p2']]]);
    const ryans = [inv('inv1', 30000), inv('inv2', 20000)];
    expect(withLearned(ryans, payments, deposit).suggestions.map((s) => [s.reason, ids(s.payments)])).toEqual([['etransfers', ['p1', 'p2']]]);
    // A payment more than a week off isn't in the e-Transfer's days.
    const late = [pay('p1', 'inv1', 30000, '2026-10-10'), pay('p2', 'inv2', 20000, '2026-10-19')];
    expect(review({ invoices: ryans, payments: late, transactions: [{ ...deposit, description: 'E-TRANSFER RECEIVED RYAN X' }] }).suggestions).toEqual([]);
    // Cheques don't go in an e-Transfer.
    const cheques = [pay('p1', 'inv1', 30000, '2026-10-10', 'cheque'), pay('p2', 'inv2', 20000, '2026-10-10', 'cheque')];
    expect(review({ invoices: ryans, payments: cheques, transactions: [{ ...deposit, description: 'E-TRANSFER RECEIVED RYAN X' }] }).suggestions).toEqual([]);
  });

  it('suggests first, whatever the day, a deposit the user said pays that invoice', () => {
    const payments = [pay('p1', 'inv1', 113000, '2026-10-20')];
    const told = tx('d1', '2026-09-20', 113000, 'DEPOSIT', { invoiceIds: ['inv1'] });
    const named = tx('d2', '2026-10-20', 113000, 'E-TRANSFER RECEIVED RYAN X');
    const r = review({ invoices, payments, transactions: [told, named] });
    expect(r.suggestions.map((s) => [s.deposit.id, s.reason])).toEqual([['d1', 'confirmed-invoice']]);
    expect(ids(r.unmatchedDeposits)).toEqual(['d2']);
  });
});

describe('reviewInvoices: cheques', () => {
  it('suggests a deposit of the same amount from 3 days before to 14 after, but not an e-Transfer', () => {
    const invoices = [inv('inv1', 80000, { status: 'paid' })];
    const payments = [pay('p1', 'inv1', 80000, '2026-10-01', 'cheque')];
    expect(review({ invoices, payments, transactions: [tx('d', '2026-10-15', 80000, 'MOBILE DEPOSIT')] }).suggestions.map((s) => s.reason)).toEqual(['cheque']);
    expect(review({ invoices, payments, transactions: [tx('d', '2026-09-28', 80000, 'MOBILE DEPOSIT')] }).suggestions).toHaveLength(1);
    expect(review({ invoices, payments, transactions: [tx('d', '2026-10-16', 80000, 'MOBILE DEPOSIT')] }).suggestions).toEqual([]);
    expect(review({ invoices, payments, transactions: [tx('d', '2026-09-27', 80000, 'MOBILE DEPOSIT')] }).suggestions).toEqual([]);
    expect(review({ invoices, payments, transactions: [tx('d', '2026-10-02', 80000, 'E-TRANSFER RECEIVED RYAN X')] }).suggestions).toEqual([]);
  });

  it('finds several cheques deposited together, recorded within 5 days of each other', () => {
    const invoices = [inv('inv1', 30000), inv('inv2', 20000), inv('inv3', 45000)];
    const payments = [pay('p1', 'inv1', 30000, '2026-10-01', 'cheque'), pay('p2', 'inv2', 20000, '2026-10-03', 'cheque'), pay('p3', 'inv3', 45000, '2026-10-04', 'cheque')];
    const deposit = tx('d', '2026-10-06', 50000, 'BRANCH DEPOSIT');
    const r = review({ invoices, payments, transactions: [deposit] });
    expect(r.suggestions).toEqual([{ deposit, payments: [payments[0], payments[1]], reason: 'cheques', days: 5 }]);
    expect(ids(r.waiting)).toEqual(['p3']);
  });

  it('takes the fewest cheques that add up, and none recorded too far apart', () => {
    const invoices = [inv('inv1', 100), inv('inv2', 200), inv('inv3', 300), inv('inv4', 300)];
    const close = [pay('a', 'inv1', 100, '2026-10-01', 'cheque'), pay('b', 'inv2', 200, '2026-10-01', 'cheque'), pay('c', 'inv3', 300, '2026-10-02', 'cheque'), pay('e', 'inv4', 300, '2026-10-02', 'cheque')];
    // 300 + 300 (two cheques) beats 100 + 200 + 300.
    const r = review({ invoices, payments: close, transactions: [tx('d', '2026-10-05', 600)] });
    expect(r.suggestions.map((s) => ids(s.payments))).toEqual([['c', 'e']]);
    const apart = [pay('a', 'inv1', 100, '2026-10-01', 'cheque'), pay('b', 'inv2', 200, '2026-10-07', 'cheque')];
    expect(review({ invoices, payments: apart, transactions: [tx('d', '2026-10-08', 300)] }).suggestions).toEqual([]);
  });

  it('prefers one cheque of the amount to several that add up to it', () => {
    const invoices = [inv('inv1', 100), inv('inv2', 200), inv('inv3', 300)];
    const payments = [pay('a', 'inv1', 100, '2026-10-01', 'cheque'), pay('b', 'inv2', 200, '2026-10-01', 'cheque'), pay('c', 'inv3', 300, '2026-10-01', 'cheque')];
    const r = review({ invoices, payments, transactions: [tx('d', '2026-10-02', 300)] });
    expect(r.suggestions.map((s) => [s.reason, ids(s.payments)])).toEqual([['cheque', ['c']]]);
  });
});

describe('reviewInvoices: card payments', () => {
  it('suggests a payout of the same amount in the week after, but not before or from an e-Transfer', () => {
    const invoices = [inv('inv1', 80000, { status: 'paid' })];
    const payments = [pay('p1', 'inv1', 80000, '2026-10-01', 'card')];
    const reasons = (t: Transaction) => review({ invoices, payments, transactions: [t] }).suggestions.map((s) => s.reason);
    expect(reasons(tx('d', '2026-10-03', 80000, 'STRIPE PAYOUT'))).toEqual(['payout']);
    expect(reasons(tx('d', '2026-10-08', 80000, 'STRIPE PAYOUT'))).toEqual(['payout']);
    expect(reasons(tx('d', '2026-10-09', 80000, 'STRIPE PAYOUT'))).toEqual([]);
    expect(reasons(tx('d', '2026-09-30', 80000, 'STRIPE PAYOUT'))).toEqual([]);
    expect(reasons(tx('d', '2026-10-02', 80000, 'E-TRANSFER RECEIVED RYAN X'))).toEqual([]);
  });

  it('finds several card payments in one payout, never with a cheque', () => {
    const invoices = [inv('inv1', 30000), inv('inv2', 20000), inv('inv3', 20000)];
    const cards = [pay('p1', 'inv1', 30000, '2026-10-01', 'card'), pay('p2', 'inv2', 20000, '2026-10-02', 'card')];
    const payout = tx('d', '2026-10-04', 50000, 'SQUARE PAYOUT');
    expect(review({ invoices, payments: cards, transactions: [payout] }).suggestions).toEqual([{ deposit: payout, payments: cards, reason: 'payout', days: 3 }]);
    const mixed = [cards[0], pay('p3', 'inv3', 20000, '2026-10-02', 'cheque')];
    expect(review({ invoices, payments: mixed, transactions: [payout] }).suggestions).toEqual([]);
  });

  it('isn’t flagged with no payout found, as payouts are usually less the fees: it’s counted instead', () => {
    const invoices = [inv('inv1', 80000, { status: 'paid' }), inv('inv2', 10000, { status: 'paid', currency: 'USD' })];
    const payments = [pay('p1', 'inv1', 80000, '2026-10-01', 'card'), pay('p2', 'inv2', 10000, '2026-10-01', 'card')];
    const r = review({ invoices, payments, transactions: [tx('net', '2026-10-03', 77650, 'STRIPE PAYOUT'), tx('fee', '2026-10-20', -100)] });
    expect([r.paidNoDeposit, r.waiting]).toEqual([[], []]);
    expect(r.unflagged.card).toEqual({ count: 2, cents: { CAD: 80000, USD: 10000 } });
  });
});

describe('reviewInvoices: payments with no method', () => {
  it('matches an e-Transfer by its sender, or another deposit by amount, from 7 days before to 14 after', () => {
    const invoices = [inv('inv1', 80000, { status: 'paid' })];
    const payments = [pay('p1', 'inv1', 80000, '2026-10-10', 'other')];
    const reasons = (t: Transaction) => review({ invoices, payments, transactions: [t] }).suggestions.map((s) => s.reason);
    expect(reasons(tx('d', '2026-10-03', 80000, 'E-TRANSFER RECEIVED RYAN X'))).toEqual(['name']);
    expect(reasons(tx('d', '2026-10-24', 80000, 'MOBILE DEPOSIT'))).toEqual(['amount']);
    expect(reasons(tx('d', '2026-10-02', 80000, 'MOBILE DEPOSIT'))).toEqual([]);
    expect(reasons(tx('d', '2026-10-25', 80000, 'MOBILE DEPOSIT'))).toEqual([]);
    // Another sender's e-Transfer isn't taken by amount alone.
    expect(reasons(tx('d', '2026-10-10', 80000, 'E-TRANSFER RECEIVED J SMITH'))).toEqual([]);
  });

  it('ranks a known method’s match first for the same deposit', () => {
    const invoices = [inv('inv1', 80000), inv('inv2', 80000)];
    const payments = [pay('vague', 'inv1', 80000, '2026-10-01', 'other'), pay('chq', 'inv2', 80000, '2026-10-01', 'cheque')];
    const r = review({ invoices, payments, transactions: [tx('d', '2026-10-02', 80000)] });
    expect(r.suggestions.map((s) => [s.reason, ids(s.payments)])).toEqual([['cheque', ['chq']]]);
  });

  it('joins cheques deposited together, or a client’s e-Transfer for several invoices', () => {
    const invoices = [inv('inv1', 30000), inv('inv2', 20000)];
    const payments = [pay('p1', 'inv1', 30000, '2026-10-01', 'other'), pay('p2', 'inv2', 20000, '2026-10-02', 'cheque')];
    expect(review({ invoices, payments, transactions: [tx('d', '2026-10-04', 50000, 'BRANCH DEPOSIT')] }).suggestions.map((s) => s.reason)).toEqual(['payments']);
    const both = [payments[0], pay('p3', 'inv2', 20000, '2026-10-02', 'etransfer')];
    expect(review({ invoices, payments: both, transactions: [tx('d', '2026-10-04', 50000, 'E-TRANSFER RECEIVED RYAN X')] }).suggestions.map((s) => s.reason)).toEqual(['etransfers']);
  });

  it('is never flagged with no deposit found, waiting or not: it’s counted instead', () => {
    const invoices = [inv('inv1', 80000, { status: 'paid' })];
    const payments = [pay('p1', 'inv1', 80000, '2026-09-01', 'other'), pay('p2', 'inv1', 500, '2026-10-24', 'other')];
    const r = review({ invoices, payments, transactions: [tx('fee', '2026-10-20', -100)] });
    expect([r.paidNoDeposit, r.waiting]).toEqual([[], []]);
    expect(r.unflagged).toEqual({ card: { count: 0, cents: {} }, other: { count: 2, cents: { CAD: 80500 } } });
  });
});

describe('reviewInvoices: what’s checked both ways', () => {
  it('shows confirmed matches, and doesn’t suggest their deposit or payments again', () => {
    const invoices = [inv('inv1', 30000, { status: 'paid' }), inv('inv2', 20000, { status: 'paid' })];
    const payments = [pay('p1', 'inv1', 30000, '2026-10-01', 'cheque'), pay('p2', 'inv2', 20000, '2026-10-01', 'cheque')];
    const deposit = tx('d', '2026-10-03', 50000, 'DEPOSIT', { invoicePaymentIds: ['p1', 'p2', 'gone'] });
    const r = review({ invoices, payments, transactions: [deposit, tx('d2', '2026-10-03', 30000)] });
    expect(r.matched).toEqual([{ deposit, payments }]);
    expect(r.suggestions).toEqual([]);
    expect([r.paidNoDeposit, r.waiting]).toEqual([[], []]);
  });

  it('flags a payment with no deposit once its days are over and a statement covers them', () => {
    const invoices = [inv('inv1', 113000, { status: 'paid' })];
    const payments = [pay('p1', 'inv1', 113000, '2026-10-01')];
    const later = tx('other', '2026-10-20', -500, 'BANK FEE');
    const r = review({ invoices, payments, transactions: [later] });
    expect(r.paidNoDeposit).toEqual([{ payment: payments[0], invoice: invoices[0], candidates: [] }]);
    // The statement stops before the window's end: it may be on the next one.
    expect(ids(review({ invoices, payments, transactions: [{ ...later, date: '2026-10-07' }] }).waiting)).toEqual(['p1']);
    // Its days aren't over yet.
    expect(ids(review({ invoices, payments, transactions: [later], today: '2026-10-08' }).waiting)).toEqual(['p1']);
    // Dismissed: neither.
    const dismissed = review({ invoices, payments, transactions: [later], dismissedPayments: ['acme:p1'] });
    expect([dismissed.paidNoDeposit, dismissed.waiting]).toEqual([[], []]);
    // Another business's payment with that ID dismissed, or an entry without the business: still flagged.
    for (const dismissedPayments of [['other:p1'], ['p1']]) {
      expect(review({ invoices, payments, transactions: [later], dismissedPayments }).paidNoDeposit).toHaveLength(1);
    }
  });

  it('counts a statement as covering the days only from imported rows of every account deposits go into', () => {
    const invoices = [inv('inv1', 113000, { status: 'paid' })];
    const payments = [pay('p1', 'inv1', 113000, '2026-10-01')];
    const chequing = tx('c', '2026-10-07', -500, 'BANK FEE');
    const status = (transactions: Transaction[]) => {
      const r = review({ invoices, payments, transactions });
      return r.paidNoDeposit.length ? 'flagged' : r.waiting.length ? 'waiting' : 'none';
    };
    // Chequing imported only to the 7th; the window ends on the 8th.
    expect(status([chequing])).toBe('waiting');
    // A card's later statement, or a row added by hand, doesn't cover chequing.
    expect(status([chequing, tx('card', '2026-10-20', -500, 'COFFEE', { accountId: 'biz-card' })])).toBe('waiting');
    expect(status([chequing, tx('m', '2026-10-20', -500, 'CASH', { source: 'manual' })])).toBe('waiting');
    expect(status([chequing, tx('m', '2026-10-20', -500, 'CASH', { source: 'manual' }), { ...chequing, id: 'c2', date: '2026-10-20' }])).toBe('flagged');
    // Two accounts deposits go into: both need a statement past the 8th.
    const savings = tx('s', '2026-10-20', 100, 'INTEREST', { accountId: 'biz-sav' });
    expect(status([{ ...chequing, date: '2026-10-20' }, { ...savings, date: '2026-10-07' }])).toBe('waiting');
    expect(status([{ ...chequing, date: '2026-10-20' }, savings])).toBe('flagged');
    // No statement imported at all: it waits.
    expect(status([tx('m', '2026-10-20', -500, 'CASH', { source: 'manual' })])).toBe('waiting');
    // A business with no account of its own: the accounts its deposits are in.
    const personal = (patch: Partial<Transaction>) => tx('x', '2026-10-20', 100, 'x', { accountId: 'chq', ...patch });
    expect(status([personal({ id: 'dep', date: '2026-10-05', businessId: 'acme' }), personal({ id: 'fee', amountCents: -500 })])).toBe('flagged');
    expect(status([personal({ id: 'dep', date: '2026-10-05', businessId: 'acme' })])).toBe('waiting');
  });

  it('offers deposits of the same amount that weren’t suggested, such as an e-Transfer from another name', () => {
    const invoices = [inv('inv1', 113000, { status: 'paid' })];
    const payments = [pay('p1', 'inv1', 113000, '2026-10-01')];
    const deposit = tx('d1', '2026-10-02', 113000, 'E-TRANSFER RECEIVED J SMITH');
    const r = review({ invoices, payments, transactions: [deposit, tx('fee', '2026-10-20', -100)] });
    expect(r.paidNoDeposit.map((x) => ids(x.candidates))).toEqual([['d1']]);
    // Offered there, so not listed again as another deposit.
    expect([r.depositUnpaid, r.unmatchedDeposits]).toEqual([[], []]);
  });

  it('flags a deposit of an open invoice’s balance that no payment matches, and tells it from other deposits', () => {
    const invoices = [inv('inv1', 113000), inv('inv2', 50000, { status: 'partial' }), inv('inv3', 70000, { status: 'paid' }), inv('inv4', 90000, { issueDate: '2026-10-20' })];
    const payments = [pay('p0', 'inv2', 20000, '2026-09-15', 'cash')];
    const r = review({
      invoices,
      payments,
      transactions: [
        tx('full', '2026-10-05', 113000),
        tx('rest', '2026-10-06', 30000),
        tx('paid', '2026-10-07', 70000),
        tx('early', '2026-10-08', 90000),
        tx('old', '2026-08-01', 5000),
      ],
    });
    expect(r.depositUnpaid.map((d) => [d.deposit.id, d.invoices.map((b) => b.invoice.id)])).toEqual([
      ['rest', ['inv2']],
      ['full', ['inv1']],
    ]);
    // A paid invoice's amount, before an invoice was issued, and before the first invoice: not invoice money as far as we can tell.
    expect(ids(r.unmatchedDeposits)).toEqual(['early', 'paid']);
    expect(r.cash).toEqual({ count: 1, cents: { CAD: 20000 } });
  });

  it('takes an invoice’s issued credit notes off what a deposit has to be to pay it', () => {
    const note = (id: string, totalCents: number, status: 'issued' | 'void' = 'issued') => ({
      id,
      businessId: 'acme',
      number: id,
      invoiceId: 'inv1',
      client: { id: 'c-ryan', name: 'Ryan Xu' },
      issueDate: '2026-09-20',
      currency: 'CAD' as const,
      subtotalCents: totalCents,
      taxCents: 0,
      totalCents,
      status,
      reason: null,
      updatedAt: 1,
      receivedAt: 1,
    });
    const r = review({
      invoices: [inv('inv1', 113000)],
      creditNotes: [note('cn1', 11300), note('cn-void', 50000, 'void')],
      transactions: [tx('net', '2026-10-05', 101700), tx('gross', '2026-10-06', 113000)],
    });
    expect(r.invoices.map((b) => [b.creditedCents, b.balanceCents])).toEqual([[11300, 101700]]);
    expect(r.depositUnpaid.map((d) => [d.deposit.id, d.invoices.map((b) => b.invoice.id)])).toEqual([['net', ['inv1']]]);
    expect(ids(r.unmatchedDeposits)).toEqual(['gross']);
  });

  it('adds up cash payments by currency', () => {
    const invoices = [inv('inv1', 100000), inv('inv2', 100000, { currency: 'USD' })];
    const payments = [pay('p1', 'inv1', 1000, '2026-10-01', 'cash'), pay('p2', 'inv2', 500, '2026-10-01', 'cash'), pay('p3', 'inv1', 250, '2026-10-02', 'cash')];
    expect(review({ invoices, payments }).cash).toEqual({ count: 3, cents: { CAD: 1250, USD: 500 } });
  });

  it('leaves out invoices the user said a deposit isn’t for, and holds a deposit tied to an invoice until its payment is recorded', () => {
    const invoices = [inv('inv1', 113000), inv('inv2', 113000)];
    const notFor = tx('d1', '2026-10-05', 113000, 'DEPOSIT', { notInvoiceMatch: ['invoice:inv1'] });
    const told = tx('d2', '2026-10-06', 113000, 'DEPOSIT', { invoiceIds: ['inv2'] });
    const r = review({ invoices, transactions: [notFor, told] });
    // inv2 is claimed by d2, and d1 isn't for inv1: nothing left for d1.
    expect(r.depositUnpaid).toEqual([]);
    expect(r.awaitingRecord).toEqual([{ deposit: told, invoices: [invoices[1]] }]);
    expect(ids(r.unmatchedDeposits)).toEqual(['d1']);
  });

  it('only looks at this business’s invoices, payments and deposits', () => {
    const r = review({
      invoices: [inv('inv1', 100, { businessId: 'other' })],
      payments: [pay('p1', 'inv1', 100, '2026-10-01', 'cheque', { businessId: 'other' })],
      transactions: [tx('d', '2026-10-02', 100, 'DEPOSIT', { accountId: 'other-chq' })],
    });
    expect([r.invoices, r.suggestions, r.waiting, r.unmatchedDeposits, r.depositUnpaid]).toEqual([[], [], [], [], []]);
  });

  it('takes a payment whose invoice hasn’t arrived to be in CAD, matched by amount as a cheque', () => {
    const r = review({ payments: [pay('p1', 'missing', 2500, '2026-10-01', 'cheque')], transactions: [tx('d', '2026-10-02', 2500)] });
    expect(r.suggestions.map((s) => s.reason)).toEqual(['cheque']);
  });
});

describe('invoice sync set-up', () => {
  it('makes a 64-character hex secret from 32 random bytes', () => {
    const secret = newWebhookSecret({ getRandomValues: <T extends ArrayBufferView | null>(bytes: T) => (bytes instanceof Uint8Array ? bytes.fill(171) : bytes) as T });
    expect(secret).toBe('ab'.repeat(32));
    expect(WEBHOOK_SECRET.test(newWebhookSecret())).toBe(true);
    expect(newWebhookSecret()).not.toBe(newWebhookSecret());
  });

  it('refuses where there are no secure random numbers', () => {
    expect(() => newWebhookSecret(null)).toThrow('secure secret');
  });

  it('builds the function’s address for the user and business', () => {
    expect(webhookUrl('mekhov-budget', 'b1', 'northamerica-northeast2', 'uid 1')).toBe(
      'https://northamerica-northeast2-mekhov-budget.cloudfunctions.net/invoiceWebhook?u=uid%201&b=b1'
    );
  });

  it('builds a shared business’s address from its ID alone', () => {
    expect(webhookUrl('mekhov-budget', 'b 1', 'northamerica-northeast2')).toBe('https://northamerica-northeast2-mekhov-budget.cloudfunctions.net/invoiceWebhook?b=b%201');
  });

  it('reports what’s come in for a business', () => {
    expect(syncStatus([inv('a', 1, { updatedAt: 5 }), inv('b', 1, { updatedAt: 9 }), inv('c', 1, { businessId: 'other', updatedAt: 20 })], 'acme')).toEqual({ count: 2, latestUpdatedAt: 9 });
    expect(syncStatus([], 'acme')).toEqual({ count: 0, latestUpdatedAt: null });
  });
});

describe('possibleInvoicePayments', () => {
  const possible = (patch: Partial<InvoiceReviewInput>) =>
    possibleInvoicePayments({ businessId: 'acme', invoices: [], payments: [], transactions: [], accountsById, businesses, categories, ...patch });

  it('takes the deposits suggested for recorded payments, with their invoices', () => {
    const invoices = [inv('inv1', 30000, { status: 'paid' }), inv('inv2', 20000, { status: 'paid' })];
    const payments = [pay('p1', 'inv1', 30000, '2026-10-01', 'cheque'), pay('p2', 'inv2', 20000, '2026-10-01', 'cheque')];
    const found = possible({ invoices, payments, transactions: [tx('both', '2026-10-03', 50000)] });
    expect([...found]).toEqual([['both', ['inv1', 'inv2']]]);
  });

  it('gives each open invoice’s balance to one deposit, the earliest, on or after its date', () => {
    const invoices = [inv('inv1', 113000), inv('inv2', 113000, { issueDate: '2026-09-05' })];
    const deposits = [tx('d3', '2026-09-20', 113000), tx('d1', '2026-09-10', 113000), tx('early', '2026-08-30', 113000), tx('d2', '2026-09-15', 113000)];
    expect([...possible({ invoices, transactions: deposits })]).toEqual([
      ['d1', ['inv1']],
      ['d2', ['inv2']],
    ]);
    // What the Invoices screen lists them under is unchanged: every deposit that fits, with every invoice it fits.
    expect(review({ invoices, transactions: deposits }).depositUnpaid.map((d) => [d.deposit.id, d.invoices.map((b) => b.invoice.id)])).toEqual([
      ['d3', ['inv2', 'inv1']],
      ['d2', ['inv2', 'inv1']],
      ['d1', ['inv2', 'inv1']],
    ]);
  });

  it('leaves out confirmed deposits, ones tied to invoices, and ones the user turned down', () => {
    const invoices = [inv('inv1', 113000)];
    const transactions = [
      tx('confirmed', '2026-09-10', 113000, 'DEPOSIT', { invoicePaymentIds: ['p9'] }),
      tx('not-payment', '2026-09-12', 113000, 'DEPOSIT', { notInvoicePayment: true }),
      tx('not-this', '2026-09-13', 113000, 'DEPOSIT', { notInvoiceMatch: ['invoice:inv1'] }),
    ];
    expect(possible({ invoices, transactions }).size).toBe(0);
    // Tied by the user to the invoice: it's the invoice's already, so a later deposit of its amount isn't held for it.
    expect(possible({ invoices, transactions: [tx('tied', '2026-09-11', 113000, 'DEPOSIT', { invoiceIds: ['inv1'] }), tx('later', '2026-09-20', 113000)] }).size).toBe(0);
  });

  it('needs rows MATCH_MARGIN_DAYS past a period, so a payment confirmed on a deposit outside it doesn’t hold out another sale', () => {
    expect(MATCH_MARGIN_DAYS).toBeGreaterThanOrEqual(Math.max(ETRANSFER_DAYS, CHEQUE_DAYS_BEFORE, CHEQUE_DAYS_AFTER, OTHER_DAYS_BEFORE, OTHER_DAYS_AFTER, MAX_TRANSFER_DAYS));
    const invoices = [inv('inv1', 100000, { issueDate: '2025-12-01', status: 'paid' })];
    // A cheque recorded Dec 29, confirmed on a deposit Jan 8; another sale of the same amount lands Dec 30.
    const cheque = [pay('p1', 'inv1', 100000, '2025-12-29', 'cheque')];
    const afterYear = [tx('sale', '2025-12-30', 100000), tx('late', '2026-01-08', 100000, 'DEPOSIT', { invoicePaymentIds: ['p1'] })];
    const upTo = (days: number) => afterYear.filter((t) => t.date <= addDays('2025-12-31', days));
    // Rows only to MAX_TRANSFER_DAYS after the year: the cheque looks unmatched, and the other sale is taken for it.
    expect([...possible({ invoices, payments: cheque, transactions: upTo(MAX_TRANSFER_DAYS) })]).toEqual([['sale', ['inv1']]]);
    expect(possible({ invoices, payments: cheque, transactions: upTo(MATCH_MARGIN_DAYS) }).size).toBe(0);
    // The same at the start of a period: a Jan 2 e-Transfer confirmed on a deposit Dec 27, another one Jan 3.
    const eTransfer = [pay('p2', 'inv1', 100000, '2026-01-02')];
    const beforeYear = [tx('confirmed', '2025-12-27', 100000, 'E-TRANSFER RYAN XU', { invoicePaymentIds: ['p2'] }), tx('jan', '2026-01-03', 100000, 'E-TRANSFER RYAN XU')];
    const from = (days: number) => beforeYear.filter((t) => t.date >= addDays('2026-01-01', -days));
    expect([...possible({ invoices, payments: eTransfer, transactions: from(MAX_TRANSFER_DAYS) })]).toEqual([['jan', ['inv1']]]);
    expect(possible({ invoices, payments: eTransfer, transactions: from(MATCH_MARGIN_DAYS) }).size).toBe(0);
  });
});

/** A small seeded random generator, so a failure can be run again. */
function random(seed: number) {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
}

/** Payments and deposits made up at random: amounts from a few values, so several add up to one deposit. */
function made(seed: number, size: number) {
  const r = random(seed);
  const pick = <T,>(list: readonly T[]) => list[Math.floor(r() * list.length)];
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);
  const span = Math.max(30, size * 2);
  const clients = [
    { id: 'c-ryan', name: 'Ryan Xu' },
    { id: 'c-acme', name: 'Acme Corporation' },
    { id: 'c-zoe', name: 'Zoë Tremblay' },
  ];
  const amounts = [1000, 2000, 2500, 3000, 4500, 5000, 7500, 10000];
  const methods = ['etransfer', 'cheque', 'card', 'other', 'cash'] as const;
  const invoices = Array.from({ length: Math.ceil(size / 2) }, (_, i) =>
    inv(`inv${i}`, pick(amounts) * 2, { client: pick(clients), issueDate: day(Math.floor(r() * span)), status: pick(['sent', 'partial', 'paid'] as const) })
  );
  const payments = Array.from({ length: size }, (_, i) => pay(`p${i}`, pick(invoices).id, pick(amounts), day(Math.floor(r() * span)), pick(methods)));
  const senders = ['E-TRANSFER RYAN XU', 'E-TRANSFER ACME CORP', 'INTERAC E-TRANSFER ZOE T', 'MOBILE DEPOSIT', 'DEPOSIT', 'STRIPE PAYOUT'];
  const transactions = Array.from({ length: size }, (_, i) => {
    const amount = r() < 0.4 ? pick(amounts) + pick(amounts) : pick(amounts);
    const confirmed = r() < 0.05 ? { invoicePaymentIds: [pick(payments).id] } : r() < 0.05 ? { invoiceIds: [pick(invoices).id] } : {};
    return tx(`t${i}`, day(Math.floor(r() * span)), amount, pick(senders), { accountId: pick(['biz-chq', 'biz-sav', 'biz-usd']), ...confirmed });
  });
  return { invoices, payments, transactions };
}

describe('reviewInvoices at scale', () => {
  it('finds exactly what it found before, on made-up books of every size', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const books = made(seed, 5 + (seed % 8) * 10);
      const input = { businessId: 'acme', accountsById, businesses, categories, today: '2026-12-31', ...books };
      sameAsBefore(input);
      expect(possibleInvoicePayments(input)).toEqual(referencePossibleInvoicePayments(input));
    }
  });

  it('reviews 2,000 payments against 2,000 deposits in well under a second or two', () => {
    const books = made(7, 2000);
    const started = Date.now();
    const result = reviewInvoices({ businessId: 'acme', accountsById, businesses, categories, today: '2026-12-31', ...books });
    const took = Date.now() - started;
    expect(result.suggestions.length).toBeGreaterThan(0);
    // Was about 15 s before; a generous budget, so a slow CI machine doesn't fail it.
    expect(took).toBeLessThan(3000);
  });
});
