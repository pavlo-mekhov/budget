import '@/global.css';

import { Platform } from 'react-native';

/**
 * Design tokens. Neutral warm-gray surfaces with near-black ink; colour is
 * reserved for data (the 50/30/20 groups) and status. The group colours are
 * the first three slots of a CVD-validated categorical palette, stepped
 * separately for light and dark.
 */
export const Colors = {
  light: {
    text: '#0b0b0b',
    textSecondary: '#52514e',
    textMuted: '#76746e',
    background: '#f3f3f0',
    surface: '#fcfcfb',
    surfaceRaised: '#ffffff',
    backgroundElement: '#ecebe7',
    backgroundSelected: '#e1e0d9',
    border: 'rgba(11,11,11,0.10)',
    borderStrong: 'rgba(11,11,11,0.22)',
    track: '#e7e6e1',
    primary: '#0b0b0b',
    onPrimary: '#ffffff',
    needs: '#2a78d6',
    wants: '#eb6834',
    savings: '#1baf7a',
    positive: '#006300',
    good: '#0ca30c',
    warning: '#fab219',
    serious: '#ec835a',
    critical: '#d03b3b',
    criticalText: '#b42727',
    overlay: 'rgba(11,11,11,0.4)',
  },
  dark: {
    text: '#ffffff',
    textSecondary: '#c3c2b7',
    textMuted: '#9a988f',
    background: '#0d0d0d',
    surface: '#1a1a19',
    surfaceRaised: '#222220',
    backgroundElement: '#232321',
    backgroundSelected: '#2e2e2b',
    border: 'rgba(255,255,255,0.10)',
    borderStrong: 'rgba(255,255,255,0.24)',
    track: '#2c2c2a',
    primary: '#ffffff',
    onPrimary: '#0b0b0b',
    needs: '#3987e5',
    wants: '#d95926',
    savings: '#199e70',
    positive: '#3dbb3d',
    good: '#0ca30c',
    warning: '#fab219',
    serious: '#ec835a',
    critical: '#d03b3b',
    criticalText: '#ef6b6b',
    overlay: 'rgba(0,0,0,0.6)',
  },
} as const;

export type ThemeColor = keyof typeof Colors.light & keyof typeof Colors.dark;
export type Theme = { [K in ThemeColor]: string };

export const Fonts = Platform.select({
  ios: { sans: 'system-ui', mono: 'ui-monospace' },
  default: { sans: 'normal', mono: 'monospace' },
  web: { sans: 'var(--font-display)', mono: 'var(--font-mono)' },
});

export const Spacing = {
  half: 2,
  one: 4,
  two: 8,
  three: 16,
  four: 24,
  five: 32,
  six: 64,
} as const;

export const Radius = {
  sm: 6,
  md: 10,
  lg: 14,
  pill: 999,
} as const;

/** Layout breakpoints (px of window width). */
export const Breakpoints = {
  /** ≥ this: side navigation instead of bottom tabs. */
  sidebar: 768,
  /** ≥ this: two-column dashboards, table-style rows. */
  wide: 1100,
} as const;

export const MaxContentWidth = 1200;
