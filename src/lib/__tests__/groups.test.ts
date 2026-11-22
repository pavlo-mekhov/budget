import {
  allocate,
  balances,
  billDate,
  billExpense,
  billsFor,
  daysPresent,
  equalSplit,
  isValidBill,
  isValidExpense,
  isValidGroup,
  isValidSettlement,
  joinGroupParams,
  leftToPay,
  myParty,
  pairwiseDebts,
  partiesActedFor,
  partiesOf,
  partiesOn,
  presentOn,
  proratedSplit,
  readableGroup,
  repaymentPlan,
  settleUp,
  settleUpPlan,
  sharesOf,
  shownSplit,
  splitLabel,
  splitOn,
  splitProblem,
  type Bill,
  type Group,
  type GroupExpense,
  type Party,
  type Settlement,
} from '../groups';

const parties: Record<string, Party> = {
  me: { name: 'Pavlo', kind: 'person', uid: 'u1' },
  rm: { name: 'Alex', kind: 'person', uid: null },
  biz: { name: 'Studio', kind: 'business', uid: null, actingUid: 'u1', businessId: 'b1' },
};

const expense = (patch: Partial<GroupExpense> = {}): GroupExpense => ({
  id: 'e1',
  date: '2026-11-01',
  cents: 200000,
  description: 'Rent',
  category: 'Rent',
  paidBy: { me: 200000 },
  split: equalSplit(['me', 'rm']),
  createdBy: 'u1',
  createdAt: 1,
  ...patch,
});

const settlement = (patch: Partial<Settlement> = {}): Settlement => ({ id: 's1', date: '2026-11-03', cents: 100000, from: 'rm', to: 'me', note: '', createdBy: 'u2', createdAt: 2, ...patch });

describe('allocate and sharesOf', () => {
  it('splits a cent that doesn’t divide evenly by the largest remainder, so the parts add up', () => {
    expect(allocate(100, { a: 1, b: 1, c: 1 })).toEqual({ a: 34, b: 33, c: 33 });
    expect(Object.values(allocate(1001, { a: 3, b: 2 })).reduce((s, c) => s + c, 0)).toBe(1001);
  });

  it('splits by percent (basis points), shares and exact amounts', () => {
    expect(sharesOf({ mode: 'percent', parts: { me: 6000, rm: 4000 } }, 10000)).toEqual({ me: 6000, rm: 4000 });
    expect(sharesOf({ mode: 'shares', parts: { me: 3, rm: 2 } }, 1000)).toEqual({ me: 600, rm: 400 });
    expect(sharesOf({ mode: 'exact', parts: { me: 700, rm: 300 } }, 1000)).toEqual({ me: 700, rm: 300 });
  });

  it('refuses a split that doesn’t add up', () => {
    expect(sharesOf({ mode: 'percent', parts: { me: 6000, rm: 3000 } }, 1000)).toBeNull();
    expect(sharesOf({ mode: 'exact', parts: { me: 700, rm: 200 } }, 1000)).toBeNull();
    expect(sharesOf({ mode: 'equal', parts: { me: 0 } }, 1000)).toBeNull();
    expect(splitProblem({ mode: 'percent', parts: { me: 6000, rm: 3000 } }, 1000, parties)).toBe('The percentages add up to 90%, not 100%.');
    expect(splitProblem({ mode: 'exact', parts: { me: 700, rm: 200 } }, 1000, parties)).toBe('The amounts add up to 9.00, not 10.00.');
    expect(splitProblem(equalSplit(['ghost']), 1000, parties)).toBe('Someone in the split isn’t in the group any more.');
  });

  it('says how a cost is split', () => {
    const two = { me: parties.me, rm: parties.rm };
    expect(splitLabel(equalSplit(['me', 'rm']), two)).toBe('Equally');
    expect(splitLabel(equalSplit(['biz']), parties)).toBe('All Studio’s');
    expect(splitLabel({ mode: 'percent', parts: { me: 6000, rm: 4000 } }, parties)).toBe('Pavlo 60% · Alex 40%');
  });
});

