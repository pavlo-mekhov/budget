import { useEffect, useEffectEvent } from 'react';
import { Platform } from 'react-native';

import { isMacPlatform, isTypingTarget, matchesShortcut, shortcutLabel } from '@/lib/shortcuts';

const isWeb = Platform.OS === 'web' && typeof window !== 'undefined';

/** ⌘ on a Mac, Ctrl elsewhere. */
export const isMac = isWeb && isMacPlatform(navigator.platform ?? '', navigator.userAgent ?? '');

/** A shortcut as it's shown on this computer ("⌘K" or "Ctrl+K"). */
export const keyLabel = (shortcut: string) => shortcutLabel(shortcut, isMac);

/** Whether a sheet or dialog is open over the screen (react-native-web marks a Modal's content aria-modal). */
const modalOpen = () => !!document.querySelector('[aria-modal="true"]');

/**
 * Keyboard shortcuts for the web, while `active` (the screen is in front). A plain key is left alone while
 * typing in a field (unless `whileTyping`: a list's arrows from its filter box), and every shortcut while a sheet
 * is open over the screen, unless `overModals`. The window
 * listens in the capture phase: react-native-web's TextInput stops its keys from bubbling.
 */
export function useShortcuts(bindings: Record<string, () => void>, active: boolean, options: { overModals?: boolean; whileTyping?: boolean } = {}) {
  const run = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing) return;
    for (const [shortcut, action] of Object.entries(bindings)) {
      if (!matchesShortcut(e, shortcut, isMac)) continue;
      if (!shortcut.startsWith('Mod+') && !options.whileTyping && isTypingTarget(e.target)) return;
      if (!options.overModals && modalOpen()) return;
      e.preventDefault();
      action();
      return;
    }
  });
  useEffect(() => {
    if (!isWeb || !active) return;
    const onKey = (e: KeyboardEvent) => run(e);
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [active]);
}
