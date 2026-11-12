/**
 * Keyboard shortcuts on the web, as written in the code: a key ("n", "/", "ArrowLeft") or "Mod+" one, where Mod
 * is ⌘ on a Mac and Ctrl elsewhere ("Mod+k", "Mod+Enter").
 */

/** The parts of a KeyboardEvent a shortcut looks at. */
export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** Whether the keys pressed are this shortcut. A plain one takes no modifier (Shift aside, which "/" may need). */
export function matchesShortcut(e: KeyLike, shortcut: string, mac: boolean): boolean {
  const mod = shortcut.startsWith('Mod+');
  const key = mod ? shortcut.slice(4) : shortcut;
  if (e.key.toLowerCase() !== key.toLowerCase()) return false;
  if (e.altKey) return false;
  if (mod) return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  return !e.ctrlKey && !e.metaKey;
}

const KEY_LABELS: Record<string, string> = { ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Enter: 'Enter', Escape: 'Esc' };

/** How a shortcut is shown: "⌘K" on a Mac, "Ctrl+K" elsewhere; "N", "/", "←". */
export function shortcutLabel(shortcut: string, mac: boolean): string {
  const mod = shortcut.startsWith('Mod+');
  const key = mod ? shortcut.slice(4) : shortcut;
  const shown = KEY_LABELS[key] ?? key.toUpperCase();
  if (!mod) return shown;
  return mac ? `⌘${shown === 'Enter' ? '↵' : shown}` : `Ctrl+${shown}`;
}

/** Where typing goes to a field, so a plain key is a letter, not a shortcut. */
export function isTypingTarget(target: unknown): boolean {
  const el = target as { closest?: (selector: string) => unknown } | null;
  return !!el?.closest?.('input, textarea, select, [contenteditable="true"]');
}

/** Whether this is a Mac (⌘ rather than Ctrl), from navigator.platform or the user agent. */
export function isMacPlatform(platform: string, userAgent: string): boolean {
  return /Mac|iPhone|iPad|iPod/.test(platform) || /Mac OS X|iPhone|iPad/.test(userAgent);
}