describe('balances and settling up', () => {
  it('nets what each paid against their share, and settlements against that', () => {
    expect(balances(parties, [expense()], [])).toEqual({ me: 100000, rm: -100000, biz: 0 });
    expect(balances(parties, [expense()], [settlement()])).toEqual({ me: 0, rm: 0, biz: 0 });
  });

  it('leaves out a cost whose split or payments no longer add up', () => {
    expect(balances(parties, [expense({ split: { mode: 'exact', parts: { me: 1 } } })], [])).toEqual({ me: 0, rm: 0, biz: 0 });
    expect(balances(parties, [expense({ paidBy: { me: 1 } })], [])).toEqual({ me: 0, rm: 0, biz: 0 });
  });

  it('settles with the fewest payments', () => {
    const net = { a: 3000, b: -1000, c: -2000 };
    expect(settleUp(net)).toEqual([
      { from: 'c', to: 'a', cents: 2000 },
      { from: 'b', to: 'a', cents: 1000 },
    ]);
    expect(settleUp({ a: 0, b: 0 })).toEqual([]);
  });

  /** The plan for these costs and payments, then the balances and pair-by-pair debts once it's all recorded. */
  const settled = (ps: Record<string, Party>, costs: GroupExpense[], paid: Settlement[] = []) => {
    const plan = settleUpPlan(ps, balances(ps, costs, paid), pairwiseDebts(costs, paid));
    const after = [...paid, ...plan.map((d, i) => settlement({ id: `p${i}`, ...d }))];
    return { plan, net: balances(ps, costs, after), pairs: pairwiseDebts(costs, after) };
  };
  const settledUp = (ps: Record<string, Party>) => Object.fromEntries(Object.keys(ps).map((id) => [id, 0]));

  it('never has a business pay someone else’s debt, so its loans read settled once everyone is', () => {
    // The user paid for the business's laptop; Alex paid for a dinner the user shared.
    const costs = [
      expense({ id: 'laptop', cents: 100000, paidBy: { me: 100000 }, split: equalSplit(['biz']) }),
      expense({ id: 'dinner', cents: 20000, paidBy: { rm: 20000 }, split: equalSplit(['me', 'rm']) }),
    ];
    // Not settleUp's Studio → Alex $100: Studio owes Alex nothing.
    expect(settleUp(balances(parties, costs, []))).toContainEqual({ from: 'biz', to: 'rm', cents: 10000 });
    const { plan, net, pairs } = settled(parties, costs);
    expect(plan).toEqual([
      { from: 'biz', to: 'me', cents: 100000 },
      { from: 'me', to: 'rm', cents: 10000 },
    ]);
    expect(net).toEqual(settledUp(parties));
    expect(pairs).toEqual([]);
  });

  it('settles people alone with the fewest payments, as before', () => {
    const people = { a: parties.me, b: parties.rm, c: { name: 'Kim', kind: 'person' as const, uid: null } };
    const costs = [
      expense({ id: 'x', cents: 9000, paidBy: { a: 9000 }, split: equalSplit(['a', 'b', 'c']) }),
      expense({ id: 'y', cents: 6000, paidBy: { b: 6000 }, split: equalSplit(['b', 'c']) }),
    ];
    const net = balances(people, costs, []);
    expect(settleUpPlan(people, net, pairwiseDebts(costs, []))).toEqual(settleUp(net));
    expect(settled(people, costs).net).toEqual(settledUp(people));
  });

  it('settles two businesses each pair by pair, with each other too', () => {
    const two: Record<string, Party> = { ...parties, biz2: { name: 'Shop', kind: 'business', uid: null, actingUid: 'u2', businessId: 'b2' } };
    const costs = [
      expense({ id: 'a', cents: 50000, paidBy: { me: 50000 }, split: equalSplit(['biz']) }),
      expense({ id: 'b', cents: 30000, paidBy: { rm: 30000 }, split: equalSplit(['biz2']) }),
      expense({ id: 'c', cents: 20000, paidBy: { biz: 20000 }, split: equalSplit(['me', 'rm']) }),
      expense({ id: 'd', cents: 10000, paidBy: { biz2: 10000 }, split: equalSplit(['biz']) }),
      expense({ id: 'e', cents: 4000, paidBy: { me: 4000 }, split: equalSplit(['me', 'rm']) }),
    ];
    const { plan, net, pairs } = settled(two, costs, [settlement({ id: 'old', from: 'biz', to: 'me', cents: 5000 })]);
    expect(plan).toContainEqual({ from: 'biz', to: 'biz2', cents: 10000 });
    expect(net).toEqual(settledUp(two));
    expect(pairs).toEqual([]);
  });
});

