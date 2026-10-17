import { useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';

import { MaxContentWidth, Radius, Spacing } from '@/constants/theme';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useTheme } from '@/hooks/use-theme';
import { formatMoney } from '@/lib/money';
import type { Currency } from '@/lib/types';

import { Icon, type IconName } from './icon';
import { ThemedText } from './themed-text';

/* ------------------------------------------------------------------ Screen */

export function Screen({
  title,
  subtitle,
  actions,
  children,
  scroll = true,
}: {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  scroll?: boolean;
}) {
  const theme = useTheme();
  const { isCompact } = useBreakpoint();
  const pad = isCompact ? Spacing.three : Spacing.five;

  const header = (
    <View style={[styles.screenHeader, isCompact && styles.screenHeaderCompact]}>
      <View style={{ flexShrink: 1, gap: 2 }}>
        <ThemedText type="title" accessibilityRole="header">
          {title}
        </ThemedText>
        {subtitle ? (
          typeof subtitle === 'string' ? <ThemedText themeColor="textSecondary">{subtitle}</ThemedText> : subtitle
        ) : null}
      </View>
      {actions ? <View style={styles.screenActions}>{actions}</View> : null}
    </View>
  );

  const body = (
    <View style={[styles.screenInner, { paddingHorizontal: pad, paddingTop: pad, paddingBottom: pad + Spacing.four }]}>
      {header}
      {children}
    </View>
  );

  return (
    <SafeAreaView edges={['top']} style={[styles.flex, { backgroundColor: theme.background }]}>
      {scroll ? (
        <ScrollView style={styles.flex} contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          {body}
        </ScrollView>
      ) : (
        body
      )}
    </SafeAreaView>
  );
}

/* -------------------------------------------------------------------- Card */

export function Card({
  children,
  style,
  padded = true,
  title,
  action,
}: {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
  padded?: boolean;
  title?: string;
  action?: ReactNode;
}) {
  const theme = useTheme();
  return (
    <View style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }, padded && styles.cardPadded, style]}>
      {title ? (
        <View style={[styles.cardHeader, !padded && { paddingHorizontal: Spacing.three, paddingTop: Spacing.three }]}>
          <ThemedText type="heading">{title}</ThemedText>
          {action}
        </View>
      ) : null}
      {children}
    </View>
  );
}

/**
 * Lays children out in up to `columns` equal columns. Measures its own width
 * so columns never get narrower than `minItemWidth` (a sidebar can leave a
 * tablet with less room than the window size suggests).
 */
export function Grid({
  columns,
  children,
  gap = Spacing.three,
  minItemWidth = 280,
}: {
  columns: number;
  children: ReactNode;
  gap?: number;
  minItemWidth?: number;
}) {
  const [width, setWidth] = useState(0);
  const fit = width > 0 ? Math.floor((width + gap) / (minItemWidth + gap)) : 1;
  const cols = Math.max(1, Math.min(columns, fit));
  const items = (Array.isArray(children) ? children : [children]).filter(Boolean);
  const itemWidth = cols === 1 ? '100%' : Math.floor((width - gap * (cols - 1)) / cols);
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap }} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      {items.map((child, i) => (
        <View key={i} style={{ width: itemWidth, minWidth: 0 }}>
          {child}
        </View>
      ))}
    </View>
  );
}

/* ------------------------------------------------------------------ Button */

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

export function Button({
  label,
  onPress,
  variant = 'secondary',
  icon,
  disabled,
  loading,
  size = 'md',
  accessibilityLabel,
  style,
}: {
  label?: string;
  onPress?: () => void;
  variant?: ButtonVariant;
  icon?: IconName;
  disabled?: boolean;
  loading?: boolean;
  size?: 'sm' | 'md';
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const [hovered, setHovered] = useState(false);
  const bg = {
    primary: theme.primary,
    secondary: theme.surfaceRaised,
    ghost: 'transparent',
    danger: theme.critical,
  }[variant];
  const fg = { primary: theme.onPrimary, secondary: theme.text, ghost: theme.text, danger: '#ffffff' }[variant];
  const inactive = disabled || loading;

  return (
    <Pressable
      onPress={onPress}
      disabled={inactive}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: !!inactive, busy: !!loading }}
      style={({ pressed }) => [
        styles.button,
        size === 'sm' && styles.buttonSm,
        !label && styles.buttonIconOnly,
        !label && size === 'sm' && styles.buttonIconOnlySm,
        { backgroundColor: bg },
        variant === 'secondary' && { borderWidth: 1, borderColor: theme.borderStrong },
        variant === 'ghost' && hovered && { backgroundColor: theme.backgroundElement },
        (pressed || (hovered && variant !== 'ghost')) && { opacity: 0.85 },
        inactive && { opacity: 0.45 },
        style,
      ]}>
      {loading ? <ActivityIndicator size="small" color={fg} /> : icon ? <Icon name={icon} size={size === 'sm' ? 16 : 18} color={fg} /> : null}
      {label ? (
        <ThemedText type={size === 'sm' ? 'smallBold' : 'heading'} style={{ color: fg, fontSize: size === 'sm' ? 13 : 14 }}>
          {label}
        </ThemedText>
      ) : null}
    </Pressable>
  );
}

