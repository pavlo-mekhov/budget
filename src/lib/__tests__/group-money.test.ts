import { summarizeMonth } from '../budget';
import { parseCsvText } from '../csv-text';
import {
  billReminders,
  costFiling,
  costLinkSuggestions,
  guessCategory,
  isSharePartId,
  linkableRows,
  linkedRowIds,
  linkOf,
  loanStatementCsv,
  missingSharedCategories,
  monthStatementCsv,
  myCategoryFor,
  myShareParts,
  otherLinkers,
  paybackSuggestions,
  paymentFiling,
  rowMatches,
  SHARED_MINE_ID,
  SHARED_OTHERS_ID,
  sharesFrom,
  strandedFiling,
  strandedRows,
  unlinkedFiling,
  type RowFiling,
} from '../group-money';
import { billExpense, daysPresent, equalSplit, proratedSplit, sharesOf, splitOn, type Bill, type Group, type GroupExpense, type Settlement } from '../groups';
import { assertRowId, expandSplits, partOf } from '../splits';
import type { Category, Transaction } from '../types';

const group: Group = {
  id: 'g',
  name: 'House',
  createdBy: 'u1',
  createdAt: 1,
  memberUids: ['u1'],
  parties: {
    me: { name: 'Pavlo', kind: 'person', uid: 'u1' },
    rm: { name: 'Alex Moreau', kind: 'person', uid: null },
    biz: { name: 'Studio', kind: 'business', uid: null, actingUid: 'u1', businessId: 'b1' },
  },
  defaultSplit: equalSplit(['me', 'rm']),
};

const row = (patch: Partial<Transaction> = {}): Transaction => ({
  id: 't1',
  accountId: 'chq',
  date: '2026-11-01',
  amountCents: -240000,
  description: 'RENT',
  categoryId: 'housing',
  notes: '',
  source: 'csv',
  createdAt: 1,
  ...patch,
});

const expense = (patch: Partial<GroupExpense> = {}): GroupExpense => ({
  id: 'e1',
  date: '2026-11-01',
  cents: 240000,
  description: 'Rent',
  category: 'Rent',
  paidBy: { me: 240000 },
  split: equalSplit(['me', 'rm']),
  createdBy: 'u1',
  createdAt: 1,
  ...patch,
});

describe('filing a bank row I paid a shared cost with', () => {
  it('keeps my share on its category and the rest as owed to me', () => {
    expect(costFiling(row(), expense(), 'me', group, 'housing', new Set())).toEqual({
      categoryId: 'housing',
      businessId: null,
      splits: [
        { amountCents: -120000, categoryId: 'housing' },
        { amountCents: -120000, categoryId: SHARED_OTHERS_ID },
      ],
      noOtherSide: false,
    });
  });

  it('files a business’s share I own to that business, and a cost all its own to it whole', () => {
    const three = expense({ split: equalSplit(['me', 'rm', 'biz']), cents: 30000, paidBy: { me: 30000 } });
    expect(costFiling(row({ amountCents: -30000 }), three, 'me', group, 'groceries', new Set(['b1']))?.splits).toEqual([
      { amountCents: -10000, categoryId: 'groceries' },
      { amountCents: -10000, categoryId: null, businessId: 'b1' },
      { amountCents: -10000, categoryId: SHARED_OTHERS_ID },
    ]);
    const all = expense({ split: equalSplit(['biz']), cents: 189900, paidBy: { me: 189900 } });
    expect(costFiling(row({ amountCents: -189900 }), all, 'me', group, 'housing', new Set(['b1']))).toEqual({ categoryId: null, businessId: 'b1', splits: null, noOtherSide: false });
    // A business someone else owns is just someone else: all of it is owed to me, with no other side to look for, so
    // the Plan doesn't ask for one.
    expect(costFiling(row({ amountCents: -189900 }), all, 'me', group, 'housing', new Set())).toEqual({ categoryId: SHARED_OTHERS_ID, businessId: null, splits: null, noOtherSide: true });
  });

  it('is the whole row on my category when it’s all mine, and refuses another amount', () => {
    expect(costFiling(row(), expense({ split: equalSplit(['me']) }), 'me', group, 'housing', new Set())).toEqual({ categoryId: 'housing', businessId: null, splits: null, noOtherSide: false });
    expect(costFiling(row({ amountCents: -1 }), expense(), 'me', group, 'housing', new Set())).toBeNull();
  });

  it('puts the row back as it was when unlinked', () => {
    const link = linkOf(row({ categoryId: 'groceries', businessId: null, noOtherSide: true }));
    expect(unlinkedFiling(link)).toEqual({ categoryId: 'groceries', businessId: null, splits: null, noOtherSide: true });
  });
});

