import { parseCsvText } from '../csv-text';
import {
  atLocal,
  bankMatches,
  countsInCad,
  entryTimes,
  formatDuration,
  isValidProject,
  isValidProjectCost,
  isValidTimeEntry,
  localDate,
  parseClock,
  parseDuration,
  projectCsv,
  projectDocData,
  projectTotals,
  runningEntry,
  taggable,
  taggedByOthers,
  timeValueCents,
  totalsByAssignment,
  type Project,
  type ProjectCost,
  type TimeEntry,
} from '../projects';
import type { Account, Currency, Transaction } from '../types';

const H = 3_600_000;
const project = (patch: Partial<Project> = {}): Project => ({
  id: 'p1',
  name: 'Kitchen',
  businessId: 'studio',
  categoryId: 'materials',
  hourlyRateCents: 8000,
  archived: false,
  createdAt: 1,
  ...patch,
});
const at = (date: string, hhmm: string) => atLocal(date, parseClock(hhmm)!);
const entry = (id: string, start: number, end: number | null, patch: Partial<TimeEntry> = {}): TimeEntry => ({ id, projectId: 'p1', start, end, note: '', assign: null, createdAt: 1, ...patch });
const cost = (id: string, date: string, cents: number, patch: Partial<ProjectCost> = {}): ProjectCost => ({ id, projectId: 'p1', date, cents, description: '', assign: null, createdAt: 1, ...patch });
const row = (id: string, date: string, amountCents: number, patch: Partial<Transaction> = {}): Transaction => ({
  id,
  accountId: 'visa',
  date,
  amountCents,
  description: id,
  categoryId: null,
  notes: '',
  source: 'csv',
  createdAt: 1,
  ...patch,
});

describe('typing time', () => {
  it.each([
    ['1:30', 90],
    ['0:05', 5],
    ['1.5', 90],
    ['1,5', 90],
    ['2h', 120],
    ['90m', 90],
    ['45 min', 45],
    ['2h 15m', 135],
    ['2 hours', 120],
  ])('reads %s as %i minutes', (text, minutes) => {
    expect(parseDuration(text)).toBe(minutes * 60_000);
  });

  it.each(['', 'abc', '0', '0:00', '40h', '1:75'])('refuses %p', (text) => {
    expect(parseDuration(text)).toBeNull();
  });

  it.each([
    ['9', 9 * 60],
    ['9:05', 9 * 60 + 5],
    ['09:05', 9 * 60 + 5],
    ['14:30', 14 * 60 + 30],
    ['2:30pm', 14 * 60 + 30],
    ['12am', 0],
    ['12pm', 12 * 60],
    ['9a', 9 * 60],
  ])('reads the time %s', (text, minutes) => {
    expect(parseClock(text)).toBe(minutes);
  });

  it.each(['24:00', '9:60', '13pm', 'noon', ''])('refuses the time %p', (text) => {
    expect(parseClock(text)).toBeNull();
  });

  it('an end at or before the start is the next day', () => {
    const { start, end } = entryTimes('2026-11-20', parseClock('22:00')!, parseClock('1:30')!)!;
    expect(localDate(start)).toBe('2026-11-20');
    expect(localDate(end)).toBe('2026-11-21');
    expect(end - start).toBe(3.5 * H);
  });

  it.each(['', '2026-11', '2026-11-2'])('has no times for the half-typed day %p, overnight included', (date) => {
    expect(entryTimes(date, parseClock('22:00')!, parseClock('1:00')!)).toBeNull();
    expect(entryTimes(date, parseClock('9:00')!, parseClock('17:00')!)).toBeNull();
  });

  it('formats hours and minutes, with seconds for a running clock', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(65 * 60_000)).toBe('1:05');
    expect(formatDuration(65 * 60_000 + 9_000, true)).toBe('1:05:09');
    expect(formatDuration(-5)).toBe('0:00');
  });

  it('values time at the rate, to the cent', () => {
    expect(timeValueCents(1.5 * H, 8000)).toBe(12000);
    expect(timeValueCents(20 * 60_000, 10000)).toBe(3333);
    expect(timeValueCents(H, null)).toBe(0);
  });
});

describe('the running clock', () => {
  it('is the entry with no end, the latest if there are two', () => {
    expect(runningEntry([entry('a', 1, 2)])).toBeNull();
    expect(runningEntry([entry('a', 5, null), entry('b', 1, 2), entry('c', 9, null)])?.id).toBe('c');
  });
});

