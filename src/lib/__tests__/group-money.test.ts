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
  paybackSince,
  paybackSuggestions,
  paymentFiling,
  paymentMatches,
  recordedRepayments,
  repaymentLeft,
  rowMatches,
  settlesWith,
  SHARED_MINE_ID,
  SHARED_OTHERS_ID,
  strandedFiling,
  strandedRows,
  unlinkedFiling,
  type RowFiling,
} from '../group-money';
import { balances, billExpense, daysPresent, equalSplit, pairwiseDebts, proratedSplit, sharesOf, splitOn, type Bill, type Group, type GroupExpense, type Settlement } from '../groups';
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
    { id: 'utilities', name: 'Utilities', group: 'needs', monthlyLimitCents: null, order: 3 },
  ];
  const profile = { monthlyIncomeCents: null, targets: { needs: 50, wants: 30, savings: 20 } };
  const filed = (t: Transaction, f: RowFiling | null): Transaction => ({ ...t, categoryId: f!.categoryId, businessId: f!.businessId, splits: f!.splits ?? undefined, noOtherSide: f!.noOtherSide });
  const at = (iso: string) => new Date(`${iso}T12:00:00`).getTime();
  /** What the budget counts as needs over these months: my rows (as parts) and my shares of the others' costs. */
  const needs = (rows: Transaction[], expenses: GroupExpense[], months: string[], g: Group = group) => {
    const parts = [...expandSplits(rows), ...myShareParts([{ group: g, expenses }], 'u1', cats)];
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
    const parts = myShareParts([{ group, expenses: [expense({ paidBy: { rm: 240000 } }), groceries, mixed] }, { group: { ...group, id: 'g2' }, expenses: null }], 'u1', cats);
    expect(parts.map((p) => [p.date, p.amountCents, p.categoryId, p.description])).toEqual([
      ['2026-11-01', -120000, 'housing', 'Rent'],
      ['2026-11-04', -4500, SHARED_MINE_ID, 'Costco'],
    ]);
    expect(parts.every((p) => isSharePartId(p.id) && p.accountId === '' && !partOf(p.id))).toBe(true);
    expect(() => assertRowId(parts[0].id)).toThrow(/share of a shared group/);
    expect(myShareParts([{ group, expenses: [groceries] }], 'someone-else', cats)).toEqual([]);
  });

  it('counts a cost from before I joined on its own day', () => {
    const sep = expense({ id: 'sep', date: '2026-09-01', paidBy: { rm: 240000 } });
    const oct = expense({ id: 'oct', date: '2026-10-01', paidBy: { rm: 240000 } });
    const joined: Group = { ...group, createdAt: at('2026-08-01'), parties: { ...group.parties, me: { ...group.parties.me, joinedAt: at('2026-10-15') } } };
    expect(myShareParts([{ group: joined, expenses: [sep, oct] }], 'u1', cats).map((p) => [p.date, p.amountCents])).toEqual([
      ['2026-09-01', -120000],
      ['2026-10-01', -120000],
    ]);
    expect(needs([], [sep, oct], ['2026-09'], joined)).toBe(120000);
  });

  it('counts the maker’s share of costs from before the group was made, and a payback for them is settling up', () => {
    // Made today; last week I paid $200 of hydro (linked), Alex $100 of groceries, and Alex paid me back the $50 net.
    const made: Group = { ...group, createdAt: at('2026-11-22') };
    const hydro = expense({ id: 'hydro', date: '2026-11-15', cents: 20000, description: 'Hydro', category: 'Utilities', paidBy: { me: 20000 } });
    const food = expense({ id: 'food', date: '2026-11-14', cents: 10000, description: 'Groceries', category: 'Food', paidBy: { rm: 10000 } });
    const back: Settlement = { id: 'p1', date: '2026-11-20', cents: 5000, from: 'rm', to: 'me', note: '', createdBy: 'u1', createdAt: 1 };
    const hydroRow = row({ id: 'hydro-row', date: '2026-11-15', amountCents: -20000, description: 'TORONTO HYDRO', categoryId: 'utilities' });
    const linked = filed(hydroRow, costFiling(hydroRow, hydro, 'me', made, 'utilities', new Set()));
    const deposit = filed(row({ id: 'deposit', date: '2026-11-20', amountCents: 5000, description: 'E-TRANSFER ALEX', categoryId: null }), paymentFiling(back, 'me'));
    expect(deposit).toMatchObject({ categoryId: SHARED_OTHERS_ID, noOtherSide: true });
    const parts = [...expandSplits([linked, deposit]), ...myShareParts([{ group: made, expenses: [hydro, food] }], 'u1', cats)];
    const onCategory = (id: string) => parts.filter((p) => p.categoryId === id).reduce((s, p) => s + p.amountCents, 0);
    expect(onCategory('utilities')).toBe(-10000);
    expect(onCategory(SHARED_MINE_ID)).toBe(-5000);
    expect(needs([linked, deposit], [hydro, food], ['2026-11'], made)).toBe(15000);
    // It agrees with the balances: all square once Alex has paid.
    expect(balances(made.parties, [hydro, food], [back]).me).toBe(0);
  });
});