describe('loans to a business', () => {
  const loans = [
    expense({ id: 'l1', cents: 120000, paidBy: { me: 120000 }, split: equalSplit(['biz']) }),
    expense({ id: 'l2', cents: 80000, paidBy: { rm: 80000 }, split: equalSplit(['biz']) }),
  ];

  it('owes each founder what they paid for it, pair by pair', () => {
    expect(pairwiseDebts(loans, [])).toEqual([
      { from: 'biz', to: 'me', cents: 120000 },
      { from: 'biz', to: 'rm', cents: 80000 },
    ]);
  });

  it('takes a repayment off its lender only', () => {
    expect(pairwiseDebts(loans, [settlement({ from: 'biz', to: 'rm', cents: 30000 })])).toEqual([
      { from: 'biz', to: 'me', cents: 120000 },
      { from: 'biz', to: 'rm', cents: 50000 },
    ]);
  });

  it('nets two people’s costs against each other', () => {
    const both = [expense(), expense({ id: 'e2', cents: 10000, paidBy: { rm: 10000 } })];
    expect(pairwiseDebts(both, [])).toEqual([{ from: 'rm', to: 'me', cents: 95000 }]);
  });

  it('shares what it can pay back in proportion to each loan, never more than owed', () => {
    const owed = pairwiseDebts(loans, []);
    expect(repaymentPlan(50000, owed)).toEqual([
      { from: 'biz', to: 'me', cents: 30000 },
      { from: 'biz', to: 'rm', cents: 20000 },
    ]);
    expect(repaymentPlan(999999, owed)).toEqual(owed);
    expect(repaymentPlan(0, owed)).toEqual([]);
  });
});

