import { summarizeMonth } from '../budget';
import {
  accessibleBusinesses,
  businessOf,
  businessSpaceCategories,
  categoryFitsOwner,
  legacyBusinesses,
  missingBusinessCategories,
  moneyBeforeAppWith,
  needsCategory,
  ownerPatch,
  rowsToRefile,
  ruleId,
  rulesFor,
  ruleSide,
  toBusinessCategories,
  toPersonalCategories,
} from '../business';
import { categorize, isOwnName } from '../categorize';
import { BUSINESS_CATEGORIES, DEFAULT_TARGETS, defaultCategories, OWNER_CATEGORIES } from '../defaults';
import type { BusinessDoc, Category, Rule, RuleSide, Transaction } from '../types';

const personal = defaultCategories();
const withBusiness: Category[] = [...personal, ...missingBusinessCategories(personal)];
const accountsById = new Map([
  ['chq', { businessId: null }],
  ['biz', { businessId: 'acme' }],
  ['gone', { businessId: 'closed' }],
]);
const businesses = [{ id: 'acme' }];

describe('businessOf', () => {
  it('takes the account’s business, unless the transaction says otherwise', () => {
    expect(businessOf({ accountId: 'chq' }, accountsById, businesses)).toBeNull();
    expect(businessOf({ accountId: 'biz' }, accountsById, businesses)).toBe('acme');
    // A business expense paid with the personal card belongs to the business; a personal one on the business card doesn't.
    expect(businessOf({ accountId: 'chq', businessId: 'acme' }, accountsById, businesses)).toBe('acme');
    expect(businessOf({ accountId: 'biz', businessId: null }, accountsById, businesses)).toBeNull();
  });

  it('counts a deleted business’s money as personal, so it doesn’t vanish from both views', () => {
    expect(businessOf({ accountId: 'gone' }, accountsById, businesses)).toBeNull();
    expect(businessOf({ accountId: 'chq', businessId: 'closed' }, accountsById, businesses)).toBeNull();
  });
});