/* --------------------------------------------------------------- TextField */

export function TextField({
  label,
  error,
  hint,
  style,
  prefix,
  ...props
}: TextInputProps & { label: string; error?: string | null; hint?: string; prefix?: string }) {
  const theme = useTheme();
  const [focused, setFocused] = useState(false);
  return (
    <View style={[{ gap: 6 }, style as StyleProp<ViewStyle>]}>
      <ThemedText type="smallBold">{label}</ThemedText>
      <View
        style={[
          styles.inputWrap,
          { backgroundColor: theme.surfaceRaised, borderColor: error ? theme.critical : focused ? theme.text : theme.borderStrong },
        ]}>
        {prefix ? <ThemedText themeColor="textSecondary">{prefix}</ThemedText> : null}
        <TextInput
          placeholderTextColor={theme.textMuted}
          {...props}
          onFocus={(e) => {
            setFocused(true);
            props.onFocus?.(e);
          }}
          onBlur={(e) => {
            setFocused(false);
            props.onBlur?.(e);
          }}
          accessibilityLabel={label}
          style={[
            styles.input,
            { color: theme.text },
            props.multiline && { minHeight: 72, textAlignVertical: 'top' },
            Platform.OS === 'web' && ({ outlineStyle: 'none' } as object),
          ]}
        />
      </View>
      {error ? (
        <ThemedText type="caption" style={{ color: theme.criticalText }}>
          {error}
        </ThemedText>
      ) : hint ? (
        <ThemedText type="caption" themeColor="textMuted">
          {hint}
        </ThemedText>
      ) : null}
    </View>
  );
}

/* ------------------------------------------------------------------- Chips */

export interface ChipOption<T extends string | number> {
  value: T;
  label: string;
  color?: string;
}

/** Single- or multi-select pill group. Wraps on small screens. */
export function ChipGroup<T extends string | number>({
  options,
  value,
  onChange,
  label,
  multiple,
  scroll,
  disabled,
}: {
  options: ChipOption<T>[];
  value: T | T[] | null;
  onChange: (value: T) => void;
  label?: string;
  multiple?: boolean;
  /** One horizontally scrolling row instead of wrapping (for filter bars on phones). */
  scroll?: boolean;
  disabled?: boolean;
}) {
  const theme = useTheme();
  const selected = (v: T) => (Array.isArray(value) ? value.includes(v) : value === v);
  const chips = options.map((o) => {
    const on = selected(o.value);
    return (
      <Pressable
        key={String(o.value)}
        onPress={() => onChange(o.value)}
        disabled={disabled}
        accessibilityRole={multiple ? 'checkbox' : 'radio'}
        accessibilityState={multiple ? { checked: on, disabled: !!disabled } : { selected: on, disabled: !!disabled }}
        style={({ pressed }) => [
          styles.chip,
          { borderColor: on ? theme.text : theme.borderStrong, backgroundColor: on ? theme.backgroundSelected : theme.surfaceRaised },
          pressed && { opacity: 0.8 },
          disabled && { opacity: 0.45 },
        ]}>
        {o.color ? <View style={[styles.dot, { backgroundColor: o.color }]} /> : null}
        <ThemedText type="small" style={{ fontWeight: on ? 600 : 400 }}>
          {o.label}
        </ThemedText>
        {on && multiple ? <Icon name="check" size={14} color={theme.text} /> : null}
      </Pressable>
    );
  });
  return (
    <View style={{ gap: 6 }}>
      {label ? <ThemedText type="smallBold">{label}</ThemedText> : null}
      {scroll ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chipRowNoWrap}
          accessibilityRole={multiple ? undefined : 'radiogroup'}>
          {chips}
        </ScrollView>
      ) : (
        <View style={styles.chipRow} accessibilityRole={multiple ? undefined : 'radiogroup'}>
          {chips}
        </View>
      )}
    </View>
  );
}

