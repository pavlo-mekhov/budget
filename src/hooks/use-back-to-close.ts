import { useEffectEvent, useLayoutEffect } from 'react';
import { Platform } from 'react-native';

import { createSheetHistory, type SheetHistory } from '@/lib/sheet-history';

let shared: SheetHistory | null = null;

/** The one history of open sheets, on the web; null elsewhere (Android's Back reaches a Modal's onRequestClose). */
function sheetHistory(): SheetHistory | null {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return null;
  shared ??= createSheetHistory(window);
  return shared;
}

/**
 * While `active`, the browser's Back (or Android's, in the installed web app) calls `onBack` instead of leaving
 * the page. A layout effect, so the entry is pushed and popped as React commits: before anything a later
 * timeout does (afterSheetsClose).
 */
export function useBackToClose(active: boolean, onBack: () => void) {
  const back = useEffectEvent(onBack);
  useLayoutEffect(() => {
    const history = sheetHistory();
    if (!active || !history) return;
    const key = history.open(() => back());
    return () => history.release(key);
  }, [active]);
}

/**
 * Run `fn` once the sheets closing now are gone from the browser's history. Navigate from inside a sheet with
 * this, after closing it: a page pushed first would be the one our history.back() takes off.
 */
export function afterSheetsClose(fn: () => void) {
  const history = sheetHistory();
  if (history) history.afterClose(fn);
  else fn();
}
