import { summarizeMonth } from '../budget';
import { missingBusinessCategories } from '../business';
import { categorize, eTransferName, isOwnName } from '../categorize';
import { DEFAULT_TARGETS, defaultCategories } from '../defaults';
import { findCrossFormatRows } from '../imports';
import { findOneSidedTransfers, findTransferPairs, freeDanglingLinks, freedSide, freePartners, linkCategory, looksLikeOwnTransfer, otherSide, partnerIdsOutside } from '../transfers';
import type { Transaction } from '../types';

const categories = defaultCategories();
const validIds = new Set(categories.map((c) => c.id));

const tx = (id: string, accountId: string, date: string, amountCents: number, description = id, patch: Partial<Transaction> = {}): Transaction => ({
  id,
  accountId,
  date,
  amountCents,
  description,
  categoryId: null,
  notes: '',
  source: 'csv',
  createdAt: 0,
  ...patch,
});

describe('findTransferPairs', () => {
  it('pairs equal and opposite amounts in two accounts, a few days apart', () => {
    const out = tx('pay', 'chq', '2026-10-01', -50000, 'VISA PAYMENT');
    const inn = tx('rcv', 'visa', '2026-10-03', 50000, 'PAYMENT THANK YOU');
    expect(findTransferPairs([out, inn])).toEqual([{ out, in: inn, days: 2 }]);
  });

  it('skips the same account, more than 4 days apart, linked ones and ones marked not a transfer', () => {
    expect(findTransferPairs([tx('a', 'chq', '2026-10-01', -500), tx('b', 'chq', '2026-10-01', 500)])).toEqual([]);
    expect(findTransferPairs([tx('a', 'chq', '2026-10-01', -500), tx('b', 'sav', '2026-10-06', 500)])).toEqual([]);
    expect(findTransferPairs([tx('a', 'chq', '2026-10-01', -500, 'x', { transferId: 'z' }), tx('b', 'sav', '2026-10-01', 500)])).toEqual([]);
    expect(findTransferPairs([tx('a', 'chq', '2026-10-01', -500), tx('b', 'sav', '2026-10-01', 500, 'x', { notTransfer: true })])).toEqual([]);
  });

  it('skips a row split in parts: its parts are spending, not one movement of money', () => {
    const splits = [
      { amountCents: -300, categoryId: 'groceries' },
      { amountCents: -200, categoryId: 'shopping' },
    ];
    expect(findTransferPairs([tx('a', 'chq', '2026-10-01', -500, 'x', { splits }), tx('b', 'sav', '2026-10-01', 500)])).toEqual([]);
    // An emptied split is a plain row again.
    expect(findTransferPairs([tx('a', 'chq', '2026-10-01', -500, 'x', { splits: [] }), tx('b', 'sav', '2026-10-01', 500)])).toHaveLength(1);
  });

  it('uses each transaction once: the closest dates first, then the ones that say transfer', () => {
    const out1 = tx('o1', 'chq', '2026-10-01', -10000, 'TRANSFER TO SAVINGS');
    const out2 = tx('o2', 'chq', '2026-10-03', -10000, 'LOBLAWS');
    const in1 = tx('i1', 'sav', '2026-10-03', 10000, 'TRANSFER FROM CHEQUING');
    // in1 is 0 days from out2 but 2 from out1: closest wins, even though out1 says transfer.
    expect(findTransferPairs([out1, out2, in1]).map((p) => [p.out.id, p.in.id])).toEqual([['o2', 'i1']]);
    // On the same distance, the one that says transfer wins.
    const out3 = tx('o3', 'chq', '2026-10-03', -10000, 'INTERNET TRANSFER');
    expect(findTransferPairs([out2, out3, in1]).map((p) => [p.out.id, p.in.id])).toEqual([['o3', 'i1']]);
  });

  it('skips a pair the user dismissed, leaving both sides free to pair with others', () => {
    const payment = tx('pay', 'chq', '2026-10-01', -100000, 'CIBC VISA PAYMENT');
    const rent = tx('rent', 'chq', '2026-10-02', -100000, 'E-TRANSFER SENT JOHN LANDLORD', { notTransferWith: ['rcv'] });
    const received = tx('rcv', 'visa', '2026-10-02', 100000, 'PAYMENT THANK YOU', { notTransferWith: ['rent'] });
    expect(findTransferPairs([payment, rent, received]).map((p) => [p.out.id, p.in.id])).toEqual([['pay', 'rcv']]);
    // Either side remembering it is enough.
    expect(findTransferPairs([{ ...rent, notTransferWith: undefined }, received])).toEqual([]);
  });
});

