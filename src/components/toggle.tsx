import { useEffect, type ReactNode } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from 'react-native-reanimated';

import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

import { ThemedText } from './themed-text';

const TRACK_W = 40;
const TRACK_H = 24;
const THUMB = 18;
const TRAVEL = TRACK_W - THUMB - 6;

/**
 * A setting that's on or off: its label, an optional line under it, and a switch. The whole row is the control (a
 * switch to screen readers), at least 48 tall, so it's easy to hit. The thumb slides from wherever it is, unless the
 * system asks for less motion.
 */
export function ToggleRow({
  label,
  note,
  value,
  onChange,
  disabled,
}: {
  label: string;
  note?: ReactNode;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  const theme = useTheme();
  const reduceMotion = useReducedMotion();
  const x = useSharedValue(value ? TRAVEL : 0);
  useEffect(() => {
    x.set(reduceMotion ? (value ? TRAVEL : 0) : withTiming(value ? TRAVEL : 0, { duration: 160 }));
  }, [value, reduceMotion, x]);
  const thumbStyle = useAnimatedStyle(() => ({ transform: [{ translateX: x.get() }] }));

  return (
    <Pressable
      onPress={() => onChange(!value)}
      disabled={disabled}
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled: !!disabled }}
      style={({ pressed }) => [styles.row, pressed && { opacity: 0.8 }, disabled && { opacity: 0.45 }]}>
      <View style={styles.text}>
        <ThemedText>{label}</ThemedText>
        {note ? (
          <ThemedText type="caption" themeColor="textSecondary">
            {note}
          </ThemedText>
        ) : null}
      </View>
      <View
        aria-hidden
        style={[styles.track, { backgroundColor: value ? theme.primary : theme.track, borderColor: value ? theme.primary : theme.borderStrong }]}>
        <Animated.View style={[styles.thumb, { backgroundColor: value ? theme.onPrimary : theme.textMuted }, thumbStyle]} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three, minHeight: 48, paddingVertical: Spacing.one },
  text: { flex: 1, minWidth: 0, gap: 2 },
  track: { width: TRACK_W, height: TRACK_H, borderRadius: TRACK_H / 2, borderWidth: 1, padding: 2, justifyContent: 'center' },
  thumb: { width: THUMB, height: THUMB, borderRadius: THUMB / 2 },
});