describe('totals', () => {
  const p = project();
  const entries = [entry('e1', at('2026-11-02', '9:00'), at('2026-11-02', '11:30')), entry('e2', at('2026-10-30', '9:00'), at('2026-10-30', '10:00'))];
  const costs = [cost('c1', '2026-11-03', 2500), cost('c2', '2026-10-01', 1000)];
  const rows = [row('t1', '2026-11-04', -4000, { projectId: 'p1' }), row('t2', '2026-11-05', 1500, { projectId: 'p1' }), row('t3', '2026-11-05', -999)];

  it('adds a project’s time, its worth, typed-in costs and tagged bank rows (a refund takes off)', () => {
    expect(projectTotals(p, entries, costs, rows, 0)).toEqual({ ms: 3.5 * H, valueCents: 28000, typedCents: 3500, bankCents: 2500, costCents: 6000 });
  });

  it('counts only what falls in the period', () => {
    expect(projectTotals(p, entries, costs, rows, 0, { from: '2026-11-01', to: '2026-11-30' })).toEqual({
      ms: 2.5 * H,
      valueCents: 20000,
      typedCents: 2500,
      bankCents: 2500,
      costCents: 5000,
    });
  });

  it('counts a running clock until now', () => {
    const start = at('2026-11-02', '9:00');
    expect(projectTotals(p, [entry('r', start, null)], [], [], start + 45 * 60_000).ms).toBe(45 * 60_000);
  });

  it('groups by assignment: an entry’s or cost’s own, else the project’s; a bank row’s own owner and category', () => {
    const totals = totalsByAssignment(
      [p, project({ id: 'p2', businessId: null, categoryId: null, hourlyRateCents: null })],
      [...entries, entry('e3', at('2026-11-02', '13:00'), at('2026-11-02', '14:00'), { assign: { businessId: null, categoryId: 'groceries' } }), entry('x', 1, 2, { projectId: 'gone' })],
      [...costs, cost('c3', '2026-11-03', 700, { projectId: 'p2' })],
      rows,
      (t) => ({ businessId: 'studio', categoryId: t.id === 't1' ? 'tools' : null }),
      0
    );
    expect(totals.map((t) => [t.assignment.businessId, t.assignment.categoryId, t.ms / H, t.valueCents, t.costCents])).toEqual([
      ['studio', 'materials', 3.5, 28000, 3500],
      [null, 'groceries', 1, 8000, 0],
      ['studio', 'tools', 0, 0, 4000],
      [null, null, 0, 0, 700],
      ['studio', null, 0, 0, -1500],
    ]);
  });
});

describe('finding a typed-in cost in the bank', () => {
  it('offers rows of the same amount out within 10 days, untagged or on this project, closest first', () => {
    const c = cost('c', '2026-11-10', 4520);
    const rows = [
      row('far', '2026-11-25', -4520),
      row('near', '2026-11-12', -4520),
      row('nearest', '2026-11-09', -4520),
      row('in', '2026-11-10', 4520),
      row('other-amount', '2026-11-10', -4521),
      row('other-project', '2026-11-10', -4520, { projectId: 'p9' }),
      row('this-project', '2026-11-15', -4520, { projectId: 'p1' }),
    ];
    expect(bankMatches(c, rows).map((t) => t.id)).toEqual(['nearest', 'near', 'this-project']);
  });
});

describe('which bank rows the user may tag', () => {
  const accountsById = new Map<string, Pick<Account, 'businessId' | 'currency'>>([
    ['visa', { currency: 'CAD' }],
    ['us-visa', { currency: 'USD' }],
    ['studio-chq', { businessId: 'studio', currency: 'CAD' }],
    ['acme-chq', { businessId: 'acme', currency: 'CAD' }],
  ]);
  // The user owns Studio, and keeps Acme's books for its owner.
  const roleOf = (id: string) => (id === 'studio' ? 'owner' : id === 'acme' ? 'editor' : null);
  const mine = new Set(['p1']);
  const may = (t: Transaction) => taggable(t, accountsById, roleOf);

  it('their own money in CAD: personal, or a business they own', () => {
    expect(may(row('t', '2026-11-01', -500))).toBe(true);
    expect(may(row('t', '2026-11-01', -500, { accountId: 'studio-chq', projectId: 'p1' }))).toBe(true);
  });

  it('not a row in another currency, which no total could count', () => {
    expect(countsInCad(row('t', '2026-11-01', -500, { accountId: 'us-visa' }), accountsById)).toBe(false);
    expect(may(row('t', '2026-11-01', -500, { accountId: 'us-visa' }))).toBe(false);
  });

  it('not a business’s money shared with them, nor a mirror: its projects are its owner’s', () => {
    expect(may(row('t', '2026-11-01', -500, { accountId: 'acme-chq' }))).toBe(false);
    expect(may(row('t', '2026-11-01', -500, { accountId: 'studio-chq', source: 'mirror' }))).toBe(false);
  });

  it('a shared business’s row tagged to a project not theirs is someone else’s, and left alone', () => {
    const others = row('t', '2026-11-01', -500, { accountId: 'acme-chq', projectId: 'their-project' });
    expect(taggedByOthers(others, accountsById, roleOf, mine)).toBe(true);
    expect(taggedByOthers({ ...others, projectId: 'p1' }, accountsById, roleOf, mine)).toBe(false);
  });

  it('on their own money an unknown tag is a project of theirs since deleted: untagged, and taggable again', () => {
    for (const accountId of ['visa', 'studio-chq']) {
      const deleted = row('t', '2026-11-01', -500, { accountId, projectId: 'deleted-project' });
      expect(taggedByOthers(deleted, accountsById, roleOf, mine)).toBe(false);
      expect(may(deleted)).toBe(true);
    }
  });
});

