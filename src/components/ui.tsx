import { createElement, useEffect, useId, useState, type ReactNode, type Ref } from 'react';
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
  type DimensionValue,
  type Insets,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';

import { Fonts, MaxContentWidth, Radius, Spacing } from '@/constants/theme';
import { useBackToClose } from '@/hooks/use-back-to-close';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { isMac, keyLabel, useShortcuts } from '@/hooks/use-shortcuts';
import { useColorScheme } from '@/hooks/use-color-scheme';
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
  const { isCompact, hasSidebar } = useBreakpoint();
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
    // The sides matter on a phone held sideways (its notch). With a sidebar, the sidebar takes the left one.
    <SafeAreaView edges={hasSidebar ? ['top', 'right'] : ['top', 'left', 'right']} style={[styles.flex, { backgroundColor: theme.background }]}>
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

/* -------------------------------------------------------------- Touch area */

/** The smallest touch target, in points (Apple's 44; Android's 48dp is close). */
export const MIN_TOUCH = 44;

/** How far past its edges a control of this size has to reach to be MIN_TOUCH each way. */
export function touchSlop(height: number, width?: number): Insets {
  const y = Math.max(0, Math.ceil((MIN_TOUCH - height) / 2));
  const x = width == null ? 0 : Math.max(0, Math.ceil((MIN_TOUCH - width) / 2));
  return { top: y, bottom: y, left: x, right: x };
}

/**
 * The web's half of a touch slop. react-native-web ignores `hitSlop`, so an invisible box reaches past the
 * control's edges instead: it's a child of the control, so a tap on it is a tap on the control. Pass the same
 * insets as the control's `hitSlop`, which covers iOS and Android. The control mustn't clip its overflow.
 */
export function TouchSlop({ slop }: { slop: Insets }) {
  if (Platform.OS !== 'web' || !(slop.top || slop.bottom || slop.left || slop.right)) return null;
  return (
    <View
      aria-hidden
      style={{ position: 'absolute', top: -(slop.top ?? 0), bottom: -(slop.bottom ?? 0), left: -(slop.left ?? 0), right: -(slop.right ?? 0) }}
    />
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
  textColor,
  shortcut,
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
  /** The label's colour, for a button on a dark surface (the undo toast). */
  textColor?: string;
  /** Its keyboard shortcut, as useShortcuts takes it ("n", "Mod+Enter"): shown beside the label where there's likely a keyboard. */
  shortcut?: string;
}) {
  const theme = useTheme();
  const { isCompact } = useBreakpoint();
  const [hovered, setHovered] = useState(false);
  const showShortcut = !!shortcut && !!label && Platform.OS === 'web' && !isCompact;
  const bg = {
    primary: theme.primary,
    secondary: theme.surfaceRaised,
    ghost: 'transparent',
    danger: theme.critical,
  }[variant];
  const fg = textColor ?? { primary: theme.onPrimary, secondary: theme.text, ghost: theme.text, danger: '#ffffff' }[variant];
  const inactive = disabled || loading;
  // A small button keeps its look, but not its small target.
  const slop = size === 'sm' ? (label ? SM_BUTTON_SLOP : SM_ICON_BUTTON_SLOP) : NO_SLOP;

  return (
    <Pressable
      onPress={onPress}
      disabled={inactive}
      hitSlop={slop}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: !!inactive, busy: !!loading }}
      {...(shortcut && Platform.OS === 'web' ? ({ 'aria-keyshortcuts': ariaShortcut(shortcut) } as object) : null)}
      style={({ pressed }) => [
        styles.button,
        size === 'sm' && styles.buttonSm,
        !label && styles.buttonIconOnly,
        !label && size === 'sm' && styles.buttonIconOnlySm,
        { backgroundColor: bg },
        variant === 'secondary' && { borderWidth: 1, borderColor: theme.borderStrong },
        variant === 'ghost' && hovered && !textColor && { backgroundColor: theme.backgroundElement },
        (pressed || (hovered && (variant !== 'ghost' || !!textColor))) && { opacity: 0.85 },
        inactive && { opacity: 0.45 },
        style,
      ]}>
      <TouchSlop slop={slop} />
      {loading ? <ActivityIndicator size="small" color={fg} /> : icon ? <Icon name={icon} size={size === 'sm' ? 16 : 18} color={fg} /> : null}
      {label ? (
        <ThemedText type={size === 'sm' ? 'smallBold' : 'heading'} style={{ color: fg, fontSize: size === 'sm' ? 13 : 14 }}>
          {label}
        </ThemedText>
      ) : null}
      {showShortcut ? (
        <ThemedText type="caption" style={[styles.shortcut, { color: fg, borderColor: fg }]}>
          {keyLabel(shortcut!)}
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
  inputRef,
  ...props
}: TextInputProps & { label: string; error?: string | null; hint?: string; prefix?: string; inputRef?: Ref<TextInput> }) {
  const theme = useTheme();
  const [focused, setFocused] = useState(false);
  // The error, or else the hint, is read out with the field: tied to it on the web, its hint elsewhere.
  const noteId = `${useId()}-note`;
  const note = error || hint;
  const described =
    Platform.OS === 'web'
      ? ({ 'aria-invalid': error ? true : undefined, 'aria-describedby': note ? noteId : undefined } as object)
      : { accessibilityHint: note || undefined };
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
          ref={inputRef}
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
          {...described}
          style={[
            styles.input,
            { color: theme.text },
            props.multiline && { minHeight: 72, textAlignVertical: 'top' },
            Platform.OS === 'web' && ({ outlineStyle: 'none' } as object),
          ]}
        />
      </View>
      {error ? (
        <ThemedText type="caption" nativeID={noteId} style={{ color: theme.criticalText }}>
          {error}
        </ThemedText>
      ) : hint ? (
        <ThemedText type="caption" nativeID={noteId} themeColor="textMuted">
          {hint}
        </ThemedText>
      ) : null}
    </View>
  );
}

