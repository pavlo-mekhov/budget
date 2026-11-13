import { filterCommands } from '../commands';
import { filterCategories, nextRow, suggestCategories } from '../quick-categorize';
import { likelyReceiptRows } from '../receipts';
import { isMacPlatform, isTypingTarget, matchesShortcut, shortcutLabel } from '../shortcuts';
import type { Rule } from '../types';

const key = (k: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

describe('shortcuts', () => {
  it('matches a plain key only without Ctrl, ⌘ or Alt', () => {
    expect(matchesShortcut(key('n'), 'n', false)).toBe(true);
    expect(matchesShortcut(key('N', { shiftKey: true }), 'n', false)).toBe(true);
    expect(matchesShortcut(key('n', { ctrlKey: true }), 'n', false)).toBe(false);
    expect(matchesShortcut(key('n', { metaKey: true }), 'n', true)).toBe(false);
    expect(matchesShortcut(key('n', { altKey: true }), 'n', false)).toBe(false);
    expect(matchesShortcut(key('ArrowLeft'), 'ArrowLeft', false)).toBe(true);
  });

  it('takes Mod as ⌘ on a Mac and Ctrl elsewhere', () => {
    expect(matchesShortcut(key('k', { metaKey: true }), 'Mod+k', true)).toBe(true);
    expect(matchesShortcut(key('k', { ctrlKey: true }), 'Mod+k', true)).toBe(false);
    expect(matchesShortcut(key('k', { ctrlKey: true }), 'Mod+k', false)).toBe(true);
    expect(matchesShortcut(key('k'), 'Mod+k', false)).toBe(false);
    expect(matchesShortcut(key('Enter', { ctrlKey: true }), 'Mod+Enter', false)).toBe(true);
  });

  it('labels them for the platform', () => {
    expect(shortcutLabel('Mod+k', true)).toBe('⌘K');
    expect(shortcutLabel('Mod+k', false)).toBe('Ctrl+K');
    expect(shortcutLabel('Mod+Enter', true)).toBe('⌘↵');
    expect(shortcutLabel('Mod+Enter', false)).toBe('Ctrl+Enter');
    expect(shortcutLabel('n', false)).toBe('N');
    expect(shortcutLabel('ArrowRight', false)).toBe('→');
  });

  it('knows a field from the page', () => {
    const inside = (selector: string) => ({ closest: (s: string) => (s.includes(selector) ? {} : null) });
    expect(isTypingTarget(inside('input'))).toBe(true);
    expect(isTypingTarget({ closest: () => null })).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
    expect(isMacPlatform('MacIntel', '')).toBe(true);
    expect(isMacPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0)')).toBe(false);
  });
});

describe('quick categorize', () => {
  const allowed = [{ id: 'groceries' }, { id: 'dining' }, { id: 'coffee' }, { id: 'shopping' }];
  const rule = (pattern: string, categoryId: string): Rule => ({ id: pattern, pattern, categoryId, createdAt: 0 });

  it('offers what a rule picks first, then what the merchant was filed under, most used first', () => {
    const history = [
      { id: 'a', description: 'BLUE DOOR CAFE 12', categoryId: 'dining' },
      { id: 'b', description: 'BLUE DOOR CAFE 13', categoryId: 'coffee' },
      { id: 'c', description: 'BLUE DOOR CAFE', categoryId: 'coffee' },
      { id: 'd', description: 'OTHER PLACE', categoryId: 'shopping' },
    ];
    const row = { id: 'x', description: 'BLUE DOOR CAFE 99', amountCents: -500 };
    expect(suggestCategories(row, allowed, [], history)).toEqual(['coffee', 'dining']);
    expect(suggestCategories(row, allowed, [rule('BLUE DOOR', 'groceries')], history)).toEqual(['groceries', 'coffee', 'dining']);
  });

  it('tells e-Transfers apart by the other person', () => {
    const history = [{ id: 'a', description: 'E-TRANSFER SENT JORDAN LEE', categoryId: 'rent' }];
    expect(suggestCategories({ id: 'x', description: 'E-TRANSFER SENT ALEX P', amountCents: -6000 }, [{ id: 'rent' }], [], history)).toEqual([]);
    expect(suggestCategories({ id: 'x', description: 'E-TRANSFER SENT JORDAN LEE', amountCents: -6000 }, [{ id: 'rent' }], [], history)).toEqual(['rent']);
  });

  it('leaves out categories the row’s owner can’t use, and the row itself', () => {
    const history = [
      { id: 'x', description: 'SHOP', categoryId: 'coffee' },
      { id: 'y', description: 'SHOP', categoryId: 'meals' },
    ];
    expect(suggestCategories({ id: 'x', description: 'SHOP', amountCents: -1 }, allowed, [rule('SHOP', 'meals')], history)).toEqual([]);
  });

  it('filters by every word typed, in any case and order', () => {
    const cats = [{ name: 'Dining & drinks' }, { name: 'Groceries' }, { name: 'Phone & internet' }];
    expect(filterCategories(cats, 'din')).toEqual([{ name: 'Dining & drinks' }]);
    expect(filterCategories(cats, 'INTERNET phone')).toEqual([{ name: 'Phone & internet' }]);
    expect(filterCategories(cats, '  ')).toEqual(cats);
  });

  it('moves on to the next row still waiting, and comes back round past the end', () => {
    const order = ['a', 'b', 'c', 'd'];
    const waiting = new Set(['a', 'c', 'd']);
    expect(nextRow(order, 0, waiting, new Set())).toBe('a');
    expect(nextRow(order, 1, waiting, new Set())).toBe('c');
    expect(nextRow(order, 3, waiting, new Set(['d']))).toBe('a');
    expect(nextRow(order, 0, waiting, new Set(['a', 'c', 'd']))).toBeNull();
  });
});

describe('command palette', () => {
  const commands = [
    { id: 'add', label: 'Add a transaction', keywords: 'new' },
    { id: 'budget', label: 'Go to Budget', keywords: 'limits' },
    { id: 'import', label: 'Import a statement', keywords: 'csv' },
  ];

  it('finds commands by label or keywords, those starting with the words first', () => {
    expect(filterCommands(commands, 'new').map((c) => c.id)).toEqual(['add']);
    expect(filterCommands(commands, 'csv').map((c) => c.id)).toEqual(['import']);
    expect(filterCommands(commands, 'a').map((c) => c.id)).toEqual(['add', 'import']);
    expect(filterCommands(commands, 'im').map((c) => c.id)).toEqual(['import', 'budget']);
    expect(filterCommands(commands, '')).toBe(commands);
  });
});

describe('a shared receipt’s likely rows', () => {
  it('offers recent money out without a receipt, newest first, and no transfers', () => {
    const row = (id: string, date: string, amountCents: number, extra: object = {}) => ({ id, date, amountCents, createdAt: 0, ...extra });
    const rows = [
      row('old', '2026-11-01', -500),
      row('in', '2026-11-10', 500),
      row('has', '2026-11-10', -500, { receiptId: 'r1' }),
      row('xfer', '2026-11-10', -500, { transferId: 'o' }),
      row('new', '2026-11-09', -500),
    ];
    expect(likelyReceiptRows(rows).map((t) => t.id)).toEqual(['new', 'old']);
  });
});