describe('bills', () => {
  const bill: Bill = { id: 'rent', name: 'Rent', cents: 200000, day: 31, payer: 'me', split: null, category: 'Rent', from: '2026-09', until: null, createdBy: 'u1', createdAt: 1 };
  const group: Pick<Group, 'defaultSplit'> = { defaultSplit: equalSplit(['me', 'rm']) };

  it('falls on a short month’s last day', () => {
    expect(billDate(bill, '2026-11')).toBe('2026-11-30');
    expect(billDate(bill, '2027-02')).toBe('2027-02-28');
  });

  it('is due, late or paid, and says what’s left', () => {
    const internet: Bill = { ...bill, id: 'net', name: 'Internet', cents: 8000, day: 5 };
    const due = billsFor('2026-11', [bill, internet], [], '2026-11-10');
    expect(due.map((s) => [s.bill.id, s.state])).toEqual([
      ['net', 'late'],
      ['rent', 'due'],
    ]);
    expect(leftToPay(due)).toBe(208000);
    const paid = billsFor('2026-11', [bill, internet], [billExpense(internet, '2026-11', group, 'u1', 5)], '2026-11-10');
    expect(paid[0].state).toBe('paid');
    expect(leftToPay(paid)).toBe(200000);
  });

  it('only comes in its months', () => {
    expect(billsFor('2026-08', [bill], [], '2026-08-01')).toEqual([]);
    expect(billsFor('2027-01', [{ ...bill, until: '2026-12' }], [], '2027-01-01')).toEqual([]);
  });

  it('becomes a cost with its payer and the group’s split, one per month', () => {
    const e = billExpense(bill, '2026-11', group, 'u2', 9, 210000);
    expect(e).toEqual(expect.objectContaining({ id: 'bill-rent-2026-11', cents: 210000, paidBy: { me: 210000 }, split: group.defaultSplit, billMonth: '2026-11', createdBy: 'u2' }));
    expect(isValidExpense(e)).toBe(true);
  });

  it('scales a split in exact amounts to a month that came to more or less than usual', () => {
    const internet: Bill = { ...bill, id: 'net', name: 'Internet', cents: 9000, split: { mode: 'exact', parts: { me: 5000, rm: 4000 } } };
    const withParties = { ...group, parties };
    // $95.00 this month: $50 : $40, largest remainder.
    const more = billExpense(internet, '2026-11', withParties, 'u1', 1, 9500);
    expect(more.split).toEqual({ mode: 'exact', parts: { me: 5278, rm: 4222 } });
    expect(splitProblem(more.split, 9500, parties)).toBeNull();
    expect(sharesOf(more.split, 9500)).toEqual({ me: 5278, rm: 4222 });
    const less = billExpense(internet, '2026-11', group, 'u1', 1, 8000);
    expect(less.split).toEqual({ mode: 'exact', parts: { me: 4444, rm: 3556 } });
    expect(isValidExpense(less)).toBe(true);
    // Its usual amount: the split as it is.
    expect(billExpense(internet, '2026-11', withParties, 'u1', 1).split).toBe(internet.split);
    expect(billExpense(internet, '2026-11', withParties, 'u1', 1, 9000).split).toBe(internet.split);
  });

  it('leaves out of bills anyone left out with no last day, as new costs do', () => {
    const house = { defaultSplit: equalSplit(['me', 'rm', 'sam']), parties: { ...parties, rm: { ...parties.rm, inactive: true, until: null }, sam: { name: 'Sam', kind: 'person' as const, uid: null } } };
    expect(daysPresent(house.parties.rm, '2026-11')).toBe(0);
    expect(daysPresent({ inactive: true, until: '2026-12-10' }, '2026-11')).toBe(30);
    const rent = billExpense({ ...bill, cents: 240000 }, '2026-11', house, 'u1', 1);
    expect(sharesOf(rent.split, 240000)).toEqual({ me: 120000, sam: 120000 });
    expect(sharesOf(splitOn(house, '2026-11-30'), 240000)).toEqual({ me: 120000, sam: 120000 });
    // A business left out, in a bill split by exact amounts: its part goes to the rest.
    const biz = { ...house, parties: { ...house.parties, rm: parties.rm, biz: { ...parties.biz, inactive: true, until: null } } };
    const split = billExpense({ ...bill, cents: 9000, split: { mode: 'exact', parts: { me: 3000, biz: 6000 } } }, '2026-11', biz, 'u1', 1).split;
    expect(sharesOf(split, 9000)).toEqual({ me: 9000 });
  });

  it('shares a bill as usual when no one in its split was there', () => {
    const gone = { defaultSplit: equalSplit(['me', 'rm']), parties: { me: parties.me, rm: { ...parties.rm, inactive: true, until: '2026-10-31' }, biz: { ...parties.biz, inactive: true, until: null } } };
    const e = billExpense({ ...bill, payer: 'me', split: { mode: 'exact', parts: { rm: 5000, biz: 4000 } } }, '2026-11', gone, 'u1', 1, 9500);
    expect(e.split).toEqual({ mode: 'exact', parts: { rm: 5278, biz: 4222 } });
    expect(isValidExpense(e)).toBe(true);
    expect(splitProblem(e.split, 9500, gone.parties)).toBeNull();
    expect(proratedSplit(equalSplit(['rm', 'biz']), 9000, gone.parties, '2026-11')).toEqual(equalSplit(['rm', 'biz']));
  });

  it('keeps in a cost from before a move-out whoever still lived there that day', () => {
    const sam: Party = { name: 'Sam', kind: 'person', uid: null, inactive: true, until: '2026-11-10' };
    const house = { defaultSplit: equalSplit(['me', 'rm', 'sam']), parties: { ...parties, sam, biz: { ...parties.biz, inactive: true, until: null } } };
    expect(presentOn(sam, '2026-11-08')).toBe(true);
    expect(presentOn(sam, '2026-11-10')).toBe(true);
    expect(presentOn(sam, '2026-11-11')).toBe(false);
    expect(presentOn(house.parties.biz, '2026-01-01')).toBe(false);
    expect(presentOn(undefined, '2026-11-11')).toBe(true);
    expect(sharesOf(splitOn(house, '2026-11-08'), 9000)).toEqual({ me: 3000, rm: 3000, sam: 3000 });
    expect(sharesOf(splitOn(house, '2026-11-22'), 9000)).toEqual({ me: 4500, rm: 4500 });
    const ids = (date: string, keep?: string[]) => partiesOn(house, date, keep).map((p) => p.id);
    expect(ids('2026-11-08')).toEqual(['rm', 'me', 'sam']);
    expect(ids('2026-11-22')).toEqual(['rm', 'me']);
    // Anyone already on it stays, a business left out among them.
    expect(ids('2026-11-22', ['sam', 'biz'])).toEqual(['rm', 'me', 'sam', 'biz']);
  });

  it('drops a moved-out person’s part where the usual split’s editor would count it unseen', () => {
    // Me 60% / Alex 40%; Alex moved out, Bea came: the editor shows Me and Bea.
    const usual = { mode: 'percent' as const, parts: { me: 6000, alex: 4000 } };
    const edited = { mode: 'percent' as const, parts: { ...shownSplit(usual, ['me', 'bea']).parts, me: 5000, bea: 5000 } };
    expect(edited.parts).toEqual({ me: 5000, bea: 5000 });
    expect(splitProblem(edited, 0, { me: parties.me, bea: { name: 'Bea', kind: 'person', uid: null } })).toBeNull();
    expect(shownSplit({ mode: 'exact', parts: { me: 100, alex: 50 } }, ['me'])).toEqual({ mode: 'exact', parts: { me: 100 } });
    // Equal and shares keep it: it charges them for their last month's days, and new costs leave them out.
    const shares = { mode: 'shares' as const, parts: { me: 1, alex: 1 } };
    expect(shownSplit(shares, ['me', 'bea'])).toBe(shares);
    expect(shownSplit(equalSplit(['me', 'alex']), ['me'])).toEqual(equalSplit(['me', 'alex']));
    // Everyone shown: as it is.
    expect(shownSplit(usual, ['me', 'alex', 'bea'])).toBe(usual);
  });
});

