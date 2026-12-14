import { useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Spacing } from '@/constants/theme';
import { useAuth } from '@/data/auth';
import { isUndoneButNotMarked, undoConnectorChange, watchConnectorChanges } from '@/data/connector-changes';
import { useFinance } from '@/data/finance';
import { PERSONAL } from '@/data/space-store';
import type { ConnectorChange } from '@/lib/connector-changes';
import { canEditAs } from '@/lib/members';
import type { Transaction } from '@/lib/types';

import { ThemedText } from './themed-text';
import { useUndo } from './undo-toast';
import { Button, Divider, InlineError, Loading, Money, Skeleton } from './ui';

/** How many show before "Show all": the list stays short on a phone. */
const FIRST_SHOWN = 5;

/**
 * When it happened, short: "just now", "12 min ago", "3:41 PM" earlier today, "yesterday", else the day ("Nov 3",
 * with the year when it isn't this one's).
 */
export function whenLabel(ms: number, now = Date.now()): string {
  const ago = now - ms;
  if (ago < 60_000) return 'just now';
  if (ago < 60 * 60_000) return `${Math.floor(ago / 60_000)} min ago`;
  const day = new Date(ms);
  const today = new Date(now);
  const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(day, today)) return day.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (sameDay(day, yesterday)) return 'yesterday';
  return day.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(day.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) });
}

/** The one row a change added or deleted, for its amount; null when it changed several, or only fields. */
function singleRow(change: ConnectorChange): Transaction | null {
  if (change.changes.length !== 1) return null;
  const [c] = change.changes;
  return c.kind === 'add' ? c.after : c.kind === 'delete' ? c.before : null;
}

/**
 * What connected apps changed in the person's money, newest first, each with Undo (Settings, Connected apps). Undo
 * shows as done at once and runs in the background, one at a time; if it can't be done, the change shows its Undo
 * again with the reason. Signed in only: the demo has no connected apps.
 */
export function ConnectorChangesList() {
  const { user } = useAuth();
  const { store, categories, accountsById, businesses } = useFinance();
  const toast = useUndo();
  const uid = user?.uid ?? null;
  const [changes, setChanges] = useState<ConnectorChange[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Undone here and not yet seen undone in the log: shown undone already.
  const [undoing, setUndoing] = useState<ReadonlySet<string>>(new Set());
  // Why an undo couldn't be done, by change.
  const [failed, setFailed] = useState<ReadonlyMap<string, string>>(new Map());
  const [showAll, setShowAll] = useState(false);
  // One undo at a time: two touching the same row would each read it before the other wrote.
  const queue = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    // A new account starts with a fresh screen (signing out leaves the app's screens), so there's nothing to reset.
    if (!uid) return;
    return watchConnectorChanges(
      uid,
      (list) => {
        setChanges(list);
        setLoadError(null);
      },
      (message) => {
        setChanges((cur) => cur ?? []);
        setLoadError(message);
      }
    );
  }, [uid]);

  function undo(change: ConnectorChange) {
    setUndoing((s) => new Set(s).add(change.id));
    setFailed((m) => {
      const next = new Map(m);
      next.delete(change.id);
      return next;
    });
    queue.current = queue.current.then(async () => {
      try {
        // Where it may be taken back: the person's own money and the businesses they may change, on accounts still there.
        const spaces = new Set([PERSONAL, ...businesses.filter((b) => canEditAs(b.role)).map((b) => b.id)]);
        await undoConnectorChange(store, categories, { spaces, accounts: accountsById }, change);
        toast({ message: `Undone: ${change.summary || `${change.clientName}’s change`}` });
      } catch (e) {
        const reason = e instanceof Error ? e.message : 'That couldn’t be undone.';
        if (isUndoneButNotMarked(e)) {
          // Taken back: it stays shown undone, and says the log is behind.
          setFailed((m) => new Map(m).set(change.id, reason));
          return;
        }
        setUndoing((s) => {
          const next = new Set(s);
          next.delete(change.id);
          return next;
        });
        setFailed((m) => new Map(m).set(change.id, reason));
        toast({ message: `Couldn’t undo it: ${reason}` });
      }
    });
  }

  if (!uid) return null;

  const shown = changes ? (showAll ? changes : changes.slice(0, FIRST_SHOWN)) : [];
  return (
    <View style={styles.section}>
      <ThemedText type="smallBold" accessibilityRole="header">
        What they changed
      </ThemedText>
      {changes === null ? (
        // Shaped like the rows that come: a line, a caption, the button.
        <Loading label="Loading what connected apps changed">
          {[0, 1, 2].map((i) => (
            <View key={i}>
              {i > 0 ? <Divider /> : null}
              <View style={styles.row}>
                <View style={styles.text}>
                  <Skeleton width={`${70 - i * 12}%`} height={14} />
                  <Skeleton width="40%" height={10} style={{ marginTop: 6 }} />
                </View>
                <Skeleton width={72} height={32} />
              </View>
            </View>
          ))}
        </Loading>
      ) : changes.length === 0 ? (
        loadError ? null : (
          <ThemedText type="small" themeColor="textSecondary">
            Nothing changed by connected apps yet.
          </ThemedText>
        )
      ) : (
        <View>
          {shown.map((change, i) => {
            const undone = change.undoneAt != null || undoing.has(change.id);
            const row = singleRow(change);
            return (
              <View key={change.id}>
                {i > 0 ? <Divider /> : null}
                <View style={styles.row}>
                  <View style={styles.text}>
                    <ThemedText type="small" tabular style={undone && styles.undone} numberOfLines={2}>
                      {change.summary || 'Changed your transactions'}
                    </ThemedText>
                    <ThemedText type="caption" themeColor="textSecondary" tabular numberOfLines={1}>
                      {change.clientName} · {whenLabel(change.createdAt)}
                    </ThemedText>
                  </View>
                  {row ? (
                    <Money cents={row.amountCents} currency={accountsById.get(row.accountId)?.currency} type="small" style={undone ? styles.undone : undefined} />
                  ) : null}
                  {undone ? (
                    <ThemedText type="caption" themeColor="textSecondary" style={styles.status} accessibilityLiveRegion="polite">
                      Undone
                    </ThemedText>
                  ) : (
                    <Button size="sm" icon="undo" label="Undo" accessibilityLabel={`Undo: ${change.summary}`} onPress={() => undo(change)} />
                  )}
                </View>
                <InlineError message={failed.get(change.id) ?? null} />
              </View>
            );
          })}
          {changes.length > FIRST_SHOWN ? (
            <Button
              size="sm"
              variant="ghost"
              label={showAll ? 'Show fewer' : `Show all ${changes.length}`}
              onPress={() => setShowAll((v) => !v)}
              style={{ alignSelf: 'flex-start' }}
            />
          ) : null}
        </View>
      )}
      <InlineError message={loadError} />
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: Spacing.one },
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, minHeight: 52, paddingVertical: Spacing.one },
  text: { flex: 1, minWidth: 0 },
  undone: { textDecorationLine: 'line-through', opacity: 0.6 },
  status: { minWidth: 56, textAlign: 'center' },
});
