import { missingBusinessCategories } from '../business';
import { summarizeBusiness } from '../business-summary';
import { defaultCategories } from '../defaults';
import { netNote, ownerMoney, ownerMoneyAllTime, paidPersonally, safeToTakeOut } from '../owner-money';
import type { TaxReserve, TaxReserveItem } from '../tax-reserve';
import type { Account, Invoice, Transaction } from '../types';

const personal = defaultCategories();
const categories = [...personal, ...missingBusinessCategories(personal)];
const accountsById = new Map<string, { businessId: string | null; currency: 'CAD' | 'USD' }>([
  ['biz-chq', { businessId: 'acme', currency: 'CAD' }],
  ['biz-visa', { businessId: 'acme', currency: 'CAD' }],
  ['biz-usd', { businessId: 'acme', currency: 'USD' }],
  ['beta-chq', { businessId: 'beta', currency: 'CAD' }],
  ['chq', { businessId: null, currency: 'CAD' }],
]);
const businesses = [{ id: 'acme' }, { id: 'beta' }];
/** The owner, looking at their own business. */
const owner = { ownerUid: 'pat', viewerIsOwner: true };

const tx = (id: string, accountId: string, date: string, amountCents: number, categoryId: string | null, patch: Partial<Transaction> = {}): Transaction => ({
  id,
  accountId,
  date,
  amountCents,
  description: id,
  categoryId,
  notes: '',
  source: 'csv',
  createdAt: 0,
  ...patch,
});

/** Three years of the owner's money in and out of acme, with transfers inside it and to beta that are neither. */
const rows = [
  // 2024: put in $5,000 (linked from personal chequing), and $1,000 more unlinked.
  tx('in24', 'biz-chq', '2024-03-01', 500000, 'transfer', { transferId: 'out24' }),
  tx('out24', 'chq', '2024-03-01', -500000, 'owner-contribution', { transferId: 'in24' }),
  tx('in24b', 'biz-chq', '2024-06-01', 100000, 'transfer'),
  // 2025: a $2,000 draw, and the business paying its own card (inside it).
  tx('draw25', 'biz-chq', '2025-12-30', -200000, 'transfer', { transferId: 'pay25' }),
  tx('pay25', 'chq', '2026-01-02', 200000, 'owner-draw', { transferId: 'draw25' }),
  tx('card', 'biz-chq', '2025-07-01', -30000, 'cc-payment', { transferId: 'cardIn' }),
  tx('cardIn', 'biz-visa', '2025-07-01', 30000, 'cc-payment', { transferId: 'card' }),
  // 2026: a $7,500 draw, a sale (not the owner's money), money lent to beta (another business: not the owner's).
  tx('draw26', 'biz-chq', '2026-05-01', -750000, 'transfer'),
  tx('sale', 'biz-chq', '2026-05-02', 1000000, 'biz-sales'),
  tx('toBeta', 'biz-chq', '2026-06-01', -40000, 'transfer', { transferId: 'fromAcme' }),
  tx('fromAcme', 'beta-chq', '2026-06-01', 40000, 'transfer', { transferId: 'toBeta' }),
  // In a USD account: listed apart, never added to CAD.
  tx('usdIn', 'biz-usd', '2026-02-01', 30000, 'transfer'),
  tx('usdOut', 'biz-usd', '2026-03-01', -10000, 'transfer'),
];