describe('filing a payment', () => {
  it('is settling up either way: neither spending nor income', () => {
    const settling = { categoryId: SHARED_OTHERS_ID, businessId: null, splits: null, noOtherSide: true };
    expect(paymentFiling({ from: 'rm', to: 'me' }, 'me')).toEqual(settling);
    expect(paymentFiling({ from: 'me', to: 'rm' }, 'me')).toEqual(settling);
    expect(paymentFiling({ from: 'biz', to: 'rm' }, 'me')).toBeNull();
  });
});

describe('my share of costs someone else paid', () => {
  const cats: Category[] = [
    { id: 'housing', name: 'Rent', group: 'needs', monthlyLimitCents: null, order: 0 },
    { id: SHARED_OTHERS_ID, name: 'Others’ share of shared costs', group: 'transfer', monthlyLimitCents: null, order: 1 },
    { id: SHARED_MINE_ID, name: 'Your share of shared costs', group: 'needs', monthlyLimitCents: null, order: 2 },
  ];
  const profile = { monthlyIncomeCents: null, targets: { needs: 50, wants: 30, savings: 20 } };
  const filed = (t: Transaction, f: RowFiling | null): Transaction => ({ ...t, categoryId: f!.categoryId, businessId: f!.businessId, splits: f!.splits ?? undefined, noOtherSide: f!.noOtherSide });
  /** What the budget counts as needs over these months: my rows (as parts) and my shares of the others' costs. */
  const needs = (rows: Transaction[], expenses: GroupExpense[], months: string[], settlements: Settlement[] = [], g: Group = group) => {
    const parts = [...expandSplits(rows), ...myShareParts([{ group: g, expenses, settlements }], 'u1', cats)];
    return months.reduce((s, m) => s + summarizeMonth(parts, cats, profile, m).groups.needs.spentCents, 0);
  };

  it('counts each share once when roommates take turns paying, with nothing paid back', () => {
    const oct = expense({ id: 'oct', date: '2026-10-01' });
    const nov = expense({ id: 'nov', date: '2026-11-01', paidBy: { rm: 240000 } });
    const myRent = filed(row({ date: '2026-10-01' }), costFiling(row(), oct, 'me', group, 'housing', new Set()));
    expect(needs([myRent], [oct, nov], ['2026-10', '2026-11'])).toBe(240000);
  });

  it('counts my share when they pay, and paying them back later isn’t counted again', () => {
    const oct = expense({ id: 'oct', date: '2026-10-01', paidBy: { rm: 240000 } });
    const payback = row({ id: 'etransfer', date: '2026-11-03', amountCents: -120000, description: 'E-TRANSFER ALEX', categoryId: null });
    expect(needs([filed(payback, paymentFiling({ from: 'me', to: 'rm' }, 'me'))], [oct], ['2026-10', '2026-11'])).toBe(120000);
  });

  it('is on my category for the label, on its day; never a cost I paid any of, nor a row to write', () => {
    const groceries = expense({ id: 'g1', date: '2026-11-04', cents: 9000, category: 'Groceries', description: 'Costco', paidBy: { rm: 9000 } });
    const mixed = expense({ id: 'm1', cents: 9000, paidBy: { rm: 4000, me: 5000 } });
    const parts = myShareParts([{ group, expenses: [expense({ paidBy: { rm: 240000 } }), groceries, mixed], settlements: [] }, { group: { ...group, id: 'g2' }, expenses: null, settlements: null }], 'u1', cats);
    expect(parts.map((p) => [p.date, p.amountCents, p.categoryId, p.description])).toEqual([
      ['2026-11-01', -120000, 'housing', 'Rent'],
      ['2026-11-04', -4500, SHARED_MINE_ID, 'Costco'],
    ]);
    expect(parts.every((p) => isSharePartId(p.id) && p.accountId === '' && !partOf(p.id))).toBe(true);
    expect(() => assertRowId(parts[0].id)).toThrow(/share of a shared group/);
    expect(myShareParts([{ group, expenses: [groceries], settlements: [] }], 'someone-else', cats)).toEqual([]);
  });

  it('counts only from the day I joined, or the group was made: what I paid before is in my bank already', () => {
    const at = (iso: string) => new Date(`${iso}T12:00:00`).getTime();
    const sep = expense({ id: 'sep', date: '2026-09-01', paidBy: { rm: 240000 } });
    const oct = expense({ id: 'oct', date: '2026-10-01', paidBy: { rm: 240000 } });
    const joined: Group = { ...group, createdAt: at('2026-08-01'), parties: { ...group.parties, me: { ...group.parties.me, joinedAt: at('2026-10-01') } } };
    expect(myShareParts([{ group: joined, expenses: [sep, oct], settlements: [] }], 'u1', cats).map((p) => p.date)).toEqual(['2026-10-01']);
    // Its maker (or someone who joined before it was recorded): from the day it was made.
    const made: Group = { ...group, createdAt: at('2026-09-15') };
    expect(myShareParts([{ group: made, expenses: [sep, oct], settlements: [] }], 'u1', cats).map((p) => p.date)).toEqual(['2026-10-01']);
    expect(sharesFrom(joined, 'me')).toBe('2026-10-01');
    expect(sharesFrom(made, 'me')).toBe('2026-09-15');
  });

  describe('a cost from before then, settled by a payment I linked', () => {
    const at = (iso: string) => new Date(`${iso}T12:00:00`).getTime();
    const made: Group = { ...group, createdAt: at('2026-11-21') };
    const joined: Group = { ...group, createdAt: at('2026-08-01'), parties: { ...group.parties, me: { ...group.parties.me, joinedAt: at('2026-11-21') } } };
    const theirRent = expense({ id: 'rent', date: '2026-11-01', paidBy: { rm: 240000 } });
    const linkTo = (txId: string) => ({ u1: { txId, before: { categoryId: null, businessId: null, noOtherSide: false } } });
    const payment = (patch: Partial<Settlement> = {}): Settlement => ({ id: 'p1', date: '2026-11-24', cents: 120000, from: 'me', to: 'rm', note: '', bankLinks: linkTo('etransfer'), createdBy: 'u1', createdAt: 1, ...patch });
    const etransfer = row({ id: 'etransfer', date: '2026-11-24', amountCents: -120000, description: 'E-TRANSFER ALEX', categoryId: 'housing' });

    it('counts what I paid toward it, whether I made the group after it or joined after it', () => {
      for (const g of [made, joined]) {
        const parts = myShareParts([{ group: g, expenses: [theirRent], settlements: [payment()] }], 'u1', cats);
        expect(parts.map((p) => [p.date, p.amountCents, p.categoryId])).toEqual([['2026-11-24', -120000, SHARED_MINE_ID]]);
        expect(parts.every((p) => isSharePartId(p.id))).toBe(true);
        expect(needs([filed(etransfer, paymentFiling(payment(), 'me'))], [theirRent], ['2026-11'], [payment()], g)).toBe(120000);
        // Not linked: the e-Transfer counts as it is in the bank, and nothing more.
        expect(needs([etransfer], [theirRent], ['2026-11'], [payment({ bankLinks: undefined })], g)).toBe(120000);
      }
    });

    it('takes what I was paid back for one I paid off my spending', () => {
      const myRent = expense({ id: 'rent', date: '2026-11-01' });
      const back = payment({ from: 'rm', to: 'me' });
      const deposit = row({ id: 'etransfer', date: '2026-11-24', amountCents: 120000, description: 'E-TRANSFER ALEX', categoryId: null });
      expect(needs([row(), filed(deposit, paymentFiling(back, 'me'))], [myRent], ['2026-11'], [back], made)).toBe(120000);
    });

    it('counts nothing more once what I owed from before is paid, linked or not', () => {
      // Paid off by an e-Transfer I didn't link, then a later cost of theirs I paid back through a linked one.
      const later = expense({ id: 'dec', date: '2026-11-25', paidBy: { rm: 240000 } });
      const first = payment({ id: 'p1', date: '2026-11-22', bankLinks: undefined });
      const second = payment({ id: 'p2', date: '2026-11-28', bankLinks: linkTo('etransfer2') });
      const rows = [row({ ...etransfer, date: '2026-11-22' }), filed(row({ id: 'etransfer2', date: '2026-11-28', amountCents: -120000 }), paymentFiling(second, 'me'))];
      expect(needs(rows, [theirRent, later], ['2026-11'], [first, second], joined)).toBe(240000);
      // A payment for more than I owed from before counts only what I owed.
      const big = payment({ cents: 360000 });
      expect(myShareParts([{ group: joined, expenses: [theirRent, later], settlements: [big] }], 'u1', cats).map((p) => p.amountCents)).toEqual([-120000, -120000]);
    });
  });
});