describe('own names', () => {
  const own = ['Pavlo Mekhov'];

  it('reads the other person’s name from an e-Transfer', () => {
    expect(eTransferName('Interac e-transfer sent from RYAN X')).toEqual(['RYAN', 'X']);
    expect(eTransferName('LOBLAWS #1029')).toBeNull();
  });

  it('reads the name after a bank channel and a reference number, as CIBC’s CSV is thought to word it', () => {
    expect(eTransferName('Internet Banking E-TRANSFER 105467123456 John Smith')).toEqual(['JOHN', 'SMITH']);
    expect(eTransferName('INTERNET BANKING E-TRANSFER 105467123456 JOHN')).toEqual(['JOHN']);
    expect(eTransferName('online banking Interac e-Transfer sent from Ryan X')).toEqual(['RYAN', 'X']);
    expect(eTransferName('Telephone Banking E-TRANSFER 105467123456 John Smith')).toEqual(['JOHN', 'SMITH']);
    expect(eTransferName('Web Banking E-TRANSFER 105467123456 John Smith')).toEqual(['JOHN', 'SMITH']);
    // A transfer between the user's own CIBC accounts, and a bill payment, have no one's name.
    expect(eTransferName('Internet Banking INTERNET TRANSFER 000000123456')).toBeNull();
    expect(eTransferName('Internet Banking BILL PAYMENT 000000123456 ROGERS')).toBeNull();
    expect(eTransferName('INTERNET BANKING')).toBeNull();
  });

  it('files a CIBC e-Transfer to or from the user as a transfer, and spots CIBC’s own-account transfers', () => {
    expect(categorize('Internet Banking E-TRANSFER 105467123456 Pavlo Mekhov', 50000, [], validIds, own).categoryId).toBe('transfer');
    expect(categorize('Internet Banking E-TRANSFER 105467123456 John Smith', 50000, [], validIds, own).categoryId).toBeNull();
    expect(looksLikeOwnTransfer('Internet Banking E-TRANSFER 105467123456 Pavlo Mekhov', own)).toBe(true);
    expect(looksLikeOwnTransfer('Internet Banking INTERNET TRANSFER 000000123456', own)).toBe(true);
    expect(looksLikeOwnTransfer('Internet Banking E-TRANSFER 105467123456 John Smith', own)).toBe(false);
  });

  it('knows the user’s name however the bank prints it, but not a first name alone', () => {
    expect(isOwnName(['PAVLO', 'MEKHOV'], own)).toBe(true);
    expect(isOwnName(['PAVLO', 'M'], own)).toBe(true);
    expect(isOwnName(['MEKHOV', 'PAVLO'], own)).toBe(true);
    expect(isOwnName(['PAVLO'], own)).toBe(false);
    expect(isOwnName(['PAVLO', 'SMITH'], own)).toBe(false);
    expect(isOwnName(['PAVLO', 'MEKHOV'], ['pavlo.mekhov'])).toBe(true);
  });

  it('files an e-Transfer to or from the user as a transfer, and anyone else’s for the user to decide', () => {
    expect(categorize('Interac e-transfer sent from PAVLO MEKHOV', 50000, [], validIds, own).categoryId).toBe('transfer');
    expect(categorize('e-Transfer to Pavlo M', -50000, [], validIds, own).categoryId).toBe('transfer');
    expect(categorize('Interac e-transfer sent from RYAN X', 50000, [], validIds, own).categoryId).toBeNull();
    // A rule the user made still wins.
    expect(categorize('e-Transfer to Pavlo Mekhov', -50000, [{ id: 'r', pattern: 'PAVLO MEKHOV', categoryId: 'tfsa', createdAt: 0 }], validIds, own).categoryId).toBe('tfsa');
  });

  it('leaves money to and from savings to the keywords or the user, so taking savings back un-saves them', () => {
    expect(categorize('Transfer from Savings', 50000, [], validIds).categoryId).toBeNull();
    expect(categorize('Transfer to Savings', -25000, [], validIds).categoryId).toBeNull();
    expect(categorize('TRANSFER TO TFSA', -50000, [], validIds).categoryId).toBe('tfsa');
    expect(categorize('TRANSFER FROM TFSA', 50000, [], validIds).categoryId).toBe('tfsa');
  });

  it('nets a TFSA round trip to nothing saved', () => {
    const rows = [
      tx('pay', 'chq', '2026-10-03', 250000, 'PAYROLL'),
      tx('in', 'chq', '2026-10-05', -50000, 'TRANSFER TO TFSA'),
      tx('back', 'chq', '2026-10-20', 50000, 'TRANSFER FROM TFSA'),
    ].map((t) => ({ ...t, categoryId: categorize(t.description, t.amountCents, [], validIds).categoryId }));
    expect(summarizeMonth(rows, categories, { monthlyIncomeCents: null, targets: DEFAULT_TARGETS }, '2026-10').groups.savings.spentCents).toBe(0);
  });

  it('spots transfers to the user’s own accounts', () => {
    expect(looksLikeOwnTransfer('Transfer to Savings', own)).toBe(true);
    expect(looksLikeOwnTransfer('INTERNET TRANSFER 000000123456', own)).toBe(true);
    expect(looksLikeOwnTransfer('e-Transfer to Pavlo Mekhov', own)).toBe(true);
    expect(looksLikeOwnTransfer('e-Transfer to Jordan Lee', own)).toBe(false);
    expect(looksLikeOwnTransfer('TRANSFERWISE', own)).toBe(false);
  });
});

