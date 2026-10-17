import { useCallback, useRef, useState, type ReactNode } from 'react';

import { ThemedText } from './themed-text';
import { Button, Sheet } from './ui';

interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel: string;
  destructive?: boolean;
}

/**
 * Promise-based confirm dialog. React Native's Alert does nothing on web, so
 * destructive actions use this instead.
 *
 *   const [confirmDialog, confirm] = useConfirm();
 *   if (await confirm({...})) deleteThing();
 *   return <>{...}{confirmDialog}</>;
 */
export function useConfirm(): [ReactNode, (options: ConfirmOptions) => Promise<boolean>] {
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