describe('costs I paid with no bank row linked', () => {
  const at = (iso: string) => new Date(`${iso}T12:00:00`).getTime();
  const costco = expense({ id: 'costco', date: '2026-11-10', cents: 10000, description: 'Costco', paidBy: { me: 10000 } });
  const bank = row({ id: 'b1', date: '2026-11-12', amountCents: -10000, description: 'COSTCO' });

  it('are offered with the row that may be each, one row per cost', () => {
    const twin = expense({ id: 'twin', date: '2026-11-09', cents: 10000, paidBy: { me: 10000 } });
    expect(costLinkSuggestions([twin, costco], group, 'me', 'u1', [bank]).map((s) => [s.expense.id, s.row.id])).toEqual([['costco', 'b1']]);
  });

  it('leave out what’s linked already, paid by someone else or together, all mine, or from before I joined', () => {
    const cases = [
      expense({ ...costco, bankLinks: { u1: linkOf(bank) } }),
      expense({ ...costco, paidBy: { rm: 10000 } }),
      expense({ ...costco, paidBy: { me: 5000, rm: 5000 } }),
      expense({ ...costco, split: equalSplit(['me']) }),
    ];
    for (const e of cases) expect(costLinkSuggestions([e], group, 'me', 'u1', [bank])).toEqual([]);
    expect(costLinkSuggestions([costco], { ...group, createdAt: at('2026-11-11') }, 'me', 'u1', [bank])).toEqual([]);
  });

  it('linked, counts only my share, and the payback for the rest is settling up', () => {
    const cats: Category[] = [
      { id: 'groceries', name: 'Groceries', group: 'needs', monthlyLimitCents: null, order: 0 },
      { id: SHARED_OTHERS_ID, name: 'Others’ share of shared costs', group: 'transfer', monthlyLimitCents: null, order: 1 },
    ];
    const [s] = costLinkSuggestions([costco], group, 'me', 'u1', [{ ...bank, categoryId: 'groceries' }]);
    const filing = costFiling(s.row, s.expense, 'me', group, myCategoryFor(s.row, undefined, s.expense.category, cats), new Set())!;
    expect(filing.splits).toEqual([
      { amountCents: -5000, categoryId: 'groceries' },
      { amountCents: -5000, categoryId: SHARED_OTHERS_ID },
    ]);
  });
});