describe('business categories', () => {
  it('adds the T2125 categories once, numbered after the user’s own', () => {
    const added = missingBusinessCategories(personal);
    expect(added).toHaveLength(OWNER_CATEGORIES.length + BUSINESS_CATEGORIES.length);
    expect(added[0].order).toBe(personal.length);
    expect(added.filter((c) => c.group === 'business').every((c) => c.t2125?.line)).toBe(true);
    // Pay from the business is the household's income; money put into it is still the user's, lent.
    expect(added.filter((c) => c.group !== 'business').map((c) => [c.id, c.group])).toEqual([
      ['owner-draw', 'income'],
      ['owner-contribution', 'transfer'],
    ]);
    expect(missingBusinessCategories(withBusiness)).toEqual([]);
    expect(added.find((c) => c.id === 'biz-meals')?.t2125).toEqual({ line: '8523', kind: 'expense', deductiblePercent: 50 });
  });

  it('moves a business account’s rows onto business categories', () => {
    const rows = [{ categoryId: 'dining' }, { categoryId: 'phone-internet' }, { categoryId: 'groceries' }, { categoryId: 'cc-payment' }, { categoryId: 'biz-rent' }, { categoryId: null }];
    expect(toBusinessCategories(rows, withBusiness).map((r) => r.categoryId)).toEqual(['biz-meals', 'biz-phone', null, 'cc-payment', 'biz-rent', null]);
    // A linked transfer's side keeps the category linking gave it, a savings one too.
    expect(toBusinessCategories([{ categoryId: 'tfsa', transferId: 'other' }, { categoryId: 'owner-draw', transferId: 'x' }], withBusiness).map((r) => r.categoryId)).toEqual([
      'tfsa',
      'owner-draw',
    ]);
    // Before any business category exists there's nothing to map to.
    expect(toBusinessCategories([{ categoryId: 'dining' }], personal)[0].categoryId).toBeNull();
  });

  it('keeps a personal account’s imports off business categories', () => {
    // A rule learned from a business's row (a client lunch as meals) matches personal coffee too.
    const rows = [{ categoryId: 'biz-meals' }, { categoryId: 'dining' }, { categoryId: 'transfer' }, { categoryId: null }];
    expect(toPersonalCategories(rows, withBusiness).map((r) => r.categoryId)).toEqual([null, 'dining', 'transfer', null]);
  });

  it('counts personal money on a business category as needing a category, not as nothing', () => {
    // Left there by a deleted business, an account made personal, or "Belongs to: Personal".
    const tx = (id: string, amountCents: number, categoryId: string): Transaction => ({ id, accountId: 'chq', date: '2026-10-05', amountCents, description: id, categoryId, notes: '', source: 'manual', createdAt: 0 });
    const profile = { displayName: 'T', monthlyIncomeCents: null, targets: DEFAULT_TARGETS, createdAt: 0 };
    const s = summarizeMonth([tx('pay', 300000, 'salary'), tx('food', -10000, 'groceries'), tx('client', 500000, 'biz-sales'), tx('ads', -20000, 'biz-advertising')], withBusiness, profile, '2026-10', null);
    expect(s.incomeCents).toBe(300000);
    expect(s.groups.needs.spentCents).toBe(10000);
    expect([s.uncategorizedCount, s.uncategorizedInCents, s.uncategorizedOutCents]).toEqual([2, 500000, 20000]);
    expect(s.netCents).toBe(300000 + 500000 - 10000 - 20000);
  });

  it('agrees on what needs a category, by whose money it is', () => {
    const byId = new Map(withBusiness.map((c) => [c.id, c]));
    expect(needsCategory({ categoryId: 'biz-meals' }, byId, true)).toBe(true);
    expect(needsCategory({ categoryId: 'biz-meals' }, byId, false)).toBe(false);
    expect(needsCategory({ categoryId: 'dining' }, byId, true)).toBe(false);
    expect(needsCategory({ categoryId: 'deleted' }, byId, false)).toBe(true);
    expect(needsCategory({ categoryId: null }, byId, false)).toBe(true);
  });

  it('says which categories the editor keeps when whose money it is changes', () => {
    const byId = new Map(withBusiness.map((c) => [c.id, c]));
    expect(categoryFitsOwner('biz-meals', null, byId)).toBe(false);
    expect(categoryFitsOwner('dining', 'acme', byId)).toBe(false);
    expect(categoryFitsOwner('transfer', null, byId)).toBe(true);
    expect(categoryFitsOwner('transfer', 'acme', byId)).toBe(true);
    expect(categoryFitsOwner('biz-meals', 'acme', byId)).toBe(true);
    expect(categoryFitsOwner(null, null, byId)).toBe(true);
  });
});

describe('ownerPatch', () => {
  it('writes the owner the editor shows when the row doesn’t say it already', () => {
    // Following the account: nothing to write unless picked otherwise.
    expect(ownerPatch({ accountId: 'chq' }, 'chq', null, accountsById, businesses)).toEqual({});
    expect(ownerPatch({ accountId: 'chq' }, 'chq', 'acme', accountsById, businesses)).toEqual({ businessId: 'acme' });
    // Moved to the business account, following it.
    expect(ownerPatch({ accountId: 'chq' }, 'biz', 'acme', accountsById, businesses)).toEqual({});
    // An override, on the same account.
    expect(ownerPatch({ accountId: 'chq', businessId: 'acme' }, 'chq', 'acme', accountsById, businesses)).toEqual({});
    expect(ownerPatch({ accountId: 'chq', businessId: 'acme' }, 'chq', null, accountsById, businesses)).toEqual({ businessId: null });
    // New transactions.
    expect(ownerPatch(null, 'biz', 'acme', accountsById, businesses)).toEqual({});
    expect(ownerPatch(null, 'biz', null, accountsById, businesses)).toEqual({ businessId: null });
  });

  it('doesn’t keep an override made for the old account when the row moves', () => {
    const more = new Map([...accountsById, ['chq2', { businessId: null }]]);
    // A business expense on the personal card, moved to another personal card: the editor shows personal.
    const moved = { accountId: 'chq2', ...ownerPatch({ accountId: 'chq', businessId: 'acme' }, 'chq2', null, more, businesses) };
    expect(businessOf(moved, more, businesses)).toBeNull();
    // Moved to the business account: the business, written explicitly, which is harmless.
    expect(ownerPatch({ accountId: 'chq', businessId: 'acme' }, 'biz', 'acme', more, businesses)).toEqual({ businessId: 'acme' });
    // A personal purchase on the business card, moved to the personal card.
    expect(ownerPatch({ accountId: 'biz', businessId: null }, 'chq', null, more, businesses)).toEqual({ businessId: null });
  });
});

