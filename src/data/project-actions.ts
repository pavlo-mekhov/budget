import { newProjectDocId, type Project, type ProjectCost, type ProjectWrite, type TimeEntry } from '@/lib/projects';

import type { FinanceStore } from './store';

/** What an action did, and the writes that take it back. */
export interface Done {
  message: string;
  undo: () => Promise<void>;
}

/**
 * Starts the clock on a project. One that's running (on any project) stops now, in the same write: there's one
 * clock. Undo deletes the new entry and starts the stopped one again.
 */
export async function clockIn(store: FinanceStore, project: Project, running: TimeEntry | null, now = Date.now()): Promise<Done> {
  const entry: TimeEntry = { id: newProjectDocId(), projectId: project.id, start: now, end: null, note: '', assign: null, createdAt: now };
  const writes: ProjectWrite[] = [{ kind: 'timeEntries', put: entry }];
  if (running) writes.push({ kind: 'timeEntries', put: { ...running, end: Math.max(now, running.start) } });
  await store.writeProjectDocs(writes);
  return {
    message: `Clocked in on ${project.name}`,
    undo: () => store.writeProjectDocs([{ kind: 'timeEntries', delete: entry.id }, ...(running ? [{ kind: 'timeEntries' as const, put: running }] : [])]),
  };
}

/** Stops the running clock at `end` (now, or a time the user gives for one left running). Undo starts it again. */
export async function clockOut(store: FinanceStore, running: TimeEntry, projectName: string, end = Date.now()): Promise<Done> {
  const stopped = { ...running, end: Math.max(end, running.start) };
  await store.writeProjectDocs([{ kind: 'timeEntries', put: stopped }]);
  const minutes = Math.round((stopped.end - stopped.start) / 60_000);
  const length = minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
  return { message: `Clocked out of ${projectName} after ${length}`, undo: () => store.writeProjectDocs([{ kind: 'timeEntries', put: running }]) };
}

/**
 * Archives a project, or puts it back in the list. Archiving stops the clock `running` on it, in the same write;
 * Undo puts the project back as it was and starts the clock again.
 */
export async function archiveProject(store: FinanceStore, project: Project, archived: boolean, running: TimeEntry | null, now = Date.now()): Promise<Done> {
  const stopped = archived && running?.projectId === project.id ? running : null;
  await store.writeProjectDocs([
    { kind: 'projects', put: { ...project, archived } },
    ...(stopped ? [{ kind: 'timeEntries' as const, put: { ...stopped, end: Math.max(now, stopped.start) } }] : []),
  ]);
  return {
    message: archived ? `Archived ${project.name}${stopped ? ' and clocked out' : ''}` : `${project.name} is back in the list`,
    undo: () => store.writeProjectDocs([{ kind: 'projects', put: project }, ...(stopped ? [{ kind: 'timeEntries' as const, put: stopped }] : [])]),
  };
}

/**
 * Deletes a project with its time and typed-in costs, in one write; Undo puts them all back. Bank rows tagged to it
 * keep the tag, so Undo finds them tagged still; otherwise they read as untagged (no such project).
 */
export async function deleteProject(store: FinanceStore, project: Project, entries: TimeEntry[], costs: ProjectCost[]): Promise<Done> {
  const ownEntries = entries.filter((e) => e.projectId === project.id);
  const ownCosts = costs.filter((c) => c.projectId === project.id);
  await store.writeProjectDocs([
    { kind: 'projects', delete: project.id },
    ...ownEntries.map((e) => ({ kind: 'timeEntries' as const, delete: e.id })),
    ...ownCosts.map((c) => ({ kind: 'projectCosts' as const, delete: c.id })),
  ]);
  const parts = [ownEntries.length ? `${ownEntries.length} time ${ownEntries.length === 1 ? 'entry' : 'entries'}` : '', ownCosts.length ? `${ownCosts.length} cost${ownCosts.length === 1 ? '' : 's'}` : ''].filter(Boolean);
  return {
    message: `Deleted ${project.name}${parts.length ? ` and its ${parts.join(' and ')}` : ''}`,
    undo: () =>
      store.writeProjectDocs([
        { kind: 'projects', put: project },
        ...ownEntries.map((e) => ({ kind: 'timeEntries' as const, put: e })),
        ...ownCosts.map((c) => ({ kind: 'projectCosts' as const, put: c })),
      ]),
  };
}