describe('finding rows', () => {
  const rows = [row(), row({ id: 't2', date: '2026-11-08' }), row({ id: 't3', amountCents: 120000, date: '2026-11-04' }), row({ id: 't4', splits: [] , transferId: 'x' })];

  it('matches the same amount, in its direction, closest first', () => {
    const linkable = linkableRows(rows, () => true, new Set());
    expect(rowMatches(240000, '2026-11-02', 'out', linkable).map((t) => t.id)).toEqual(['t1', 't2']);
    expect(rowMatches(120000, '2026-11-02', 'in', linkable).map((t) => t.id)).toEqual(['t3']);
  });

  it('leaves out transfers, split rows and rows linked already', () => {
    const linked = linkedRowIds([{ bankLinks: { u1: linkOf(row({ id: 't2' })) } }, { bankLinks: { u2: linkOf(row({ id: 't1' })) } }], 'u1');
    expect([...linked]).toEqual(['t2']);
    expect(linkableRows(rows, () => true, linked).map((t) => t.id)).toEqual(['t3', 't1']);
  });

  it('finds rows still filed as shared that nothing links, to put back whole', () => {
    const split = row({ id: 'split', date: '2026-11-03', splits: [{ amountCents: -120000, categoryId: 'housing' }, { amountCents: -120000, categoryId: SHARED_OTHERS_ID }] });
    const owed = row({ id: 'owed', categoryId: SHARED_OTHERS_ID, noOtherSide: true });
    const linkedOne = row({ id: 'linked', categoryId: SHARED_OTHERS_ID, noOtherSide: true });
    // Filed by hand, as no link files a row: the user's own choice, not left behind.
    const mine = row({ id: 'mine', categoryId: SHARED_MINE_ID });
    const handOthers = row({ id: 'hand-others', categoryId: SHARED_OTHERS_ID });
    const mineSplit = row({ id: 'mine-split', splits: [{ amountCents: -120000, categoryId: 'housing' }, { amountCents: -120000, categoryId: SHARED_MINE_ID }] });
    const stranded = strandedRows([row({ id: 'plain' }), owed, split, linkedOne, mine, handOthers, mineSplit], new Set(['linked']));
    expect(stranded.map((t) => t.id)).toEqual(['split', 'owed']);
    expect(strandedFiling(split)).toEqual({ categoryId: 'housing', businessId: null, splits: null, noOtherSide: false });
    expect(strandedFiling(owed)).toEqual({ categoryId: null, businessId: null, splits: null, noOtherSide: false });
  });

  it('names the members still in the group who linked a cost', () => {
    const links = { u1: linkOf(row()), u2: linkOf(row({ id: 't2' })), gone: linkOf(row({ id: 't3' })) };
    expect(otherLinkers(links, 'u1', { memberUids: ['u1', 'u2'] })).toEqual(['u2']);
    expect(otherLinkers(undefined, 'u1', { memberUids: ['u1'] })).toEqual([]);
  });

  it('spots an e-Transfer naming someone in the group', () => {
    const found = paybackSuggestions(
      [
        row({ id: 'in', amountCents: 120000, date: '2026-11-04', description: 'INTERAC E-TRANSFER FROM ALEX M' }),
        row({ id: 'out', amountCents: -4500, date: '2026-11-05', description: 'E-TRANSFER SENT MOREAU' }),
        row({ id: 'shop', amountCents: -4500, date: '2026-11-05', description: 'ALEX HARDWARE' }),
        row({ id: 'old', amountCents: 5000, date: '2026-08-01', description: 'E-TRANSFER ALEX' }),
      ],
      group,
      'me',
      '2026-11-10'
    );
    expect(found.map((s) => [s.row.id, s.from, s.to])).toEqual([
      ['out', 'me', 'rm'],
      ['in', 'rm', 'me'],
    ]);
  });
});

