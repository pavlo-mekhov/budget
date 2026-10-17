import { StyleSheet, Text, type TextProps } from 'react-native';

import { Fonts, ThemeColor } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

export type ThemedTextProps = TextProps & {
  type?: 'default' | 'hero' | 'title' | 'subtitle' | 'heading' | 'small' | 'smallBold' | 'caption' | 'label' | 'link' | 'code';
  themeColor?: ThemeColor;
  /** Align digits in columns. */
  tabular?: boolean;
};

export function ThemedText({ style, type = 'default', themeColor, tabular, ...rest }: ThemedTextProps) {
  const theme = useTheme();

  return (
    <Text
      style={[
        { color: theme[themeColor ?? (type === 'caption' || type === 'label' ? 'textSecondary' : 'text')] },
        styles[type],
        type === 'link' && { color: theme.needs },
        tabular && styles.tabular,
        style,
      ]}
      {...rest}
    />
  );
}

const styles = StyleSheet.create({
  default: { fontSize: 15, lineHeight: 22, fontWeight: 400 },
  hero: { fontSize: 40, lineHeight: 46, fontWeight: 700, letterSpacing: -0.8 },
  title: { fontSize: 28, lineHeight: 34, fontWeight: 700, letterSpacing: -0.4 },
  subtitle: { fontSize: 20, lineHeight: 26, fontWeight: 600 },
  heading: { fontSize: 16, lineHeight: 22, fontWeight: 600 },
  small: { fontSize: 13, lineHeight: 18, fontWeight: 400 },
  smallBold: { fontSize: 13, lineHeight: 18, fontWeight: 600 },
  caption: { fontSize: 12, lineHeight: 16, fontWeight: 500 },
  label: { fontSize: 12, lineHeight: 16, fontWeight: 600, letterSpacing: 0.4, textTransform: 'uppercase' },
  link: { fontSize: 14, lineHeight: 20, fontWeight: 600 },
  code: { fontFamily: Fonts.mono, fontSize: 12, lineHeight: 18 },
  tabular: { fontVariant: ['tabular-nums'] },
});
