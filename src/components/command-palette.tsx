import { router, type Href } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { Radius, Spacing } from '@/constants/theme';
import { useFinance } from '@/data/finance';
import { afterSheetsClose } from '@/hooks/use-back-to-close';
import { keyLabel, useShortcuts } from '@/hooks/use-shortcuts';
import { useTheme } from '@/hooks/use-theme';
import { filterCommands, type Command } from '@/lib/commands';

import { Icon, type IconName } from './icon';
import { ThemedText } from './themed-text';
import { Sheet, TextField } from './ui';

interface PaletteCommand extends Command {
  icon: IconName;
  href: Href;
}

/** The keys that work on a screen, listed at the foot of the palette. */
const SHORTCUTS: { keys: string[]; what: string }[] = [
  { keys: ['Mod+k'], what: 'This list' },
  { keys: ['n'], what: 'New transaction (Transactions)' },
  { keys: ['/'], what: 'Search transactions' },
  { keys: ['ArrowLeft', 'ArrowRight'], what: 'Previous or next month' },
  { keys: ['Mod+Enter'], what: 'Save the open form' },
];

/**
 * Ctrl+K (⌘K on a Mac): go to any screen or start a common task by typing a few letters. Typing anything also
 * offers a search of the transactions. ↑/↓ pick, Enter runs, Esc closes.
 */
export function CommandPalette() {
  const [open, setOpen] = useState(false);
  // A new key each time, so it opens empty.
  const [key, setKey] = useState(0);
  const show = () => {
    setKey((k) => k + 1);
    setOpen(true);
  };
  useShortcuts({ 'Mod+k': show }, !open);
  useEffect(() => {
    opener = show;
    return () => {
      opener = null;
    };
  });
  return open ? <Palette key={key} onClose={() => setOpen(false)} /> : null;
}

/** The mounted palette's way to open, for openCommandPalette. */
let opener: (() => void) | null = null;

/** Opens the palette from a button (the sidebar's), as Ctrl+K does. */
export function openCommandPalette() {
  opener?.();
}