/* ------------------------------------------------------------------- Meter */

/**
 * Horizontal progress meter. The fill turns critical (with an "over" label)
 * when the value passes the max — colour is never the only signal.
 */
export function Meter({
  value,
  max,
  color,
  height = 8,
  accessibilityLabel,
}: {
  value: number;
  max: number;
  color: string;
  height?: number;
  accessibilityLabel: string;
}) {
  const theme = useTheme();
  const ratio = max > 0 ? value / max : value > 0 ? 1 : 0;
  const over = ratio > 1;
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityLabel={accessibilityLabel}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(Math.min(ratio, 1) * 100) }}
      style={[styles.meterTrack, { height, backgroundColor: theme.track, borderRadius: height / 2 }]}>
      <View
        style={{
          width: `${Math.max(0, Math.min(ratio, 1)) * 100}%`,
          height: '100%',
          backgroundColor: over ? theme.critical : color,
          borderRadius: height / 2,
        }}
      />
    </View>
  );
}

/* ------------------------------------------------------------- StatusBadge */

export type Status = 'good' | 'info' | 'warning' | 'critical';

const STATUS_ICON: Record<Status, IconName> = { good: 'good', info: 'info', warning: 'warning', critical: 'critical' };

export function StatusIcon({ status, size = 18 }: { status: Status; size?: number }) {
  const theme = useTheme();
  const color = { good: theme.good, info: theme.textSecondary, warning: theme.warning, critical: theme.critical }[status];
  return <Icon name={STATUS_ICON[status]} size={size} color={color} />;
}

export function Badge({ label, status }: { label: string; status: Status }) {
  const theme = useTheme();
  return (
    <View style={[styles.badge, { borderColor: theme.border, backgroundColor: theme.backgroundElement }]}>
      <StatusIcon status={status} size={14} />
      <ThemedText type="caption" themeColor="text">
        {label}
      </ThemedText>
    </View>
  );
}

/* ------------------------------------------------------------------- Money */

export function Money({
  cents,
  currency,
  colorize,
  signed,
  type = 'default',
  style,
}: {
  cents: number;
  currency?: Currency;
  /** Green for money in. */
  colorize?: boolean;
  signed?: boolean;
  type?: 'default' | 'hero' | 'title' | 'subtitle' | 'heading' | 'small' | 'smallBold';
  style?: object;
}) {
  const theme = useTheme();
  return (
    <ThemedText
      type={type}
      tabular
      style={[colorize && cents > 0 && { color: theme.positive }, style]}>
      {formatMoney(cents, { currency, signed })}
    </ThemedText>
  );
}

/* -------------------------------------------------------------- EmptyState */

export function EmptyState({ icon, title, body, action }: { icon: IconName; title: string; body: string; action?: ReactNode }) {
  const theme = useTheme();
  return (
    <View style={styles.empty}>
      <View style={[styles.emptyIcon, { backgroundColor: theme.backgroundElement }]}>
        <Icon name={icon} size={24} color={theme.textSecondary} />
      </View>
      <ThemedText type="heading" style={{ textAlign: 'center' }}>
        {title}
      </ThemedText>
      <ThemedText themeColor="textSecondary" style={{ textAlign: 'center', maxWidth: 420 }}>
        {body}
      </ThemedText>
      {action}
    </View>
  );
}

/* ------------------------------------------------------------------- Sheet */