describe('ownerMoneyAllTime', () => {
  it('counts every contribution and draw, whatever the year, and only the owner’s', () => {
    const all = ownerMoneyAllTime(rows, categories, accountsById, businesses, 'acme', owner);
    // Draws: 2,000 + 7,500, and the 400 to beta (another business, linked: not the business's own) as summarizeBusiness counts it.
    expect([all.contributionsCents, all.drawsCents]).toEqual([600000, 990000]);
    expect(all.otherCurrencies).toEqual([{ currency: 'USD', inCents: 30000, outCents: 10000 }]);
  });

  it('adds up to the years summarizeBusiness shows, so the two never disagree', () => {
    const all = ownerMoneyAllTime(rows, categories, accountsById, businesses, 'acme', owner);
    const years = ['2024', '2025', '2026'].map((y) => summarizeBusiness(rows, categories, accountsById, businesses, 'acme', y));
    expect(years.reduce((s, y) => s + y.contributionsCents, 0)).toBe(all.contributionsCents);
    expect(years.reduce((s, y) => s + y.drawsCents, 0)).toBe(all.drawsCents);
    // And beta's own: the money from acme is a contribution as beta's year sees it too.
    const beta = ownerMoneyAllTime(rows, categories, accountsById, businesses, 'beta', owner);
    expect(beta.contributionsCents).toBe(summarizeBusiness(rows, categories, accountsById, businesses, 'beta', '2026').contributionsCents);
  });

  it('leaves out a deposit paying an invoice on the invoice basis, as summarizeBusiness does', () => {
    const onInvoices = [{ id: 'acme', revenueBasis: 'invoices' as const, revenueBasisFrom: '2026-01-01' }];
    const invoice: Invoice = {
      id: 'inv1',
      businessId: 'acme',
      number: '1',
      client: { id: 'c1', name: 'Client' },
      issueDate: '2026-04-01',
      dueDate: null,
      currency: 'CAD',
      subtotalCents: 100000,
      taxCents: 13000,
      totalCents: 113000,
      status: 'paid',
      url: null,
      updatedAt: 1,
      receivedAt: 1,
    };
    const paid = [tx('paid', 'biz-chq', '2026-04-10', 113000, 'transfer', { invoiceIds: ['inv1'] })];
    const all = ownerMoneyAllTime(paid, categories, accountsById, onInvoices, 'acme', owner, { invoices: [invoice], payments: [] });
    const y = summarizeBusiness(paid, categories, accountsById, onInvoices, 'acme', '2026', { invoices: [invoice], payments: [] });
    expect([all.contributionsCents, y.contributionsCents]).toEqual([0, 0]);
    // On the cash basis it's the owner's money, in both.
    expect(ownerMoneyAllTime(paid, categories, accountsById, businesses, 'acme', owner).contributionsCents).toBe(113000);
  });
});

