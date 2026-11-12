import { normalizePattern } from './categorize';

/** A command in the palette (Ctrl/⌘+K): a screen to go to or something to do. */
export interface Command {
  id: string;
  label: string;
  /** Other words it's found by ("new", "spending"). */
  keywords?: string;
  /** Its own keyboard shortcut, shown beside it ("n", "Mod+Enter"). */
  shortcut?: string;
}

/**
 * The commands whose label or keywords have every typed word in them, best first: those whose label starts
 * with what's typed, then the rest in their order.
 */
export function filterCommands<C extends Command>(commands: C[], query: string): C[] {
  const words = normalizePattern(query).split(' ').filter(Boolean);
  if (!words.length) return commands;
  const q = words.join(' ');
  const hits = commands.filter((c) => {
    const hay = normalizePattern(`${c.label} ${c.keywords ?? ''}`);
    return words.every((w) => hay.includes(w));
  });
  const starts = (c: C) => normalizePattern(c.label).startsWith(q);
  return [...hits.filter(starts), ...hits.filter((c) => !starts(c))];
}