describe('findOneSidedTransfers', () => {
  it('lists own-account transfers with no other side, unless filed, linked, split, paired or dismissed', () => {
    const toSavings = tx('s', 'neo', '2026-10-20', -25000, 'Transfer to Savings', { categoryId: 'emergency-fund' });
    const filed = tx('f', 'neo', '2026-10-09', 50000, 'Transfer from Savings', { categoryId: 'transfer' });
    const dismissed = tx('d', 'neo', '2026-10-21', -100, 'Transfer to Savings', { notTransfer: true });
    const linked = tx('l', 'neo', '2026-10-22', -100, 'Transfer to Savings', { transferId: 'x' });
    const coffee = tx('c', 'neo', '2026-10-22', -210, 'TIM HORTONS');
    const marked = tx('m', 'neo', '2026-10-23', -100, 'Transfer to Savings', { categoryId: 'emergency-fund', noOtherSide: true });
    const split = tx('p', 'neo', '2026-10-24', -100, 'Transfer to Savings', {
      splits: [
        { amountCents: -60, categoryId: 'emergency-fund' },
        { amountCents: -40, categoryId: 'groceries' },
      ],
    });
    expect(findOneSidedTransfers([toSavings, filed, dismissed, linked, coffee, marked, split], [], categories, []).map((t) => t.id)).toEqual(['s']);
    const pair = { out: toSavings, in: tx('i', 'sav', '2026-10-20', 25000), days: 0 };
    expect(findOneSidedTransfers([toSavings], [pair], categories, [])).toEqual([]);
  });
});