describe('who the user is', () => {
  it('finds their party and the businesses they act for', () => {
    expect(myParty({ parties }, 'u1')).toBe('me');
    expect(myParty({ parties }, 'u9')).toBeNull();
    expect(partiesActedFor({ parties }, 'u1')).toEqual(['me', 'biz']);
  });
});

describe('validation', () => {
  const group: Omit<Group, 'id'> = { name: 'House', createdBy: 'u1', createdAt: 1, memberUids: ['u1'], parties, defaultSplit: equalSplit(['me', 'rm']) };

  it('accepts what the app writes', () => {
    expect(isValidGroup(group)).toBe(true);
    expect(isValidExpense(expense())).toBe(true);
    expect(isValidSettlement(settlement())).toBe(true);
    expect(isValidSettlement(settlement({ covers: ['s1'] }))).toBe(true);
  });

  it('refuses a split naming someone not in the group, or payments that don’t add up', () => {
    expect(isValidGroup({ ...group, defaultSplit: equalSplit(['ghost']) })).toBe(false);
    expect(isValidExpense(expense({ paidBy: { me: 100 } }))).toBe(false);
    expect(isValidSettlement(settlement({ from: 'me', to: 'me' }))).toBe(false);
    expect(isValidSettlement(settlement({ covers: [''] }))).toBe(false);
    expect(isValidBill({ name: 'Rent', cents: 1, day: 32, payer: 'me', split: null, category: '', from: '2026-01', until: null, createdBy: 'u1', createdAt: 1 })).toBe(false);
  });

  it('reads a group without a party out of shape, so the rest still works', () => {
    const bad = { ...group, parties: { ...parties, z: null, y: { kind: 'person', uid: 'u2' }, 'a.b': { name: 'Dot', kind: 'person', uid: null } } } as unknown as Omit<Group, 'id'>;
    const read = readableGroup(bad);
    expect(read.parties).toEqual(parties);
    expect(myParty(read, 'u1')).toBe('me');
    expect(partiesOf(read).map((p) => p.id)).toEqual(['rm', 'me', 'biz']);
    expect(readableGroup({ ...group, parties: null } as unknown as Omit<Group, 'id'>).parties).toEqual({});
  });

  it('reads a join link’s parameters', () => {
    expect(joinGroupParams('g1', 'a'.repeat(32))).toEqual({ groupId: 'g1', token: 'a'.repeat(32) });
    expect(joinGroupParams('g1', 'short')).toBeNull();
    expect(joinGroupParams(undefined, 'a'.repeat(32))).toBeNull();
  });
});
