import type { Project, ProjectCost, ProjectDocs, ProjectKind, TimeEntry } from '@/lib/projects';
import type { Transaction } from '@/lib/types';

import { createMemoryStore } from '../memory-store';
import { archiveProject, clockIn, clockOut, deleteProject } from '../project-actions';
import type { FinanceStore } from '../store';

function latest<T>(watch: (cb: (value: T) => void) => () => void): Promise<T> {
  return new Promise((resolve) => {
    const unsubscribe = watch((value) => {
      unsubscribe();
      resolve(value);
    });
  });
}

const docs = <K extends ProjectKind>(store: FinanceStore, kind: K) => latest<ProjectDocs[K][]>((cb) => store.watchProjectDocs(kind, cb));

const project: Project = { id: 'p1', name: 'Kitchen', businessId: null, categoryId: null, hourlyRateCents: 8000, archived: false, createdAt: 1 };
const other: Project = { ...project, id: 'p2', name: 'Deck' };

async function setup() {
  const row: Transaction = { id: 't1', accountId: 'chq', date: '2026-11-01', amountCents: -500, description: 'LUMBER', categoryId: null, notes: '', source: 'csv', createdAt: 1 };
  const store = createMemoryStore(() => ({
    accounts: [{ id: 'chq', name: 'Chequing', institution: 'Bank', type: 'chequing', currency: 'CAD', balanceCents: 0, balanceUpdatedAt: null, createdAt: 1 }],
    categories: [],
    rules: [],
    transactions: [row],
  }));
  await store.ensureSetup('Test');
  await store.writeProjectDocs([
    { kind: 'projects', put: project },
    { kind: 'projects', put: other },
  ]);
  return store;
}

describe('projects in the memory store', () => {
  it('puts and deletes documents together, and refuses a bad one before writing any', async () => {
    const store = await setup();
    expect((await docs(store, 'projects')).map((p) => p.name).sort()).toEqual(['Deck', 'Kitchen']);
    const cost: ProjectCost = { id: 'c1', projectId: 'p1', date: '2026-11-02', cents: 1200, description: 'Screws', assign: null, createdAt: 2 };
    await store.writeProjectDocs([{ kind: 'projectCosts', put: cost }, { kind: 'projects', delete: 'p2' }]);
    expect(await docs(store, 'projectCosts')).toEqual([cost]);
    expect((await docs(store, 'projects')).map((p) => p.id)).toEqual(['p1']);

    await expect(
      store.writeProjectDocs([
        { kind: 'projectCosts', put: { ...cost, id: 'c2' } },
        { kind: 'projectCosts', put: { ...cost, id: 'c3', cents: 0 } },
      ])
    ).rejects.toThrow(/can’t be saved/);
    expect((await docs(store, 'projectCosts')).map((c) => c.id)).toEqual(['c1']);
  });

  it('tags a bank row with a project, and takes the tag off', async () => {
    const store = await setup();
    await store.updateTransaction('t1', { projectId: 'p1' });
    const rows = () => latest<Transaction[]>((cb) => store.watchTransactions({ from: '2026-01-01', to: '2026-12-31' }, cb));
    expect((await rows())[0].projectId).toBe('p1');
    await store.updateTransaction('t1', { projectId: null });
    expect((await rows())[0].projectId).toBeNull();
  });
});

describe('the clock', () => {
  it('clocking in on one project stops the clock running on another; Undo starts it again', async () => {
    const store = await setup();
    const first = await clockIn(store, project, null, 1000);
    const [running] = await docs(store, 'timeEntries');
    expect(running).toMatchObject({ projectId: 'p1', start: 1000, end: null });

    const second = await clockIn(store, other, running, 5000);
    expect(second.message).toBe('Clocked in on Deck');
    let entries = await docs(store, 'timeEntries');
    expect(entries.map((e) => [e.projectId, e.start, e.end]).sort()).toEqual([
      ['p1', 1000, 5000],
      ['p2', 5000, null],
    ]);

    await second.undo();
    entries = await docs(store, 'timeEntries');
    expect(entries.map((e) => [e.projectId, e.end])).toEqual([['p1', null]]);
    await first.undo();
    expect(await docs(store, 'timeEntries')).toEqual([]);
  });

  it('clocking out stops the clock, never before it started; Undo starts it again', async () => {
    const store = await setup();
    await clockIn(store, project, null, 10_000);
    const [running] = await docs(store, 'timeEntries');
    const done = await clockOut(store, running, 'Kitchen', 10_000 + 95 * 60_000);
    expect(done.message).toBe('Clocked out of Kitchen after 1 h 35 min');
    expect((await docs(store, 'timeEntries'))[0].end).toBe(10_000 + 95 * 60_000);
    await done.undo();
    expect((await docs(store, 'timeEntries'))[0].end).toBeNull();

    await clockOut(store, running, 'Kitchen', 5);
    expect((await docs(store, 'timeEntries'))[0].end).toBe(10_000);
  });
});

describe('archiving a project', () => {
  it('stops the clock running on it in the same write; Undo puts the project back and starts the clock again', async () => {
    const store = await setup();
    await clockIn(store, project, null, 1000);
    const [running] = await docs(store, 'timeEntries');

    const done = await archiveProject(store, project, true, running, 4000);
    expect(done.message).toBe('Archived Kitchen and clocked out');
    expect((await docs(store, 'projects')).find((p) => p.id === 'p1')?.archived).toBe(true);
    expect((await docs(store, 'timeEntries'))[0].end).toBe(4000);

    await done.undo();
    expect((await docs(store, 'projects')).find((p) => p.id === 'p1')?.archived).toBe(false);
    expect((await docs(store, 'timeEntries'))[0].end).toBeNull();
  });

  it('leaves a clock running on another project alone', async () => {
    const store = await setup();
    await clockIn(store, other, null, 1000);
    const [running] = await docs(store, 'timeEntries');
    const done = await archiveProject(store, project, true, running, 4000);
    expect(done.message).toBe('Archived Kitchen');
    expect((await docs(store, 'timeEntries'))[0].end).toBeNull();
  });
});

describe('deleting a project', () => {
  it('takes its time and costs with it, leaves other projects’, and Undo puts them all back', async () => {
    const store = await setup();
    const entries: TimeEntry[] = [
      { id: 'e1', projectId: 'p1', start: 1, end: 2, note: '', assign: null, createdAt: 1 },
      { id: 'e2', projectId: 'p2', start: 1, end: 2, note: '', assign: null, createdAt: 1 },
    ];
    const costs: ProjectCost[] = [{ id: 'c1', projectId: 'p1', date: '2026-11-02', cents: 100, description: '', assign: null, createdAt: 1 }];
    await store.writeProjectDocs([...entries.map((put) => ({ kind: 'timeEntries' as const, put })), ...costs.map((put) => ({ kind: 'projectCosts' as const, put }))]);

    const done = await deleteProject(store, project, entries, costs);
    expect(done.message).toBe('Deleted Kitchen and its 1 time entry and 1 cost');
    expect((await docs(store, 'projects')).map((p) => p.id)).toEqual(['p2']);
    expect((await docs(store, 'timeEntries')).map((e) => e.id)).toEqual(['e2']);
    expect(await docs(store, 'projectCosts')).toEqual([]);

    await done.undo();
    expect((await docs(store, 'projects')).map((p) => p.id).sort()).toEqual(['p1', 'p2']);
    expect((await docs(store, 'timeEntries')).map((e) => e.id).sort()).toEqual(['e1', 'e2']);
    expect((await docs(store, 'projectCosts')).map((c) => c.id)).toEqual(['c1']);
  });
});