describe('linkCategory', () => {
  const chq = { type: 'chequing' as const };
  const visa = { type: 'credit' as const };
  it('files a card payment as one on both sides, other transfers as transfers', () => {
    expect(linkCategory(tx('a', 'chq', '2026-10-01', -500), chq, visa, categories)).toBe('cc-payment');
    expect(linkCategory(tx('b', 'visa', '2026-10-01', 500), visa, chq, categories)).toBe('cc-payment');
    expect(linkCategory(tx('c', 'chq', '2026-10-01', -500, 'x', { categoryId: 'groceries' }), chq, chq, categories)).toBe('transfer');
  });

  it('keeps a savings category outside a savings account either way, and a transfer category already chosen', () => {
    const tfsa = { type: 'tfsa' as const };
    // Out of chequing: saved. Back into chequing: un-saved.
    expect(linkCategory(tx('a', 'chq', '2026-10-01', -500, 'x', { categoryId: 'tfsa' }), chq, tfsa, categories)).toBe('tfsa');
    expect(linkCategory(tx('b', 'chq', '2026-10-01', 500, 'x', { categoryId: 'tfsa' }), chq, tfsa, categories)).toBe('tfsa');
    expect(linkCategory(tx('c', 'chq', '2026-10-01', -500, 'x', { categoryId: 'cc-payment' }), chq, chq, categories)).toBe('cc-payment');
  });

  it('files money between the user and their business as pay or money put in on the personal side', () => {
    const withOwner = [...categories, ...missingBusinessCategories(categories)];
    const toBiz = { own: null, other: 'acme' };
    const fromBiz = { own: 'acme', other: null };
    // Pay drawn by e-Transfer, filed as a transfer on import: it's the household's income.
    expect(linkCategory(tx('a', 'chq', '2026-10-01', 300000, 'x', { categoryId: 'transfer' }), chq, chq, withOwner, toBiz)).toBe('owner-draw');
    // An income category chosen already stays.
    expect(linkCategory(tx('b', 'chq', '2026-10-01', 300000, 'x', { categoryId: 'other-income' }), chq, chq, withOwner, toBiz)).toBe('other-income');
    // Money lent to the business, even from a card or with a savings category.
    expect(linkCategory(tx('c', 'chq', '2026-10-01', -50000, 'x', { categoryId: 'emergency-fund' }), chq, chq, withOwner, toBiz)).toBe('owner-contribution');
    expect(linkCategory(tx('d', 'chq', '2026-10-01', -50000), chq, visa, withOwner, toBiz)).toBe('owner-contribution');
    // The business's side is a transfer, even paying the personal card.
    expect(linkCategory(tx('e', 'biz', '2026-10-01', -300000, 'x', { categoryId: 'biz-other' }), chq, visa, withOwner, fromBiz)).toBe('transfer');
    expect(linkCategory(tx('f', 'biz', '2026-10-01', 50000, 'x', { categoryId: 'cc-payment' }), chq, chq, withOwner, fromBiz)).toBe('transfer');
    // Two sides with one owner: as before.
    expect(linkCategory(tx('g', 'chq', '2026-10-01', -500), chq, visa, withOwner, { own: 'acme', other: 'acme' })).toBe('cc-payment');
    expect(linkCategory(tx('h', 'chq', '2026-10-01', 500, 'x', { categoryId: 'transfer' }), chq, chq, withOwner, { own: null, other: null })).toBe('transfer');
    // No owner categories yet: a transfer, as before.
    expect(linkCategory(tx('i', 'chq', '2026-10-01', 300000, 'x', { categoryId: 'transfer' }), chq, chq, categories, toBiz)).toBe('transfer');
  });

  it('files the side in a savings account as a transfer, whatever its category', () => {
    for (const type of ['savings', 'tfsa', 'rrsp', 'fhsa', 'investment'] as const) {
      expect(linkCategory(tx('a', 'sav', '2026-10-01', 500, 'x', { categoryId: 'tfsa' }), { type }, chq, categories)).toBe('transfer');
      expect(linkCategory(tx('b', 'sav', '2026-10-01', -500, 'x', { categoryId: 'emergency-fund' }), { type }, chq, categories)).toBe('transfer');
    }
  });
});