describe('what’s saved', () => {
  it('checks documents as firestore.rules does', () => {
    expect(isValidProject(project())).toBe(true);
    expect(isValidProject(project({ name: '  ' }))).toBe(false);
    expect(isValidProject(project({ name: 'x'.repeat(101) }))).toBe(false);
    expect(isValidProject(project({ hourlyRateCents: 12.5 }))).toBe(false);
    expect(isValidTimeEntry(entry('e', 10, 5))).toBe(false);
    expect(isValidTimeEntry(entry('e', 10, null))).toBe(true);
    expect(isValidTimeEntry(entry('e', 10, 20, { assign: { businessId: '', categoryId: null } }))).toBe(false);
    expect(isValidProjectCost(cost('c', '2026-11-01', 0))).toBe(false);
    expect(isValidProjectCost(cost('c', 'Nov 1', 100))).toBe(false);
    expect(isValidProjectCost(cost('c', '2026-11-01', 100))).toBe(true);
  });

  it('stores every field, null where unset, without the ID', () => {
    const { id: _, ...stored } = { ...entry('e', 10, 20), assign: undefined, note: undefined } as unknown as TimeEntry;
    expect(projectDocData('timeEntries', { id: 'e', ...stored } as TimeEntry)).toEqual({ projectId: 'p1', start: 10, end: 20, note: '', assign: null, createdAt: 1 });
    expect(projectDocData('projects', project())).not.toHaveProperty('id');
    expect(() => projectDocData('projectCosts', cost('c', '2026-11-01', -5))).toThrow(/can’t be saved/);
  });
});

describe('the CSV', () => {
  it('lists the time and costs oldest first, hours as decimals, with totals', () => {
    const p = project({ name: '=Kitchen' });
    const csv = projectCsv(
      p,
      [entry('e1', at('2026-11-02', '9:00'), at('2026-11-02', '10:30'), { note: 'Demo, day 1' })],
      [cost('c1', '2026-11-03', 2500, { description: 'Screws' })],
      [row('t1', '2026-11-01', -4000, { projectId: 'p1', description: 'HOME DEPOT' })],
      (a) => `${a.businessId ?? '-'}/${a.categoryId ?? '-'}`,
      0,
      () => 'CAD'
    );
    const rows = parseCsvText(csv).rows;
    expect(rows[0]).toEqual(['Project', "'=Kitchen"]);
    expect(rows).toContainEqual(['Hours', '1.50']);
    expect(rows).toContainEqual(['Time value', '120.00']);
    expect(rows).toContainEqual(['Costs', '65.00']);
    expect(rows).toContainEqual(['2026-11-02', '09:00', '10:30', '1.50', '120.00', 'Demo, day 1', 'studio/materials']);
    const costsAt = rows.findIndex((r) => r[0] === 'Date' && r[1] === 'Amount');
    expect(rows.slice(costsAt + 1, costsAt + 3)).toEqual([
      ['2026-11-01', '40.00', 'HOME DEPOT', 'Bank', ''],
      ['2026-11-03', '25.00', 'Screws', 'Typed in', 'studio/materials'],
    ]);
  });

  it('leaves a refund a number a spreadsheet adds up, and lists a row in another currency without counting it', () => {
    const csv = projectCsv(
      project(),
      [],
      [],
      [
        row('t1', '2026-11-01', -30000, { projectId: 'p1', description: 'LUMBER' }),
        row('t2', '2026-11-02', 5000, { projectId: 'p1', description: '-REFUND' }),
        row('t3', '2026-11-03', -20000, { projectId: 'p1', description: 'US TOOLS', accountId: 'us-visa' }),
      ],
      () => 'Studio',
      0,
      (t): Currency => (t.accountId === 'us-visa' ? 'USD' : 'CAD')
    );
    const rows = parseCsvText(csv).rows;
    expect(rows).toContainEqual(['Costs', '250.00']);
    expect(rows).toContainEqual(['2026-11-02', '-50.00', "'-REFUND", 'Bank', '']);
    expect(rows).toContainEqual(['2026-11-03', '200.00', 'US TOOLS', 'Bank, in USD: not counted', '']);
  });
});