function Palette({ onClose }: { onClose: () => void }) {
  const theme = useTheme();
  const { businesses, accounts } = useFinance();
  const hasBusiness = businesses.length > 0;
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);

  const all: PaletteCommand[] = [
    { id: 'add', label: 'Add a transaction', keywords: 'new manual cash', icon: 'add', href: { pathname: '/transactions', params: { new: '1' } }, shortcut: 'n' },
    { id: 'categorize', label: 'Categorize transactions', keywords: 'uncategorized sort file', icon: 'category', href: { pathname: '/transactions', params: { filter: 'uncategorized' } } },
    { id: 'import', label: 'Import a statement', keywords: 'csv ofx qfx pdf bank upload', icon: 'import', href: '/import' },
    { id: 'receipt', label: 'Log a receipt', keywords: 'paper tracktable', icon: 'receipt', href: '/receipts' },
    { id: 'projects', label: 'Go to Projects', keywords: 'clock in out time tracking timer hours job', icon: 'clock', href: '/projects' },
    { id: 'shared', label: 'Go to Shared', keywords: 'split roommate rent bills owe owed settle group loan partner', icon: 'people', href: '/shared' },
    { id: 'overview', label: 'Go to Overview', keywords: 'home safe to spend dashboard', icon: 'home', href: '/' },
    { id: 'transactions', label: 'Go to Transactions', keywords: 'activity list', icon: 'transactions', href: '/transactions' },
    { id: 'budget', label: 'Go to Budget', keywords: 'limits 50 30 20 plan income', icon: 'budget', href: '/budget' },
    { id: 'plan', label: 'Go to Plan', keywords: 'forecast subscriptions bills', icon: 'plan', href: '/plan' },
    { id: 'receipts', label: 'Go to Receipts', keywords: 'receipt log summary', icon: 'receipt', href: '/receipts' },
    ...(hasBusiness
      ? [
          { id: 'business', label: 'Go to Business', keywords: 't2125 hst tax revenue', icon: 'business', href: '/business' } satisfies PaletteCommand,
          { id: 'invoices', label: 'Go to Invoices', keywords: 'clients payments deposits', icon: 'transactions', href: '/invoices' } satisfies PaletteCommand,
        ]
      : []),
    { id: 'accounts', label: 'Go to Accounts', keywords: 'balances net worth cards', icon: 'accounts', href: '/accounts' },
    { id: 'settings', label: 'Go to Settings', keywords: 'categories rules profile businesses', icon: 'settings', href: '/settings' },
  ];
  // Adding one needs an account to put it in.
  const commands = all.filter((c) => accounts.length || c.id !== 'add');

  const q = query.trim();
  const found = filterCommands(commands, q);
  const search: PaletteCommand | null = q
    ? { id: 'search', label: `Search transactions for “${q}”`, icon: 'search', href: { pathname: '/transactions', params: { q } } }
    : null;
  const shown = search ? (found.length ? [...found, search] : [search]) : found;
  const at = Math.min(selected, shown.length - 1);

  function run(c: PaletteCommand | undefined) {
    if (!c) return;
    onClose();
    // Once the palette's own history entry is off, or Back would land on the page it was opened from.
    afterSheetsClose(() => router.navigate(c.href));
  }

  useShortcuts(
    {
      ArrowDown: () => setSelected((s) => Math.min(s + 1, shown.length - 1)),
      ArrowUp: () => setSelected((s) => Math.max(s - 1, 0)),
    },
    true,
    { overModals: true, whileTyping: true }
  );

  return (
    <Sheet visible onClose={onClose} title="Go to or do">
      <TextField
        label="Type a command or a search"
        value={query}
        onChangeText={(text) => {
          setQuery(text);
          setSelected(0);
        }}
        onSubmitEditing={() => run(shown[at])}
        placeholder="e.g. budget, import, Loblaws"
        autoFocus
        autoCorrect={false}
      />
      <View accessibilityRole="list">
        {shown.map((c, i) => (
          <Pressable
            key={c.id}
            onPress={() => run(c)}
            onHoverIn={() => setSelected(i)}
            accessibilityRole="button"
            accessibilityState={{ selected: i === at }}
            style={[styles.item, i === at && { backgroundColor: theme.backgroundSelected }]}>
            <Icon name={c.icon} size={18} color={theme.textSecondary} />
            <ThemedText style={{ flex: 1 }} numberOfLines={1}>
              {c.label}
            </ThemedText>
            {c.shortcut ? <Kbd keys={[c.shortcut]} /> : null}
          </Pressable>
        ))}
      </View>
      <View style={[styles.keys, { borderTopColor: theme.border }]}>
        <ThemedText type="label">Keyboard shortcuts</ThemedText>
        {SHORTCUTS.map((s) => (
          <View key={s.what} style={styles.keyRow}>
            <Kbd keys={s.keys} />
            <ThemedText type="small" themeColor="textSecondary">
              {s.what}
            </ThemedText>
          </View>
        ))}
      </View>
    </Sheet>
  );
}

function Kbd({ keys }: { keys: string[] }) {
  const theme = useTheme();
  return (
    <View style={styles.kbdRow}>
      {keys.map((k) => (
        <ThemedText key={k} type="caption" style={[styles.kbd, { borderColor: theme.borderStrong, backgroundColor: theme.backgroundElement }]}>
          {keyLabel(k)}
        </ThemedText>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  item: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, minHeight: 44, paddingHorizontal: Spacing.two, borderRadius: Radius.md },
  keys: { gap: 6, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: Spacing.three },
  keyRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  kbdRow: { flexDirection: 'row', gap: 4, minWidth: 64 },
  kbd: { borderWidth: 1, borderRadius: 4, paddingHorizontal: 6, overflow: 'hidden' },
});