describe('categories', () => {
  it('adds the shared ones once, after the rest', () => {
    expect(missingSharedCategories([{ id: 'a', order: 4 }]).map((c) => [c.id, c.order])).toEqual([
      [SHARED_OTHERS_ID, 5],
      [SHARED_MINE_ID, 6],
    ]);
    expect(missingSharedCategories([{ id: SHARED_OTHERS_ID, order: 0 }, { id: SHARED_MINE_ID, order: 1 }])).toEqual([]);
  });

  it('guesses mine from a group’s label', () => {
    const cats = [
      { id: 'groceries', name: 'Groceries', group: 'needs' as const },
      { id: 'housing', name: 'Rent / mortgage', group: 'needs' as const },
      { id: 'salary', name: 'Rent income', group: 'income' as const },
    ];
    expect(guessCategory('groceries', cats)).toBe('groceries');
    expect(guessCategory('Rent', cats)).toBe('housing');
    expect(guessCategory('Boat', cats)).toBeNull();
  });
});

describe('moving out', () => {
  const moved: Group = { ...group, parties: { ...group.parties, rm: { ...group.parties.rm, until: '2026-11-15' } } };

  it('counts the days they lived there', () => {
    expect(daysPresent(moved.parties.rm, '2026-11')).toBe(15);
    expect(daysPresent(moved.parties.rm, '2026-12')).toBe(0);
    expect(daysPresent(moved.parties.rm, '2026-10')).toBe(31);
    expect(daysPresent(moved.parties.me, '2026-11')).toBe(30);
  });

  it('prorates a bill by days, and leaves them out of a month they weren’t there', () => {
    const nov = proratedSplit(group.defaultSplit, 240000, moved.parties, '2026-11')!;
    expect(sharesOf(nov, 240000)).toEqual({ me: 160000, rm: 80000 });
    expect(proratedSplit(group.defaultSplit, 240000, moved.parties, '2026-12')).toEqual({ mode: 'exact', parts: { me: 240000 } });
    expect(proratedSplit(group.defaultSplit, 240000, group.parties, '2026-11')).toBe(group.defaultSplit);
    const bill: Bill = { id: 'rent', name: 'Rent', cents: 240000, day: 1, payer: 'me', split: null, category: 'Rent', from: '2026-01', until: null, createdBy: 'u1', createdAt: 1 };
    expect(sharesOf(billExpense(bill, '2026-11', moved, 'u1', 1).split, 240000)).toEqual({ me: 160000, rm: 80000 });
  });

  it('prorates a bill split in exact amounts the same way, each amount weighted by the days', () => {
    const bill: Bill = { id: 'rent', name: 'Rent', cents: 240000, day: 1, payer: 'me', split: { mode: 'exact', parts: { me: 140000, rm: 100000 } }, category: 'Rent', from: '2026-01', until: null, createdBy: 'u1', createdAt: 1 };
    // November: $1,400 × 30 days to $1,000 × 15.
    expect(billExpense(bill, '2026-11', moved, 'u1', 1).split).toEqual({ mode: 'exact', parts: { me: 176842, rm: 63158 } });
    expect(billExpense(bill, '2026-12', moved, 'u1', 1).split).toEqual({ mode: 'exact', parts: { me: 240000 } });
    expect(billExpense(bill, '2026-11', group, 'u1', 1).split).toBe(bill.split);
  });

  it('leaves them out of new costs after they’ve gone, their part shared among the rest', () => {
    const gone: Group = { ...moved, parties: { ...moved.parties, rm: { ...moved.parties.rm, inactive: true } } };
    expect(splitOn(gone, '2026-11-20')).toEqual(equalSplit(['me']));
    expect(splitOn(gone, '2026-11-10')).toBe(gone.defaultSplit);
    const pct: Group = { ...gone, defaultSplit: { mode: 'percent', parts: { me: 5000, rm: 3000, biz: 2000 } } };
    expect(splitOn(pct, '2026-12-01')).toEqual({ mode: 'percent', parts: { me: 7143, biz: 2857 } });
  });
});