describe('costs I paid with no bank row linked', () => {
  const costco = expense({ id: 'costco', date: '2026-11-10', cents: 10000, description: 'Costco', paidBy: { me: 10000 } });
  const bank = row({ id: 'b1', date: '2026-11-12', amountCents: -10000, description: 'COSTCO' });

  it('are offered with the row that may be each, one row per cost', () => {
    const twin = expense({ id: 'twin', date: '2026-11-09', cents: 10000, paidBy: { me: 10000 } });
    expect(costLinkSuggestions([twin, costco], 'me', 'u1', [bank]).map((s) => [s.expense.id, s.row.id])).toEqual([['costco', 'b1']]);
  });

  it('leave out what’s linked already, paid by someone else or together, or all mine', () => {
    const cases = [
      expense({ ...costco, bankLinks: { u1: linkOf(bank) } }),
      expense({ ...costco, paidBy: { rm: 10000 } }),
      expense({ ...costco, paidBy: { me: 5000, rm: 5000 } }),
      expense({ ...costco, split: equalSplit(['me']) }),
    ];
    for (const e of cases) expect(costLinkSuggestions([e], 'me', 'u1', [bank])).toEqual([]);
  });

  it('linked, counts only my share, and the payback for the rest is settling up', () => {
    const cats: Category[] = [
      { id: 'groceries', name: 'Groceries', group: 'needs', monthlyLimitCents: null, order: 0 },
      { id: SHARED_OTHERS_ID, name: 'Others’ share of shared costs', group: 'transfer', monthlyLimitCents: null, order: 1 },
    ];
    const [s] = costLinkSuggestions([costco], 'me', 'u1', [{ ...bank, categoryId: 'groceries' }]);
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

  const etransfers = [
    row({ id: 'in', amountCents: 120000, date: '2026-11-04', description: 'INTERAC E-TRANSFER FROM ALEX M' }),
    row({ id: 'out', amountCents: -4500, date: '2026-11-05', description: 'E-TRANSFER SENT MOREAU' }),
    row({ id: 'shop', amountCents: -4500, date: '2026-11-05', description: 'ALEX HARDWARE' }),
    row({ id: 'old', amountCents: 5000, date: '2026-08-01', description: 'E-TRANSFER ALEX' }),
  ];

  it('spots an e-Transfer naming someone in the group', () => {
    // No history yet: the last 45 days.
    const found = paybackSuggestions(etransfers, group, 'me', '2026-11-10', paybackSince([], '2026-11-10'), 'u1', new Set(['b1']), []);
    expect(found.map((s) => [s.row.id, s.from, s.to])).toEqual([
      ['out', 'me', 'rm'],
      ['in', 'rm', 'me'],
    ]);
  });

  it('looks back as far as my groups’ costs and payments go, for payments from before I joined', () => {
    const since = paybackSince([expense({ date: '2026-07-20' }), { date: '2026-10-01' }], '2026-11-10');
    expect(since).toBe('2026-07-20');
    expect(paybackSuggestions(etransfers, group, 'me', '2026-11-10', since, 'u1', new Set(['b1']), []).map((s) => s.row.id)).toEqual(['out', 'in', 'old']);
    // Never less than the last 45 days.
    expect(paybackSince([{ date: '2026-11-01' }], '2026-11-10')).toBe('2026-09-26');
  });

  // Alex (u2) recorded the e-Transfer from their side; mine is the same money coming in.
  const theirs: Settlement = { id: 'p1', date: '2026-11-03', cents: 120000, from: 'rm', to: 'me', note: 'E-Transfer', bankLinks: { u2: linkOf(row({ id: 'alex-row' })) }, createdBy: 'u2', createdAt: 1 };

  it('finds a payment recorded already from the other side', () => {
    expect(paymentMatches([theirs], { from: 'rm', to: 'me', cents: 120000, date: '2026-11-04' }, 'u1').map((s) => s.id)).toEqual(['p1']);
    // One I recorded without my bank row (it hadn't come in yet) is the same money too.
    const mineUnlinked = { ...theirs, id: 'p2', date: '2026-11-06', bankLinks: undefined, createdBy: 'u1' };
    expect(paymentMatches([mineUnlinked, theirs], { from: 'rm', to: 'me', cents: 120000, date: '2026-11-04' }, 'u1').map((s) => s.id)).toEqual(['p1', 'p2']);
  });

  it('doesn’t take another payment for it', () => {
    const at = { from: 'rm', to: 'me', cents: 120000, date: '2026-11-04' };
    // The other way, another amount, too far apart, or my own row linked already.
    expect(paymentMatches([theirs], { ...at, from: 'me', to: 'rm' }, 'u1')).toEqual([]);
    expect(paymentMatches([theirs], { ...at, cents: 120001 }, 'u1')).toEqual([]);
    expect(paymentMatches([theirs], { ...at, date: '2026-11-14' }, 'u1')).toEqual([]);
    expect(paymentMatches([theirs], { ...at, date: '2026-11-13' }, 'u1').map((s) => s.id)).toEqual(['p1']);
    expect(paymentMatches([{ ...theirs, bankLinks: { ...theirs.bankLinks, u1: linkOf(row({ id: 'other' })) } }], at, 'u1')).toEqual([]);
    expect(paymentMatches([theirs], at, 'u2')).toEqual([]);
  });

  it('offers to link an e-Transfer recorded already, not record it again', () => {
    const twice = [...etransfers, row({ id: 'in2', amountCents: 120000, date: '2026-11-05', description: 'INTERAC E-TRANSFER FROM ALEX M' })];
    const found = paybackSuggestions(twice, group, 'me', '2026-11-10', paybackSince([], '2026-11-10'), 'u1', new Set(['b1']), [theirs]);
    // Each payment for one row: the second $1,200 from Alex is another payment.
    expect(found.map((s) => [s.row.id, s.payment?.id ?? null])).toEqual([
      ['out', null],
      ['in2', null],
      ['in', 'p1'],
    ]);
    // Linked rather than recorded again, it counts once: what I paid is paid back, and we're square.
    const rent = expense();
    expect(balances(group.parties, [rent], [theirs]).me).toBe(0);
    expect(balances(group.parties, [rent], [theirs, { ...theirs, id: 'p2', bankLinks: { u1: linkOf(row({ id: 'in' })) } }]).me).toBe(-120000);
  });

  // Studio, run by Pavlo (u1), seen by Sam (u2): money between Sam and Studio is Sam's own, settling up.
  const studio: Group = {
    ...group,
    memberUids: ['u1', 'u2'],
    parties: { me: group.parties.me, sam: { name: 'Sam', kind: 'person', uid: 'u2' }, biz: group.parties.biz },
  };
  const studioRows = [
    row({ id: 'repaid', amountCents: 200000, date: '2026-11-06', description: 'E-TRANSFER FROM STUDIO INC' }),
    row({ id: 'share', amountCents: -10000, date: '2026-11-07', description: 'INTERAC E-TRANSFER STUDIO' }),
  ];

  it('settles up with a business someone else runs, not one I run or own', () => {
    expect(settlesWith(studio.parties.biz, 'u2', new Set())).toBe(true);
    expect(settlesWith(studio.parties.sam, 'u1', new Set(['b1']))).toBe(true);
    expect(settlesWith(studio.parties.biz, 'u1', new Set(['b1']))).toBe(false);
    // One I own that nobody acts for any more (I was removed and came back) is still my own books.
    expect(settlesWith({ ...studio.parties.biz, actingUid: null }, 'u1', new Set(['b1']))).toBe(false);
    expect(settlesWith(undefined, 'u2', new Set())).toBe(false);
  });

  it('offers an e-Transfer with a business someone else runs, and it’s settling up', () => {
    const found = paybackSuggestions(studioRows, studio, 'sam', '2026-11-10', paybackSince([], '2026-11-10'), 'u2', new Set(), []);
    expect(found.map((s) => [s.row.id, s.from, s.to])).toEqual([
      ['share', 'sam', 'biz'],
      ['repaid', 'biz', 'sam'],
    ]);
    for (const s of found) expect(paymentFiling(s, 'sam')).toMatchObject({ categoryId: SHARED_OTHERS_ID, noOtherSide: true });
    // Not to the one running it: that's between its books and theirs.
    expect(paybackSuggestions(studioRows, studio, 'me', '2026-11-10', paybackSince([], '2026-11-10'), 'u1', new Set(['b1']), [])).toEqual([]);
  });

  describe('Studio paying back its loans', () => {
    // It owes Pavlo and Sam $1,000 each; it sent each $500, and Sam recorded his from his side first.
    const loans = [
      expense({ id: 'l1', cents: 100000, paidBy: { me: 100000 }, split: equalSplit(['biz']) }),
      expense({ id: 'l2', cents: 100000, paidBy: { sam: 100000 }, split: equalSplit(['biz']) }),
    ];
    const sams: Settlement = { id: 's1', date: '2026-11-20', cents: 50000, from: 'biz', to: 'sam', note: 'E-Transfer', bankLinks: { u2: linkOf(row({ id: 'sam-row' })) }, createdBy: 'u2', createdAt: 1 };

    it('finds what a lender recorded from their side, not what I did, nor long ago', () => {
      const mine = { ...sams, id: 's2', createdBy: 'u1' };
      const old = { ...sams, id: 's3', date: '2026-11-01' };
      expect(recordedRepayments([sams, mine, old], 'biz', '2026-11-22', 'u1').map((s) => s.id)).toEqual(['s1']);
      expect(recordedRepayments([sams], 'me', '2026-11-22', 'u1')).toEqual([]);
    });

    it('records only the rest of a repayment a lender recorded part of, so it counts once', () => {
      const recorded = recordedRepayments([sams], 'biz', '2026-11-22', 'u1');
      const { payments, counted } = repaymentLeft(100000, 'biz', loans, [sams], recorded);
      expect(counted.map((s) => s.id)).toEqual(['s1']);
      expect(payments).toEqual([{ from: 'biz', to: 'me', cents: 50000 }]);
      // $1,000 repaid in all: $500 still owed to each.
      const all = [sams, ...payments.map((d, i) => ({ ...sams, ...d, id: `n${i}`, createdBy: 'u1' }))];
      expect(pairwiseDebts(loans, all)).toEqual([
        { from: 'biz', to: 'me', cents: 50000 },
        { from: 'biz', to: 'sam', cents: 50000 },
      ]);
      // Paying no more than was recorded already leaves nothing to record.
      expect(repaymentLeft(50000, 'biz', loans, [sams], recorded).payments).toEqual([]);
      // Told it's other money, it's all recorded, shared by what's left of each loan.
      expect(repaymentLeft(60000, 'biz', loans, [sams], []).payments).toEqual([
        { from: 'biz', to: 'me', cents: 40000 },
        { from: 'biz', to: 'sam', cents: 20000 },
      ]);
    });

    it('takes in a lender paid back in full, but not money to someone it owed nothing', () => {
      const full = { ...sams, cents: 100000 };
      expect(repaymentLeft(150000, 'biz', loans, [full], [full]).payments).toEqual([{ from: 'biz', to: 'me', cents: 50000 }]);
      const other = { ...sams, to: 'rm' };
      const { payments, counted } = repaymentLeft(100000, 'biz', loans, [other], [other]);
      expect(counted).toEqual([]);
      expect(payments).toEqual([
        { from: 'biz', to: 'me', cents: 50000 },
        { from: 'biz', to: 'sam', cents: 50000 },
      ]);
    });

    // What RepayForm writes: the rest, each payment saying which recorded ones it took in.
    const payBack = (all: Settlement[], cents: number, date: string, id: string): Settlement[] => {
      const { payments, counted } = repaymentLeft(cents, 'biz', loans, all, recordedRepayments(all, 'biz', date, 'u1'));
      const covers = counted.length ? { covers: counted.map((s) => s.id) } : {};
      return [...all, ...payments.map((d, i) => ({ ...d, id: `${id}-${i}`, date, note: 'Loan repayment', ...covers, createdBy: 'u1', createdAt: 2 }))];
    };

    it('takes in a recorded payment once, however many repayments follow it', () => {
      const sam200 = { ...sams, cents: 20000 };
      const first = payBack([sam200], 60000, '2026-11-21', 'a');
      expect(first.slice(1).map((s) => [s.to, s.cents, s.covers])).toEqual([
        ['me', 30000, ['s1']],
        ['sam', 10000, ['s1']],
      ]);
      // A second one inside the window: Sam's $200 is part of the first, not this one.
      expect(recordedRepayments(first, 'biz', '2026-11-22', 'u1')).toEqual([]);
      const second = payBack(first, 30000, '2026-11-22', 'b');
      // $900 repaid in all: $550 still owed to each.
      expect(pairwiseDebts(loans, second)).toEqual([
        { from: 'biz', to: 'me', cents: 55000 },
        { from: 'biz', to: 'sam', cents: 55000 },
      ]);
      // Undoing the first frees it again.
      expect(recordedRepayments([sam200], 'biz', '2026-11-22', 'u1').map((s) => s.id)).toEqual(['s1']);
    });

    it('takes in what a lender records after a repayment, in the next one', () => {
      const first = payBack([{ ...sams, cents: 20000 }], 60000, '2026-11-21', 'a');
      const later: Settlement = { ...sams, id: 's9', date: '2026-11-22', cents: 10000, createdAt: 3 };
      expect(recordedRepayments([...first, later], 'biz', '2026-11-23', 'u1').map((s) => s.id)).toEqual(['s9']);
      const next = payBack([...first, later], 30000, '2026-11-23', 'b');
      expect(next.slice(first.length + 1).every((s) => s.covers?.join() === 's9')).toBe(true);
      // $900 repaid in all, Sam's $100 once.
      expect(pairwiseDebts(loans, next).reduce((sum, d) => sum + d.cents, 0)).toBe(110000);
    });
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