describe('otherSide', () => {
  it('mirrors the transaction into the other account, linked back, with a stable ID', () => {
    const t = tx('neo-1', 'neo', '2026-10-20', -25000, 'Transfer to Savings');
    const side = otherSide(t, { id: 'sav' }, 'Neo Everyday', 'transfer');
    expect(side).toMatchObject({ accountId: 'sav', date: '2026-10-20', amountCents: 25000, description: 'Transfer from Neo Everyday', source: 'transfer', transferId: 'neo-1' });
    expect(otherSide(t, { id: 'sav' }, 'Neo Everyday', 'transfer').id).toBe(side.id);
  });

  it('is matched by a statement imported for that account later, so the row isn’t added twice', () => {
    const side = { ...otherSide(tx('neo-1', 'neo', '2026-10-20', -25000), { id: 'sav' }, 'Neo Everyday', 'transfer'), createdAt: 0 };
    const fromStatement = tx('pdf-1', 'sav', '2026-10-20', 25000, 'Transfer from Everyday', { source: 'pdf' });
    expect(findCrossFormatRows([fromStatement], [side]).twins).toEqual(new Set(['pdf-1']));
  });
});

describe('freeing the other side of a link', () => {
  const withBusiness = [...categories, ...missingBusinessCategories(categories)];

  it('puts back the category a side had before linking, if linking’s is still on it', () => {
    expect(freedSide({ categoryId: 'cc-payment', categoryBeforeTransfer: 'groceries' }, categories)).toEqual({ transferId: null, categoryId: 'groceries' });
    expect(freedSide({ categoryId: 'transfer', categoryBeforeTransfer: null }, categories)).toEqual({ transferId: null, categoryId: null });
    expect(freedSide({ categoryId: 'owner-draw', categoryBeforeTransfer: 'transfer' }, withBusiness)).toEqual({ transferId: null, categoryId: 'transfer' });
    // A category chosen since stays, and so does one on a link made before categoryBeforeTransfer existed.
    expect(freedSide({ categoryId: 'gifts', categoryBeforeTransfer: 'groceries' }, categories)).toEqual({ transferId: null });
    expect(freedSide({ categoryId: 'transfer' }, categories)).toEqual({ transferId: null });
    expect(freedSide(undefined, categories)).toEqual({ transferId: null });
  });

  it('frees the sides linked to deleted rows that are left, keyed by the row each links to', () => {
    const deleted = [tx('chq-1', 'chq', '2026-10-01', -5000, 'VISA PAYMENT', { transferId: 'visa-1' }), tx('chq-2', 'chq', '2026-10-02', -100, 'X', { transferId: 'chq-3' }), tx('chq-3', 'chq', '2026-10-02', 100, 'Y', { transferId: 'chq-2' })];
    expect(partnerIdsOutside(deleted)).toEqual(['visa-1']);
    const partners = [
      tx('visa-1', 'visa', '2026-10-03', 5000, 'PAYMENT', { transferId: 'chq-1', categoryId: 'cc-payment', categoryBeforeTransfer: null }),
      // Linked to another row since: it keeps that link.
      tx('visa-2', 'visa', '2026-10-03', 5000, 'PAYMENT', { transferId: 'elsewhere', categoryId: 'cc-payment' }),
    ];
    expect(freePartners(deleted, [...deleted, ...partners], categories)).toEqual([{ of: 'chq-1', id: 'visa-1', patch: { transferId: null, categoryId: null } }]);
    expect(partnerIdsOutside([])).toEqual([]);
  });

  it('frees linked rows whose other side is gone, and only those', () => {
    const linked = [
      tx('a', 'chq', '2026-10-01', -5000, 'A', { transferId: 'b' }),
      tx('b', 'sav', '2026-10-01', 5000, 'B', { transferId: 'a' }),
      // Its other side is gone.
      tx('c', 'visa', '2026-10-01', 7000, 'C', { transferId: 'deleted', categoryId: 'cc-payment', categoryBeforeTransfer: 'dining' }),
      // Its other side is there but no longer links back (not loaded with the linked rows): left alone.
      tx('d', 'visa', '2026-10-01', 7000, 'D', { transferId: 'unlinked' }),
    ];
    expect(partnerIdsOutside(linked)).toEqual(['deleted', 'unlinked']);
    expect(freeDanglingLinks(linked, [tx('unlinked', 'chq', '2026-10-01', -7000)], categories)).toEqual([{ id: 'c', patch: { transferId: null, categoryId: 'dining' } }]);
  });
});