/* --------------------------------------------------------------- DateField */

/**
 * A day, as YYYY-MM-DD. On the web it's the browser's own date input, with its calendar; elsewhere a text field
 * for the same format. `onSubmit`: what Enter in it does.
 */
export function DateField({
  label,
  value,
  onChange,
  onSubmit,
  error,
  style,
}: {
  label: string;
  value: string;
  onChange: (date: string) => void;
  onSubmit?: () => void;
  error?: string | null;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const scheme = useColorSchemeName();
  const [focused, setFocused] = useState(false);
  if (Platform.OS !== 'web') {
    return (
      <TextField label={label} value={value} onChangeText={onChange} onSubmitEditing={onSubmit} placeholder="YYYY-MM-DD" autoCapitalize="none" error={error} style={style as StyleProp<TextStyle>} />
    );
  }
  return (
    <View style={[{ gap: 6 }, style]}>
      <ThemedText type="smallBold">{label}</ThemedText>
      <View
        style={[
          styles.inputWrap,
          { backgroundColor: theme.surfaceRaised, borderColor: error ? theme.critical : focused ? theme.text : theme.borderStrong },
        ]}>
        {createElement('input', {
          type: 'date',
          value,
          'aria-label': label,
          'aria-invalid': error ? true : undefined,
          onChange: (e: { target: { value: string } }) => onChange(e.target.value),
          onKeyDown: (e: { key: string; ctrlKey: boolean; metaKey: boolean; preventDefault: () => void }) => {
            if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && onSubmit) {
              e.preventDefault();
              onSubmit();
            }
          },
          onFocus: () => setFocused(true),
          onBlur: () => setFocused(false),
          // The input draws its own calendar icon: in the scheme's colours, so it shows on a dark field.
          style: {
            flex: 1,
            minWidth: 0,
            fontFamily: Fonts.sans,
            fontSize: 16,
            color: theme.text,
            background: 'transparent',
            border: 'none',
            outline: 'none',
            padding: '10px 0',
            colorScheme: scheme,
          },
        })}
      </View>
      {error ? (
        <ThemedText type="caption" style={{ color: theme.criticalText }}>
          {error}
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
        hitSlop={CHIP_SLOP}
        accessibilityRole={multiple ? 'checkbox' : 'radio'}
        accessibilityState={multiple ? { checked: on, disabled: !!disabled } : { selected: on, disabled: !!disabled }}
        style={({ pressed }) => [
          styles.chip,
          { borderColor: on ? theme.text : theme.borderStrong, backgroundColor: on ? theme.backgroundSelected : theme.surfaceRaised },
          pressed && { opacity: 0.8 },
          disabled && { opacity: 0.45 },
        ]}>
        <TouchSlop slop={CHIP_SLOP} />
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
          // Room for the chips' touch slop, which a scroll view would clip.
          contentContainerStyle={[styles.chipRowNoWrap, styles.chipRowScroll]}
          style={styles.chipScroll}
          accessibilityRole={multiple ? undefined : 'radiogroup'}
          accessibilityLabel={label}>
          {chips}
        </ScrollView>
      ) : (
        <View style={styles.chipRow} accessibilityRole={multiple ? undefined : 'radiogroup'} accessibilityLabel={label}>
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

/** How far down, or how fast (points a second), a bottom sheet is dragged to close it. */
const SWIPE_CLOSE_DISTANCE = 120;
const SWIPE_CLOSE_VELOCITY = 900;

/**
 * Bottom sheet on phones, centered dialog on larger screens. On a phone it has a grabber, and dragging its top
 * down far or fast enough closes it. On the web, Back closes it instead of leaving the page.
 *
 * `dirty`: the sheet holds edits that aren't saved. Closing it by the backdrop, Esc, Back, a swipe or the close
 * button then asks "Discard changes?" first. The sheet's own Cancel button still closes it at once.
 *
 * `onSubmit`: what Ctrl+Enter (⌘↵ on a Mac) does, from anywhere in the sheet: its Save.
 */
export function Sheet({
  visible,
  onClose,
  title,
  children,
  footer,
  dirty,
  onSubmit,
}: {
  visible: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  dirty?: boolean;
  onSubmit?: () => void;
}) {
  const theme = useTheme();
  const { isCompact } = useBreakpoint();
  const insets = useSafeAreaInsets();
  const reduceMotion = useReducedMotion();
  const [askingDiscard, setAskingDiscard] = useState(false);
  if (!visible && askingDiscard) setAskingDiscard(false);

  /** Closing other than by the sheet's own buttons. */
  const dismiss = () => (dirty ? setAskingDiscard(true) : onClose());
  useBackToClose(visible, dismiss);
  useShortcuts({ 'Mod+Enter': () => (askingDiscard ? undefined : onSubmit?.()) }, visible && !!onSubmit, { overModals: true });

  // How far a bottom sheet is dragged down from where it rests. Each opening starts at rest.
  const drag = useSharedValue(0);
  useEffect(() => {
    if (visible) drag.set(0);
  }, [visible, drag]);
  // A spring from wherever the drag let go, so a new drag can catch it mid-way.
  const settle = () => drag.set(reduceMotion ? 0 : withSpring(0, { damping: 28, stiffness: 320 }));
  const swipe = Gesture.Pan()
    .enabled(isCompact)
    .runOnJS(true)
    // Vertical drags only, so a tap on the close button is still a tap.
    .activeOffsetY([-8, 8])
    .failOffsetX([-24, 24])
    .onUpdate((e) => drag.set(Math.max(0, e.translationY)))
    .onEnd((e) => {
      const flung = e.translationY > SWIPE_CLOSE_DISTANCE || (e.translationY > 24 && e.velocityY > SWIPE_CLOSE_VELOCITY);
      if (flung && !dirty) return onClose();
      settle();
      if (flung) setAskingDiscard(true);
    })
    .onFinalize((_e, success) => {
      if (!success) settle();
    });
  const dragStyle = useAnimatedStyle(() => ({ transform: [{ translateY: drag.get() }] }));

  const discardFooter = (
    <>
      <ThemedText accessibilityRole="alert" style={{ flexBasis: '100%' }}>
        <ThemedText style={{ fontWeight: 600 }}>Discard changes?</ThemedText> What you changed here isn’t saved.
      </ThemedText>
      <Button label="Keep editing" onPress={() => setAskingDiscard(false)} />
      <Button label="Discard" variant="danger" onPress={onClose} />
    </>
  );
  const shownFooter = askingDiscard ? discardFooter : footer;

  return (
    <Modal visible={visible} transparent animationType={reduceMotion ? 'none' : isCompact ? 'slide' : 'fade'} onRequestClose={dismiss}>
      {/* A Modal is outside the app's root view on iOS and Android, so its gestures need a root of their own. */}
      <GestureHandlerRootView style={styles.overlay}>
        {/* iOS draws the keyboard over modals: pad the overlay so the sheet and its footer sit above it. The bottom sheet
            already pads for the home indicator, which the keyboard covers, hence the negative offset. */}
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          keyboardVerticalOffset={isCompact ? -insets.bottom : 0}
          style={[styles.overlay, { backgroundColor: theme.overlay }]}>
          <View style={[styles.overlay, isCompact ? styles.overlayCompact : styles.overlayCentered]}>
            <Pressable style={StyleSheet.absoluteFill} onPress={dismiss} accessibilityLabel="Close" />
            <Animated.View
              accessibilityViewIsModal
              style={[
                styles.sheet,
                { backgroundColor: theme.surface, borderColor: theme.border },
                isCompact ? [styles.sheetCompact, { paddingBottom: insets.bottom }, dragStyle] : styles.sheetCentered,
              ]}>
              <GestureDetector gesture={swipe}>
                <View style={isCompact ? styles.dragArea : undefined}>
                  {isCompact ? (
                    <View style={styles.grabberRow}>
                      <View style={[styles.grabber, { backgroundColor: theme.borderStrong }]} />
                    </View>
                  ) : null}
                  <View style={[styles.sheetHeader, isCompact && styles.sheetHeaderCompact]}>
                    <ThemedText type="subtitle" accessibilityRole="header" style={{ flexShrink: 1 }}>
                      {title}
                    </ThemedText>
                    <Button icon="close" variant="ghost" onPress={dismiss} accessibilityLabel="Close" size="sm" />
                  </View>
                </View>
              </GestureDetector>
              <ScrollView contentContainerStyle={styles.sheetBody} keyboardShouldPersistTaps="handled">
                {children}
              </ScrollView>
              {shownFooter ? <View style={[styles.sheetFooter, { borderTopColor: theme.border }]}>{shownFooter}</View> : null}
            </Animated.View>
          </View>
        </KeyboardAvoidingView>
      </GestureHandlerRootView>
    </Modal>
  );
}

/* ---------------------------------------------------------------- Skeleton */

/**
 * A placeholder shaped like content that's still loading. It holds the content's place, so nothing jumps when
 * it arrives, and pulses gently unless the system asks for less motion.
 */
export function Skeleton({
  width = '100%',
  height = 14,
  radius = Radius.sm,
  style,
}: {
  width?: DimensionValue;
  height?: number;
  radius?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const reduceMotion = useReducedMotion();
  const pulse = useSharedValue(1);
  useEffect(() => {
    if (reduceMotion) return;
    pulse.set(withRepeat(withTiming(0.5, { duration: 900 }), -1, true));
    return () => cancelAnimation(pulse);
  }, [reduceMotion, pulse]);
  const pulseStyle = useAnimatedStyle(() => ({ opacity: pulse.get() }));
  return <Animated.View aria-hidden style={[{ width, height, borderRadius: radius, backgroundColor: theme.backgroundElement }, pulseStyle, style]} />;
}

/** Holds skeletons, which are hidden from screen readers, and tells a screen reader what's loading. */
export function Loading({ label, children, style }: { label: string; children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return (
    <View accessible accessibilityRole="progressbar" accessibilityLabel={label} aria-busy style={style}>
      {children}
    </View>
  );
}

/** Rows shaped like a list of transactions: a description with a line under it, and the amount. */
export function SkeletonRows({ count = 8 }: { count?: number }) {
  return (
    <View>
      {Array.from({ length: count }, (_, i) => (
        <View key={i}>
          {i > 0 ? <Divider /> : null}
          <View style={styles.skeletonRow}>
            <View style={{ flex: 1, gap: 6 }}>
              <Skeleton width={`${55 + ((i * 17) % 30)}%`} height={14} />
              <Skeleton width={`${30 + ((i * 11) % 20)}%`} height={10} />
            </View>
            <Skeleton width={72} height={14} />
          </View>
        </View>
      ))}
    </View>
  );
}

/** A card-shaped skeleton: a label, a big figure (unless `hero` is false) and a few lines. */
export function SkeletonCard({ lines = 3, hero = true }: { lines?: number; hero?: boolean }) {
  const theme = useTheme();
  return (
    <View style={[styles.card, styles.cardPadded, { backgroundColor: theme.surface, borderColor: theme.border }]}>
      <Skeleton width={120} height={12} />
      {hero ? <Skeleton width={180} height={36} radius={Radius.md} /> : null}
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton key={i} width={`${90 - ((i * 13) % 35)}%`} height={12} />
      ))}
    </View>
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

/** A shortcut as aria-keyshortcuts writes it ("Control+Enter", "Meta+K", "N"). */
const ariaShortcut = (shortcut: string) => shortcut.replace(/^Mod\+/, isMac ? 'Meta+' : 'Control+').replace(/\+(\w)$/, (_m, k: string) => `+${k.toUpperCase()}`);

/** 'light' or 'dark', as the theme picks them. */
function useColorSchemeName(): 'light' | 'dark' {
  return useColorScheme() === 'dark' ? 'dark' : 'light';
}

const SM_BUTTON_HEIGHT = 34;
const CHIP_HEIGHT = 36;
const NO_SLOP: Insets = {};
const SM_BUTTON_SLOP = touchSlop(SM_BUTTON_HEIGHT);
const SM_ICON_BUTTON_SLOP = touchSlop(SM_BUTTON_HEIGHT, SM_BUTTON_HEIGHT);
const CHIP_SLOP = touchSlop(CHIP_HEIGHT);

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
  buttonSm: { minHeight: SM_BUTTON_HEIGHT, paddingHorizontal: 12, borderRadius: Radius.sm },
  buttonIconOnly: { width: 44, paddingHorizontal: 0 },
  buttonIconOnlySm: { width: SM_BUTTON_HEIGHT },
  shortcut: { opacity: 0.6, borderWidth: StyleSheet.hairlineWidth, borderRadius: 4, paddingHorizontal: 4, lineHeight: 16 },
  inputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: Radius.md,
    paddingHorizontal: 12,
    minHeight: 44,
  },
  // 16px on the web: iOS Safari zooms in on a focused field whose text is smaller.
  input: { flex: 1, fontSize: Platform.OS === 'web' ? 16 : 15, paddingVertical: 10, minWidth: 0 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  chipRowNoWrap: { flexDirection: 'row', gap: Spacing.two },
  chipRowScroll: { paddingVertical: (MIN_TOUCH - CHIP_HEIGHT) / 2 },
  chipScroll: { marginVertical: -(MIN_TOUCH - CHIP_HEIGHT) / 2 },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: CHIP_HEIGHT,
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
  sheetHeaderCompact: { paddingTop: Spacing.one },
  // The browser mustn't scroll the page when the top of a bottom sheet is dragged.
  dragArea: Platform.OS === 'web' ? ({ touchAction: 'none' } as object) : {},
  grabberRow: { alignItems: 'center', paddingTop: Spacing.two, paddingBottom: Spacing.one },
  grabber: { width: 36, height: 5, borderRadius: 3 },
  sheetBody: { paddingHorizontal: Spacing.three, paddingBottom: Spacing.three, gap: Spacing.three },
  sheetFooter: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
    gap: Spacing.two,
    padding: Spacing.three,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  skeletonRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three, paddingHorizontal: Spacing.three, minHeight: 56 },
  inlineError: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    borderWidth: 1,
    borderRadius: Radius.md,
    padding: 12,
  },
});
