import { SymbolView, type AndroidSymbol, type SFSymbol } from 'expo-symbols';
import type { StyleProp, ViewStyle } from 'react-native';

/** App icon names → SF Symbols (iOS) and Material Symbols (Android/web). */
const ICONS = {
  home: ['house', 'home'],
  transactions: ['list.bullet.rectangle', 'receipt_long'],
  budget: ['chart.pie', 'donut_large'],
  accounts: ['building.columns', 'account_balance'],
  import: ['square.and.arrow.down', 'upload_file'],
  settings: ['gearshape', 'settings'],
  add: ['plus', 'add'],
  close: ['xmark', 'close'],
  delete: ['trash', 'delete'],
  edit: ['pencil', 'edit'],
  check: ['checkmark', 'check'],
  search: ['magnifyingglass', 'search'],
  warning: ['exclamationmark.triangle', 'warning'],
  critical: ['exclamationmark.octagon', 'error'],
  good: ['checkmark.seal', 'verified'],
  info: ['lightbulb', 'lightbulb'],
  chevronLeft: ['chevron.left', 'chevron_left'],
  chevronRight: ['chevron.right', 'chevron_right'],
  logout: ['rectangle.portrait.and.arrow.right', 'logout'],
  repeat: ['repeat', 'event_repeat'],
  copy: ['doc.on.doc', 'content_copy'],
  trendingUp: ['chart.line.uptrend.xyaxis', 'trending_up'],
  savings: ['banknote', 'savings'],
  category: ['tag', 'category'],
  sparkle: ['sparkles', 'auto_awesome'],
  card: ['creditcard', 'credit_card'],
  business: ['briefcase', 'business_center'],
  wallet: ['wallet.pass', 'account_balance_wallet'],
  rule: ['list.bullet.indent', 'rule'],
  person: ['person', 'person'],
  undo: ['arrow.uturn.backward', 'undo'],
  download: ['arrow.down.doc', 'download'],
  plan: ['calendar', 'calendar_month'],
  receipt: ['doc.plaintext', 'receipt'],
  clock: ['clock', 'schedule'],
  project: ['folder', 'folder'],
  people: ['person.2', 'group'],
  rotate: ['rotate.right', 'rotate_right'],
} as const satisfies Record<string, readonly [SFSymbol, AndroidSymbol]>;

export type IconName = keyof typeof ICONS;

export function Icon({
  name,
  size = 20,
  color,
  style,
}: {
  name: IconName;
  size?: number;
  color: string;
  style?: StyleProp<ViewStyle>;
}) {
  const [ios, material] = ICONS[name];
  return (
    <SymbolView
      name={{ ios, android: material, web: material }}
      size={size}
      tintColor={color}
      style={style}
      // Icons are decorative; buttons carry their own labels.
      accessibilityElementsHidden
      importantForAccessibility="no"
    />
  );
}
