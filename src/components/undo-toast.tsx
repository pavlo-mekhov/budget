import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type PropsWithChildren } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import Animated, { FadeInDown, FadeOutDown } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Radius, Spacing } from '@/constants/theme';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useTheme } from '@/hooks/use-theme';

import { ThemedText } from './themed-text';
import { Button } from './ui';

/** How long a toast offers Undo before it goes (and a delayed action is done). */
export const UNDO_MS = 6000;

export interface UndoOptions {
  /** What was done, in a few words ("Rule deleted"). */
  message: string;
  /** Puts it back. With `commit`, it's the delayed action that's called off instead, so it can be left out. */
  undo?: () => void | Promise<void>;
  /**
   * A delayed action: done once the toast goes without Undo, when another toast replaces it, or when the page is
   * hidden (closing the tab mustn't lose it, nor leave it half done).
   */
  commit?: () => void | Promise<void>;
  /** Rows to leave out of lists until then: what a delayed delete will delete. */
  hides?: string[];
}

interface Toast extends UndoOptions {
  seq: number;
}

interface UndoContextValue {
  show: (options: UndoOptions) => void;
  hidden: ReadonlySet<string>;
}

const UndoContext = createContext<UndoContextValue>({ show: () => undefined, hidden: new Set() });

/** Shows "Done · Undo" for an action that can be taken back, instead of asking first. */
export function useUndo() {
  return useContext(UndoContext).show;
}

/** The rows a pending delete hides. */
export function useHiddenByUndo(): ReadonlySet<string> {
  return useContext(UndoContext).hidden;
}

/**
 * The app's undo toast: one at a time, at the bottom of the screen (above the tab bar on a phone). A new one
 * finishes the one before. A failed undo or delayed action says so in the toast.
 */
export function UndoProvider({ children }: PropsWithChildren) {
  const [toast, setToast] = useState<Toast | null>(null);
  const current = useRef<Toast | null>(null);
  const seq = useRef(0);

  const report = useCallback((message: string) => {
    const next = { message, seq: ++seq.current };
    current.current = next;
    setToast(next);
  }, []);

  /** Ends the current toast: its delayed action is done, unless `undone`. */
  const finish = useCallback(
    (undone: boolean) => {
      const t = current.current;
      if (!t) return;
      current.current = null;
      setToast(null);
      const action = undone ? t.undo : t.commit;
      if (!action) return;
      Promise.resolve()
        .then(action)
        .catch((e) => report(e instanceof Error ? e.message : undone ? 'That couldn’t be undone.' : 'That didn’t save.'));
    },
    [report]
  );

  const show = useCallback(
    (options: UndoOptions) => {
      finish(false);
      const next = { ...options, seq: ++seq.current };
      current.current = next;
      setToast(next);
    },
    [finish]
  );

  // Each toast goes after UNDO_MS.
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => {
      if (current.current?.seq === toast.seq) finish(false);
    }, UNDO_MS);
    return () => clearTimeout(timer);
  }, [toast, finish]);

  // Leaving the page does what's pending, so a delete the user saw happen isn't lost.
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    const onHide = () => finish(false);
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, [finish]);

  const hidden = useMemo(() => new Set(toast?.hides ?? []), [toast]);
  const value = useMemo(() => ({ show, hidden }), [show, hidden]);

  return (
    <UndoContext.Provider value={value}>
      <View style={styles.flex}>
        {children}
        {toast ? <ToastView key={toast.seq} toast={toast} onUndo={() => finish(true)} onClose={() => finish(false)} /> : null}
      </View>
    </UndoContext.Provider>
  );
}

function ToastView({ toast, onUndo, onClose }: { toast: Toast; onUndo: () => void; onClose: () => void }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { hasSidebar } = useBreakpoint();
  const canUndo = !!(toast.undo || toast.commit);
  // Above the phone's tab bar (52 tall, padded for the home indicator), or near the bottom beside the sidebar.
  const bottom = hasSidebar ? Spacing.four : 52 + 6 + Math.max(insets.bottom, 6) + Spacing.two;
  return (
    <View pointerEvents="box-none" style={[styles.wrap, { bottom }]}>
      <Animated.View
        entering={FadeInDown.duration(180)}
        exiting={FadeOutDown.duration(140)}
        accessibilityLiveRegion="polite"
        accessibilityRole="alert"
        style={[styles.toast, { backgroundColor: theme.primary, shadowColor: '#000' }]}>
        <ThemedText type="small" style={{ color: theme.onPrimary, flexShrink: 1 }}>
          {toast.message}
        </ThemedText>
        {canUndo ? (
          <Button size="sm" variant="ghost" icon="undo" label="Undo" onPress={onUndo} style={[styles.undo, { borderColor: theme.onPrimary }]} textColor={theme.onPrimary} />
        ) : null}
        <Button size="sm" variant="ghost" icon="close" accessibilityLabel="Dismiss" onPress={onClose} textColor={theme.onPrimary} />
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  wrap: { position: 'absolute', left: Spacing.three, right: Spacing.three, alignItems: 'center', zIndex: 1000 },
  toast: {
    maxWidth: 520,
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    paddingVertical: Spacing.one,
    paddingLeft: Spacing.three,
    paddingRight: Spacing.one,
    borderRadius: Radius.lg,
    shadowOpacity: 0.2,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  undo: { borderWidth: 1 },
});