describe('own name with a middle initial', () => {
  it('matches "PAVLO A MEKHOV" to a name typed without the initial', () => {
    expect(isOwnName(['PAVLO', 'A', 'MEKHOV'], ['Pavlo Mekhov'])).toBe(true);
    expect(isOwnName(['PAVLO', 'M'], ['Pavlo Mekhov'])).toBe(true);
    expect(isOwnName(['PAVLO', 'A', 'SMITH'], ['Pavlo Mekhov'])).toBe(false);
  });
});

describe('rules for each side', () => {
  const byId = new Map(withBusiness.map((c) => [c.id, c]));
  const valid = new Set(byId.keys());
  // A rule as the editor saves it: on the side of its category, under that side's ID.
  const rule = (pattern: string, categoryId: string, createdAt = 1): Rule => ({ id: ruleId(pattern, ruleSide(categoryId, byId)), pattern, categoryId, createdAt });
  // Save into a rules collection keyed by ID, as both stores do: a second save with the same ID replaces.
  const save = (rules: Rule[], r: Rule) => [...rules.filter((x) => x.id !== r.id), r];
  // What an import for that side's account files the row as.
  const filed = (side: RuleSide, description: string, rules: Rule[]) => {
    const row = { categoryId: categorize(description, -1500, rulesFor(side, rules, byId), valid).categoryId };
    return (side === 'business' ? toBusinessCategories : toPersonalCategories)([row], withBusiness)[0].categoryId;
  };

  it('keeps the personal rule when one Tim Hortons is filed for the business', () => {
    let rules = [rule('TIM HORTONS', 'coffee')];
    rules = save(rules, rule('TIM HORTONS', 'biz-meals', 2));
    expect(rules.map((r) => [r.id, r.categoryId]).sort()).toEqual([
      ['business--tim-hortons', 'biz-meals'],
      ['tim-hortons', 'coffee'],
    ]);
    expect(filed('personal', 'TIM HORTONS #1234 TORONTO', rules)).toBe('coffee');
    expect(filed('business', 'TIM HORTONS #1234 TORONTO', rules)).toBe('biz-meals');
  });

  it('falls back to the built-in keywords when only the business has a rule for the merchant', () => {
    const rules = [rule('TIM HORTONS', 'biz-meals')];
    expect(filed('personal', 'TIM HORTONS #1234 TORONTO', rules)).toBe('coffee');
  });

  it('files Staples both ways without either side flipping the other', () => {
    let rules: Rule[] = [];
    rules = save(rules, rule('STAPLES', 'biz-supplies', 1));
    rules = save(rules, rule('STAPLES', 'gifts', 2));
    rules = save(rules, rule('STAPLES', 'biz-supplies', 3));
    expect(rules).toHaveLength(2);
    expect(filed('personal', 'STAPLES STORE 123', rules)).toBe('gifts');
    expect(filed('business', 'STAPLES STORE 123', rules)).toBe('biz-supplies');
  });

  it('shares a transfer rule between both sides, the latest word winning where a side has two', () => {
    expect(ruleSide('cc-payment', byId)).toBe('personal');
    let rules = [rule('PAYMENT THANK YOU', 'cc-payment')];
    expect(filed('personal', 'PAYMENT THANK YOU', rules)).toBe('cc-payment');
    expect(filed('business', 'PAYMENT THANK YOU', rules)).toBe('cc-payment');
    // The business filed it as a bank charge, later (from either side) as a transfer: the transfer stands.
    rules = [rule('PAYMENT THANK YOU', 'biz-interest', 1), rule('PAYMENT THANK YOU', 'transfer', 2)];
    expect(filed('business', 'PAYMENT THANK YOU', rules)).toBe('transfer');
    rules = [rule('PAYMENT THANK YOU', 'transfer', 1), rule('PAYMENT THANK YOU', 'biz-interest', 2)];
    expect(filed('business', 'PAYMENT THANK YOU', rules)).toBe('biz-interest');
    expect(filed('personal', 'PAYMENT THANK YOU', rules)).toBe('transfer');
  });

  it('keeps the IDs of rules saved before, and a business one never meets a personal slug', () => {
    expect(ruleId('TIM HORTONS', 'personal')).toBe('tim-hortons');
    expect(ruleId('BUSINESS TIM HORTONS', 'personal')).not.toBe(ruleId('TIM HORTONS', 'business'));
  });
});

