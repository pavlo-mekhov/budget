import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { formatDay } from '@/lib/dates';
import type { ForecastDay } from '@/lib/forecast';
import { formatMoney } from '@/lib/money';

import { ThemedText } from './themed-text';

const HEIGHT = 140;

/**
 * The forecast's total day by day, as bars from zero drawn with plain Views (no charting library): up for
 * money, down (critical) below zero, the lowest day in full ink. Its label reads the start, the lowest
 * point and the end, so a screen reader gets what the picture shows.
 */
export function ForecastChart({ days, lowest }: { days: ForecastDay[]; lowest: ForecastDay }) {
  const theme = useTheme();
  const [width, setWidth] = useState(0);
  const values = days.map((d) => d.cents);
  const top = Math.max(0, ...values);
  const bottom = Math.min(0, ...values);
  const span = top - bottom || 1;
  const zero = (top / span) * HEIGHT;
  const last = days[days.length - 1];
  // A gap between bars only while they're wide enough to show it.
  const gap = width / days.length >= 6 ? 1 : 0;

  return (
    <View style={{ gap: Spacing.one }}>
      <View
        accessibilityRole="image"
        accessibilityLabel={`Forecast: ${formatMoney(days[0].cents)} today, lowest ${formatMoney(lowest.cents)} on ${formatDay(lowest.date)}, ${formatMoney(last.cents)} on ${formatDay(last.date)}.`}
        onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
        style={[styles.plot, { gap }]}>
        {bottom < 0 ? <View style={[styles.zero, { top: zero, backgroundColor: theme.borderStrong }]} /> : null}
        {days.map((d) => {
          const h = Math.max((Math.abs(d.cents) / span) * HEIGHT, d.cents === 0 ? 0 : 1);
          const isLowest = d.date === lowest.date;
          return (
            <View key={d.date} style={styles.column}>
              <View
                style={{
                  position: 'absolute',
                  left: 0,
                  right: 0,
                  height: h,
                  top: d.cents >= 0 ? zero - h : zero,
                  backgroundColor: isLowest ? theme.text : d.cents < 0 ? theme.critical : theme.needs,
                  borderRadius: 1,
                }}
              />
            </View>
          );
        })}
      </View>
      <View style={styles.axis}>
        <ThemedText type="caption">Today</ThemedText>
        <ThemedText type="caption">{formatDay(last.date)}</ThemedText>
      </View>
      <View style={styles.axis}>
        <ThemedText type="caption" tabular>
          Top {formatMoney(top, { compact: true })}
        </ThemedText>
        {bottom < 0 ? (
          <ThemedText type="caption" tabular style={{ color: theme.criticalText }}>
            Bottom {formatMoney(bottom, { compact: true })}
          </ThemedText>
        ) : (
          <ThemedText type="caption">Bars start at $0</ThemedText>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  plot: { height: HEIGHT, flexDirection: 'row', width: '100%' },
  column: { flex: 1, height: HEIGHT, minWidth: 0 },
  zero: { position: 'absolute', left: 0, right: 0, height: StyleSheet.hairlineWidth },
  axis: { flexDirection: 'row', justifyContent: 'space-between', gap: Spacing.two },
});