describe('reminders', () => {
  const bill: Bill = { id: 'rent', name: 'Rent', cents: 240000, day: 1, payer: 'me', split: null, category: 'Rent', from: '2026-01', until: null, createdBy: 'u1', createdAt: 1 };
  const internet: Bill = { ...bill, id: 'net', name: 'Internet', day: 28, payer: 'rm' };

  it('reminds me of the bills I pay that are late or due soon, not others’', () => {
    expect(billReminders([{ group, bills: [bill, internet], expenses: [] }], 'u1', '2026-11-10').map((r) => [r.bill.id, r.late])).toEqual([['rent', true]]);
    expect(billReminders([{ group, bills: [{ ...bill, day: 13 }], expenses: [] }], 'u1', '2026-11-10').map((r) => r.late)).toEqual([false]);
    expect(billReminders([{ group, bills: [{ ...bill, day: 20 }], expenses: [] }], 'u1', '2026-11-10')).toEqual([]);
    expect(billReminders([{ group, bills: [bill], expenses: [billExpense(bill, '2026-11', group, 'u1', 1)] }], 'u1', '2026-11-10')).toEqual([]);
  });
});

describe('statements', () => {
  it('lists a month’s costs with each share, payments and balances', () => {
    const text = monthStatementCsv(group, [expense(), expense({ id: 'e0', date: '2026-10-01' })], [{ id: 's', date: '2026-11-03', cents: 50000, from: 'rm', to: 'me', note: 'E-Transfer', createdBy: 'u1', createdAt: 1 }], '2026-11');
    const { rows } = parseCsvText(text);
    expect(rows[0]).toEqual(['House: November 2026']);
    // Shares by person, in the parties' order (people by name, then businesses).
    expect(rows).toContainEqual(['2026-11-01', 'Rent', 'Rent', '2400.00', 'Pavlo', '1200.00', '1200.00', '']);
    expect(rows).toContainEqual(['2026-11-03', 'Alex Moreau', 'Pavlo', '500.00', 'E-Transfer']);
    // Two months of rent, half each, less 500 paid back.
    expect(rows).toContainEqual(['Pavlo', '2400.00', '1200.00', '1900.00']);
  });

  it('lists a business’s loans by lender, repayments, and what’s still owed', () => {
    const loans = [expense({ id: 'l1', cents: 100000, paidBy: { me: 100000 }, split: equalSplit(['biz']) }), expense({ id: 'l2', date: '2026-11-02', cents: 50000, paidBy: { rm: 50000 }, split: equalSplit(['biz']), description: 'Hosting' })];
    const { rows } = parseCsvText(loanStatementCsv(group, 'biz', loans, [{ id: 's', date: '2026-11-05', cents: 20000, from: 'biz', to: 'rm', note: '', createdBy: 'u1', createdAt: 1 }]));
    expect(rows).toContainEqual(['2026-11-02', 'Alex Moreau', 'Hosting', '500.00', '']);
    expect(rows).toContainEqual(['2026-11-05', 'Alex Moreau', 'Repayment', '', '200.00']);
    expect(rows).toContainEqual(['Total', '1300.00']);
  });
});
