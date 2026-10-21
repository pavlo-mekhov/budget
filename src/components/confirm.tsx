import { useCallback, useRef, useState, type ReactNode } from 'react';

import { ThemedText } from './themed-text';
import { Button, Sheet } from './ui';

interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel: string;
  destructive?: boolean;
}

function usePendingConfirm() {
  const [options, setOptions] = useState<ConfirmOptions | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const confirm = useCallback((opts: ConfirmOptions) => {
    setOptions(opts);
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
    });
  }, []);

  const close = (ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    setOptions(null);
  };

  return { options, confirm, close };
}

/**
 * Promise-based confirm dialog. React Native's Alert does nothing on web, so
 * destructive actions use this instead. Inside an open Sheet, use
 * useSheetConfirm.
 *
 *   const [confirmDialog, confirm] = useConfirm();
 *   if (await confirm({...})) deleteThing();
 *   return <>{...}{confirmDialog}</>;
 */
export function useConfirm(): [ReactNode, (options: ConfirmOptions) => Promise<boolean>] {
  const { options, confirm, close } = usePendingConfirm();

  const dialog = (
    <Sheet
      visible={options !== null}
      onClose={() => close(false)}
      title={options?.title ?? ''}
      footer={
        <>
          <Button label="Cancel" onPress={() => close(false)} />
          <Button
            label={options?.confirmLabel ?? 'OK'}
            variant={options?.destructive ? 'danger' : 'primary'}
            onPress={() => close(true)}
          />
        </>
      }>
      <ThemedText themeColor="textSecondary">{options?.message}</ThemedText>
    </Sheet>
  );

  return [dialog, confirm];
}

/**
 * useConfirm for an action inside an open Sheet: the question replaces the
 * Sheet's footer instead of opening a second dialog. iOS presents every Modal
 * from the screen, which is already presenting the Sheet, so a second one
 * would never appear.
 *
 *   const [confirmFooter, confirm] = useSheetConfirm();
 *   <Sheet footer={confirmFooter ?? <>...</>}>
 */
export function useSheetConfirm(): [ReactNode, (options: ConfirmOptions) => Promise<boolean>] {
  const { options, confirm, close } = usePendingConfirm();

  const footer = options ? (
    <>
      <ThemedText accessibilityRole="alert" style={{ flexBasis: '100%' }}>
        <ThemedText style={{ fontWeight: 600 }}>{options.title}</ThemedText> {options.message}
      </ThemedText>
      <Button label="Cancel" onPress={() => close(false)} />
      <Button label={options.confirmLabel} variant={options.destructive ? 'danger' : 'primary'} onPress={() => close(true)} />
    </>
  ) : null;

  return [footer, confirm];
}
