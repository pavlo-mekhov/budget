import { ActivityIndicator, View } from 'react-native';

import { AppShell } from '@/components/app-shell';
import { FinanceProvider, useFinance } from '@/data/finance';
import { useTheme } from '@/hooks/use-theme';

export default function AppLayout() {
  return (
    <FinanceProvider>
      <ReadyGate />
    </FinanceProvider>
  );
}

function ReadyGate() {
  const { ready } = useFinance();
  const theme = useTheme();
  if (!ready) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.background }}>
        <ActivityIndicator color={theme.text} />
      </View>
    );
  }
  return <AppShell />;
}