describe('paidPersonally', () => {
  const withMirrors = new Map<string, { businessId: string | null; currency: 'CAD' | 'USD' }>([
    ...accountsById,
    ['visa', { businessId: null, currency: 'CAD' }],
    ['usd-visa', { businessId: null, currency: 'USD' }],
    ['paid-by:acme:pat:CAD', { businessId: 'acme', currency: 'CAD' }],
    ['paid-by:acme:sam:CAD', { businessId: 'acme', currency: 'CAD' }],
  ]);
  const personalRows = [
    // The owner's personal card paying acme's costs: $200 software, less a $50 refund, and a US$30 bill.
    tx('soft', 'visa', '2026-02-01', -20000, 'biz-software', { businessId: 'acme' }),
    tx('refund', 'visa', '2026-02-10', 5000, 'biz-software', { businessId: 'acme' }),
    tx('usdBill', 'usd-visa', '2025-11-01', -3000, 'biz-software', { businessId: 'acme' }),
    // A client paying the owner into personal chequing: acme's money, taken out.
    tx('client', 'chq', '2026-03-01', 80000, 'biz-sales', { businessId: 'acme' }),
    // The owner's side of a contribution and of a draw, filed to acme: counted on acme's side, never here.
    tx('side', 'chq', '2026-04-01', -10000, 'owner-contribution', { businessId: 'acme' }),
    tx('pay', 'chq', '2026-04-02', 10000, 'owner-draw', { businessId: 'acme' }),
    // A personal cost, and one filed to beta: not acme's.
    tx('lunch', 'visa', '2026-02-02', -1500, 'dining'),
    tx('betaCost', 'visa', '2026-02-03', -7000, 'biz-software', { businessId: 'beta' }),
  ];

  it('counts the business’s costs paid personally as put in, and its money paid to the owner as taken out', () => {
    const all = paidPersonally(personalRows, categories, withMirrors, businesses, 'acme', owner);
    expect([all.paidCents, all.receivedCents]).toEqual([20000, 85000]);
    expect(all.otherCurrencies).toEqual([{ currency: 'USD', inCents: 3000, outCents: 0 }]);
    // The year's only.
    expect(paidPersonally(personalRows, categories, withMirrors, businesses, 'acme', owner, '2025').paidCents).toBe(0);
  });

  it('counts the owner’s mirrors for a member, not the member’s own rows nor another member’s mirrors', () => {
    const member = { ownerUid: 'pat', viewerIsOwner: false };
    const rows = [
      tx('m1', 'paid-by:acme:pat:CAD', '2026-02-01', -20000, 'biz-software', { source: 'mirror', mirrorOf: { uid: 'pat', transactionId: 'soft' } }),
      tx('m2', 'paid-by:acme:sam:CAD', '2026-02-01', -9000, 'biz-software', { source: 'mirror', mirrorOf: { uid: 'sam', transactionId: 'x' } }),
      // The member's own personal card, filed to acme: theirs, not the owner's.
      tx('mine', 'visa', '2026-02-05', -4000, 'biz-software', { businessId: 'acme' }),
    ];
    expect(paidPersonally(rows, categories, withMirrors, businesses, 'acme', member).paidCents).toBe(20000);
  });

  it('counts a personal purchase on the business’s card, filed as personal, as taken out, and the owner’s money landing there as put in', () => {
    const rows = [
      tx('groceries', 'biz-visa', '2026-02-01', -30000, 'groceries', { businessId: null }),
      tx('mine', 'biz-chq', '2026-02-02', 2000, 'other-income', { businessId: null }),
      // A split row's personal part, on acme's chequing.
      tx('split', 'biz-chq', '2026-02-03', -5000, null, { splits: [{ amountCents: -5000, categoryId: 'dining', businessId: null }] }),
      // A transfer filed as personal isn't one of these.
      tx('xfer', 'biz-chq', '2026-02-04', -9000, 'transfer', { businessId: null }),
      // Filed to beta, from acme's card: between two businesses, not the owner's.
      tx('toBeta', 'biz-visa', '2026-02-05', -7000, 'biz-software', { businessId: 'beta' }),
    ];
    const parts = rows.flatMap((t) => (t.splits ? t.splits.map((p, i) => ({ ...t, id: `${t.id}:${i}`, amountCents: p.amountCents, categoryId: p.categoryId, businessId: p.businessId, splits: undefined })) : [t]));
    const all = paidPersonally(parts, categories, accountsById, businesses, 'acme', owner);
    expect([all.paidCents, all.receivedCents]).toEqual([2000, 35000]);
    // Filed to a business the viewer can't open (a bookkeeper of acme only): between two businesses, still not counted.
    expect(paidPersonally(parts, categories, accountsById, [{ id: 'acme' }], 'acme', owner).receivedCents).toBe(35000);
    // A member sees the business's rows too, and counts them the same.
    expect(paidPersonally(parts, categories, accountsById, businesses, 'acme', { ownerUid: 'pat', viewerIsOwner: false }).receivedCents).toBe(35000);
  });

  it('is added to the all-time put in and taken out', () => {
    const rows = ownerMoneyAllTime(personalRows, categories, withMirrors, businesses, 'acme', owner);
    expect([rows.paidPersonallyCents, rows.receivedPersonallyCents]).toEqual([20000, 85000]);
    expect(rows.otherCurrencies).toEqual([{ currency: 'USD', inCents: 3000, outCents: 0 }]);
    const m = ownerMoney(rows, {});
    expect([m.putInCents, m.takenOutCents]).toEqual([rows.contributionsCents + 20000, rows.drawsCents + 85000]);
  });
});

describe('ownerMoney', () => {
  const fromRows = { contributionsCents: 600000, drawsCents: 990000, paidPersonallyCents: 0, receivedPersonallyCents: 0, otherCurrencies: [] };

  it('adds what was put in and taken out before the app to the rows’ totals', () => {
    const m = ownerMoney(fromRows, { putInBeforeCents: 2000000, takenOutBeforeCents: 150000 });
    expect([m.putInCents, m.takenOutCents, m.netCents]).toEqual([2600000, 1140000, 1460000]);
    expect(m.before).toEqual({ putInCents: 2000000, takenOutCents: 150000 });
  });

  it('counts nothing from before the app when none was given', () => {
    const m = ownerMoney(fromRows, {});
    expect([m.putInCents, m.takenOutCents, m.netCents]).toEqual([600000, 990000, -390000]);
  });
});

describe('netNote', () => {
  it('says profit taken out adds no tax when more came out than went in', () => {
    const note = netNote(-390000, { own: true, ownerName: 'Pat' });
    expect(note).toContain('You’ve taken out $3,900.00 more than you put in');
    expect(note).toContain('profit');
    expect(note).toContain('adds no tax');
    expect(note).not.toContain('-');
  });

  it('speaks of the owner by name to a bookkeeper or accountant', () => {
    expect(netNote(-100, { own: false, ownerName: 'Pat' })).toMatch(/^Pat has taken out \$1\.00 more than they put in.*their return/);
    expect(netNote(250000, { own: false, ownerName: 'Pat' })).toBe('Pat has put in $2,500.00 more than they’ve taken out. Taking it back out is a draw like any other: not taxed.');
  });

  it('says so when it’s even', () => {
    expect(netNote(0, { own: true, ownerName: 'Pat' })).toBe('You’ve taken out exactly what you put in.');
  });
});

