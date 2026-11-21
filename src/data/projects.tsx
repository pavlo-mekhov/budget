import { createContext, useContext, useEffect, useState, type PropsWithChildren } from 'react';

import { runningEntry, type Project, type ProjectCost, type TimeEntry } from '@/lib/projects';

import { useFinance } from './finance';
import type { FinanceStore } from './store';

/**
 * The projects, their time and typed-in costs (projects.ts), watched once for the whole app: the clock pill shows on
 * every screen while a clock runs, and the transaction editor offers the projects to tag a row with.
 */
interface ProjectsValue {
  /** Null while loading. */
  projects: Project[] | null;
  entries: TimeEntry[] | null;
  costs: ProjectCost[] | null;
  /** The clock that's running, if any. */
  running: TimeEntry | null;
  error: string | null;
}

const ProjectsContext = createContext<ProjectsValue>({ projects: null, entries: null, costs: null, running: null, error: null });

export function ProjectsProvider({ children }: PropsWithChildren) {
  const { store } = useFinance();
  // Tagged with the store, so signing in as someone else shows "loading" rather than the last user's.
  const [state, setState] = useState<{ store: FinanceStore; projects?: Project[]; entries?: TimeEntry[]; costs?: ProjectCost[]; error?: string } | null>(null);
  useEffect(() => {
    const set = (patch: Omit<NonNullable<typeof state>, 'store'>) => setState((s) => ({ ...(s?.store === store ? s : {}), ...patch, store }));
    const failed = (error: string) => set({ error });
    const stops = [
      store.watchProjectDocs('projects', (projects) => set({ projects }), failed),
      store.watchProjectDocs('timeEntries', (entries) => set({ entries }), failed),
      store.watchProjectDocs('projectCosts', (costs) => set({ costs }), failed),
    ];
    return () => stops.forEach((stop) => stop());
  }, [store]);
  const own = state?.store === store ? state : null;
  const value: ProjectsValue = {
    projects: own?.projects ?? null,
    entries: own?.entries ?? null,
    costs: own?.costs ?? null,
    running: own?.entries ? runningEntry(own.entries) : null,
    error: own?.error ?? null,
  };
  return <ProjectsContext.Provider value={value}>{children}</ProjectsContext.Provider>;
}

export function useProjects(): ProjectsValue {
  return useContext(ProjectsContext);
}

/**
 * The time now, again every `everyMs` while `active`: a running clock's display. While not active it's the time it
 * last ticked (or mounted), which only a running clock would need to be newer.
 */
export function useNow(active: boolean, everyMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, everyMs);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [active, everyMs]);
  return now;
}