describe('re-filing with a rule just learned', () => {
  const row = (id: string, patch: Partial<Transaction> = {}) => ({
    id,
    accountId: 'chq',
    description: 'E TRANSFER FROM PAVLO MEKHOV',
    categoryId: 'transfer' as string | null,
    ...patch,
  });
  const edited = row('edited');

  it('skips linked transfer sides, other owners, and rows filed some other way', () => {
    const siblings = [
      edited,
      row('loose'),
      row('blank', { categoryId: null }),
      row('linked', { transferId: 'tr1' }),
      row('biz', { accountId: 'biz' }),
      row('other', { categoryId: 'gifts' }),
      row('elsewhere', { description: 'TIM HORTONS' }),
    ];
    const ids = rowsToRefile(siblings, edited, 'E TRANSFER FROM PAVLO MEKHOV', null, accountsById, businesses).map((t) => t.id);
    expect(ids).toEqual(['loose', 'blank']);
    expect(rowsToRefile(siblings, edited, 'E TRANSFER FROM PAVLO MEKHOV', 'acme', accountsById, businesses).map((t) => t.id)).toEqual(['biz']);
  });
});

describe('shared businesses', () => {
  const member = (role: 'owner' | 'editor' | 'viewer') => ({ role, email: null, name: 'x', since: 0, addedBy: 'u1' });
  const doc = (id: string, patch: Partial<BusinessDoc> = {}): BusinessDoc => ({
    id,
    name: id,
    ownerUid: 'u1',
    ownerName: 'Pat',
    ownerNames: ['Pat'],
    members: { u1: member('owner') },
    memberUids: ['u1'],
    hst: null,
    registrationCovers: 1,
    status: 'active',
    createdAt: 1,
    schema: 1,
    ...patch,
  });

  it('shows a legacy profile’s businesses as the user’s own, with the profile’s registration and dismissed checks', () => {
    const hst = { registered: true };
    expect(legacyBusinesses({ displayName: 'Pat', businesses: [{ id: 'acme', name: 'Acme', revenueBasis: 'cash' }], hst, dismissedPaymentChecks: ['acme:p1'] }, 'u1')).toEqual([
      { id: 'acme', name: 'Acme', revenueBasis: 'cash', role: 'owner', ownerUid: 'u1', ownerName: 'Pat', hst, shared: false, dismissedPaymentChecks: ['acme:p1'] },
    ]);
    expect(legacyBusinesses({ displayName: 'Pat' }, 'u1')).toEqual([]);
  });

  it('gives a legacy business its money from before the app, kept in the profile’s own list', () => {
    const profile = {
      displayName: 'Pat',
      businesses: [{ id: 'acme', name: 'Acme' }, { id: 'beta', name: 'Beta' }],
      moneyBeforeApp: [{ id: 'acme', putInBeforeCents: 1250000, takenOutBeforeCents: 0 }],
    };
    const [acme, beta] = legacyBusinesses(profile, 'u1');
    expect([acme.putInBeforeCents, acme.takenOutBeforeCents]).toEqual([1250000, 0]);
    expect(beta).not.toHaveProperty('putInBeforeCents');
  });

  it('changes one business’s money before the app, keeping only the businesses still in the profile', () => {
    const profile = {
      businesses: [{ id: 'acme', name: 'Acme' }, { id: 'beta', name: 'Beta' }],
      moneyBeforeApp: [
        { id: 'gone', putInBeforeCents: 100 },
        { id: 'beta', putInBeforeCents: 500, takenOutBeforeCents: 20 },
      ],
    };
    expect(moneyBeforeAppWith(profile, 'acme', { putInBeforeCents: 1250000, takenOutBeforeCents: 0 })).toEqual([
      { id: 'beta', putInBeforeCents: 500, takenOutBeforeCents: 20 },
      { id: 'acme', putInBeforeCents: 1250000, takenOutBeforeCents: 0 },
    ]);
    // An amount not given stays as it was; both at nothing leaves no entry.
    expect(moneyBeforeAppWith(profile, 'beta', { takenOutBeforeCents: 40 })).toEqual([{ id: 'beta', putInBeforeCents: 500, takenOutBeforeCents: 40 }]);
    expect(moneyBeforeAppWith(profile, 'beta', { putInBeforeCents: 0, takenOutBeforeCents: 0 })).toEqual([]);
    // Never for a business that isn't there.
    expect(moneyBeforeAppWith(profile, 'gone', { putInBeforeCents: 1 })).toEqual([{ id: 'beta', putInBeforeCents: 500, takenOutBeforeCents: 20 }]);
  });

  it('lists the active businesses the user is a member of, oldest first, with their role and whose they are', () => {
    const docs = [
      doc('b', { createdAt: 2, revenueBasis: 'invoices', dismissedPaymentChecks: ['b:p'] }),
      doc('a', { createdAt: 1 }),
      doc('moving', { status: 'migrating' }),
      doc('gone', { status: 'rolledBack' }),
      doc('theirs', { createdAt: 3, ownerUid: 'u2', ownerName: 'Sam', ownerNames: ['Sam', 'Samuel Lee'], members: { u2: member('owner'), u1: member('viewer') } }),
      doc('left', { createdAt: 4, members: { u2: member('owner') } }),
    ];
    expect(accessibleBusinesses(docs, 'u1').map((b) => [b.id, b.role, b.shared, b.ownerName])).toEqual([
      ['a', 'owner', false, 'Pat'],
      ['b', 'owner', false, 'Pat'],
      ['theirs', 'viewer', true, 'Sam'],
    ]);
    expect(accessibleBusinesses(docs, 'u1')[1]).toEqual(expect.objectContaining({ revenueBasis: 'invoices', dismissedPaymentChecks: ['b:p'] }));
    expect(accessibleBusinesses(docs, 'u1')[0]).not.toHaveProperty('revenueBasis');
    // The owner's names, so the member's imports into it recognise the owner's own e-Transfers (namesFor).
    expect(accessibleBusinesses(docs, 'u1')[2].ownerNames).toEqual(['Sam', 'Samuel Lee']);
  });

  it('gives a new business’s space the T2125 categories and the user’s transfer ones, not pay from it', () => {
    const own = [...defaultCategories(), ...missingBusinessCategories(defaultCategories())];
    const space = businessSpaceCategories(own);
    expect(space.filter((c) => c.group === 'transfer').map((c) => c.id)).toEqual(['transfer', 'cc-payment']);
    expect(space.some((c) => c.id === 'biz-sales') && !space.some((c) => c.id.startsWith('owner-'))).toBe(true);
    expect(new Set(space.map((c) => c.order)).size).toBe(space.length);
  });

  it('gives it the user’s business categories as they are now, their own included, and the T2125 ones they lack', () => {
    const own: Category[] = [
      ...defaultCategories(),
      { id: 'software', name: 'Software', group: 'business', monthlyLimitCents: null, order: 40, t2125: { line: '8810', kind: 'expense' } },
      { id: 'biz-meals', name: 'Client meals', group: 'business', monthlyLimitCents: null, order: 41, t2125: { line: '8523', kind: 'expense' }, hst: 'exempt' },
    ];
    const space = businessSpaceCategories(own);
    expect(space.find((c) => c.id === 'software')).toEqual(own.at(-2));
    expect(space.find((c) => c.id === 'biz-meals')).toEqual(own.at(-1));
    expect(space.filter((c) => c.id === 'biz-meals')).toHaveLength(1);
    expect(space.filter((c) => c.group === 'business')).toHaveLength(BUSINESS_CATEGORIES.length + 1);
    // The defaults it lacks come after the user's.
    expect(Math.min(...space.filter((c) => c.id === 'biz-sales').map((c) => c.order))).toBeGreaterThan(41);
  });
});