describe('safeToTakeOut', () => {
  type A = Pick<Account, 'id' | 'type' | 'currency' | 'balanceCents' | 'businessId'>;
  const account = (id: string, businessId: string | null, type: Account['type'], balanceCents: number, currency: Account['currency'] = 'CAD'): A => ({ id, businessId, type, balanceCents, currency });
  const item = (kind: 'hst' | 'income', cents: number): TaxReserveItem => ({ kind, cents, period: { from: '2026-01-01', to: '2026-11-13', label: '2026' }, open: true, dueDate: '2027-04-30' });
  const reserve = (items: TaxReserveItem[], savings: TaxReserve['savings'] = null) => ({ items, savings });
  const accounts = [
    account('acme-chq', 'acme', 'chequing', 2000000),
    account('acme-sav', 'acme', 'savings', 500000),
    account('acme-visa', 'acme', 'credit', 120000),
    account('acme-loan', 'acme', 'loan', 900000),
    account('acme-usd', 'acme', 'chequing', 40000, 'USD'),
    account('beta-chq', 'beta', 'chequing', 300000),
    account('mine', null, 'chequing', 999999),
    account('tax', null, 'savings', 600000),
  ];

  it('takes the GST/HST and the income tax set aside off the cash, less what the cards owe', () => {
    const s = safeToTakeOut({ accounts, businessIds: ['acme'], now: new Map(), reserve: reserve([item('hst', 300000), item('income', 450000)]), savingsAccountId: null });
    // 20,000 + 5,000 − 1,200 owed on the card; the loan isn't cash, the USD account isn't added to CAD.
    expect(s.cashCents).toBe(2380000);
    expect([s.hstCents, s.incomeTaxCents, s.savedCents]).toEqual([300000, 450000, 0]);
    expect([s.availableCents, s.shortCents]).toEqual([1630000, 0]);
    expect(s.otherCurrencies).toEqual([{ currency: 'USD', cents: 40000, count: 1 }]);
  });

  it('uses each balance now where it has one', () => {
    const s = safeToTakeOut({ accounts, businessIds: ['acme'], now: new Map([['acme-chq', 100000]]), reserve: reserve([]), savingsAccountId: null });
    expect(s.cashCents).toBe(480000);
  });

  it('shows $0 and the shortfall, never a negative, when the cash doesn’t cover the tax', () => {
    const s = safeToTakeOut({ accounts, businessIds: ['beta'], now: new Map(), reserve: reserve([item('hst', 200000), item('income', 250000)]), savingsAccountId: null });
    expect([s.cashCents, s.availableCents, s.shortCents]).toEqual([300000, 0, 150000]);
  });

  it('counts tax money already in a personal tax savings account, up to the tax', () => {
    const s = safeToTakeOut({ accounts, businessIds: ['beta'], now: new Map(), reserve: reserve([item('hst', 200000), item('income', 250000)], { balanceCents: 600000, differenceCents: 150000 }), savingsAccountId: 'tax' });
    // Only the 4,500 owed comes from the savings account: the rest of it is personal money, not the business's.
    expect([s.savedCents, s.availableCents, s.shortCents]).toEqual([450000, 300000, 0]);
  });

  it('doesn’t count a tax savings account that’s the business’s own twice: it’s in the cash already', () => {
    const s = safeToTakeOut({ accounts, businessIds: ['acme'], now: new Map(), reserve: reserve([item('income', 450000)], { balanceCents: 500000, differenceCents: 50000 }), savingsAccountId: 'acme-sav' });
    expect([s.cashCents, s.savedCents, s.availableCents]).toEqual([2380000, 0, 1930000]);
  });

  it('works all the owner’s businesses out together, as one return and one GST/HST registration cover them', () => {
    const s = safeToTakeOut({ accounts, businessIds: ['acme', 'beta'], now: new Map(), reserve: reserve([item('hst', 300000), item('hst', 100000), item('income', 450000)]), savingsAccountId: null });
    expect(s.byBusiness).toEqual([
      { businessId: 'acme', cents: 2380000 },
      { businessId: 'beta', cents: 300000 },
    ]);
    // Every period's GST/HST, for both businesses, once.
    expect([s.cashCents, s.hstCents, s.availableCents]).toEqual([2680000, 400000, 1830000]);
  });
});