/** Bottom sheet on phones, centered dialog on larger screens. */
export function Sheet({
  visible,
  onClose,
  title,
  children,
  footer,
}: {
  visible: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const theme = useTheme();
  const { isCompact } = useBreakpoint();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible={visible} transparent animationType={isCompact ? 'slide' : 'fade'} onRequestClose={onClose}>
      {/* iOS draws the keyboard over modals: pad the overlay so the sheet and its footer sit above it. The bottom sheet
          already pads for the home indicator, which the keyboard covers, hence the negative offset. */}
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={isCompact ? -insets.bottom : 0}
        style={[styles.overlay, { backgroundColor: theme.overlay }]}>
        <View style={[styles.overlay, isCompact ? styles.overlayCompact : styles.overlayCentered]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="Close" />
          <View
            accessibilityViewIsModal
            style={[
              styles.sheet,
              { backgroundColor: theme.surface, borderColor: theme.border },
              isCompact ? [styles.sheetCompact, { paddingBottom: insets.bottom }] : styles.sheetCentered,
            ]}>
            <View style={styles.sheetHeader}>
              <ThemedText type="subtitle" accessibilityRole="header" style={{ flexShrink: 1 }}>
                {title}
              </ThemedText>
              <Button icon="close" variant="ghost" onPress={onClose} accessibilityLabel="Close" size="sm" />
            </View>
            <ScrollView contentContainerStyle={styles.sheetBody} keyboardShouldPersistTaps="handled">
              {children}
            </ScrollView>
            {footer ? <View style={[styles.sheetFooter, { borderTopColor: theme.border }]}>{footer}</View> : null}
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

/* ----------------------------------------------------------------- Divider */

export function Divider({ inset = 0 }: { inset?: number }) {
  const theme = useTheme();
  return <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: theme.border, marginLeft: inset }} />;
}

export function InlineError({ message }: { message: string | null }) {
  const theme = useTheme();
  if (!message) return null;
  return (
    <View accessibilityRole="alert" style={[styles.inlineError, { borderColor: theme.critical, backgroundColor: theme.backgroundElement }]}>
      <StatusIcon status="critical" size={16} />
      <ThemedText type="small" style={{ flexShrink: 1 }}>
        {message}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  scrollContent: { flexGrow: 1, alignItems: 'center' },
  screenInner: { width: '100%', maxWidth: MaxContentWidth, gap: Spacing.three },
  screenHeader: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    gap: Spacing.three,
    marginBottom: Spacing.two,
    flexWrap: 'wrap',
  },
  screenHeaderCompact: { alignItems: 'flex-start' },
  screenActions: { flexDirection: 'row', gap: Spacing.two, flexWrap: 'wrap' },
  card: { borderWidth: 1, borderRadius: Radius.lg, overflow: 'hidden' },
  cardPadded: { padding: Spacing.three, gap: Spacing.three },
  cardHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: Spacing.two },
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.two,
    minHeight: 44,
    paddingHorizontal: Spacing.three,
    borderRadius: Radius.md,
  },
  buttonSm: { minHeight: 34, paddingHorizontal: 12, borderRadius: Radius.sm },
  buttonIconOnly: { width: 44, paddingHorizontal: 0 },
  buttonIconOnlySm: { width: 34 },
  inputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: Radius.md,
    paddingHorizontal: 12,
    minHeight: 44,
  },
  input: { flex: 1, fontSize: 15, paddingVertical: 10, minWidth: 0 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  chipRowNoWrap: { flexDirection: 'row', gap: Spacing.two },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: Radius.pill,
    borderWidth: 1,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  meterTrack: { width: '100%', overflow: 'hidden' },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: Radius.pill,
    borderWidth: 1,
    alignSelf: 'flex-start',
  },
  empty: { alignItems: 'center', gap: Spacing.two, paddingVertical: Spacing.five, paddingHorizontal: Spacing.three },
  emptyIcon: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  overlay: { flex: 1 },
  overlayCompact: { justifyContent: 'flex-end' },
  overlayCentered: { justifyContent: 'center', alignItems: 'center', padding: Spacing.four },
  sheet: { borderWidth: 1, overflow: 'hidden' },
  sheetCompact: { borderTopLeftRadius: Radius.lg, borderTopRightRadius: Radius.lg, maxHeight: '92%', width: '100%' },
  sheetCentered: { borderRadius: Radius.lg, width: '100%', maxWidth: 560, maxHeight: '90%' },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.three,
    paddingTop: Spacing.three,
    paddingBottom: Spacing.two,
    gap: Spacing.two,
  },
  sheetBody: { paddingHorizontal: Spacing.three, paddingBottom: Spacing.three, gap: Spacing.three },
  sheetFooter: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
    gap: Spacing.two,
    padding: Spacing.three,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  inlineError: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    borderWidth: 1,
    borderRadius: Radius.md,
    padding: 12,
  },
});
