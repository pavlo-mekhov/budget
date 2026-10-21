import { useWindowDimensions } from 'react-native';

import { Breakpoints } from '@/constants/theme';

export function useBreakpoint() {
  const { width } = useWindowDimensions();
  return {
    width,
    /** Phones: bottom tabs, stacked cards, two-line rows. */
    isCompact: width < Breakpoints.sidebar,
    /** Tablets and up: side navigation. */
    hasSidebar: width >= Breakpoints.sidebar,
    /** Desktops: multi-column layouts and table rows. */
    isWide: width >= Breakpoints.wide,
  };
}
