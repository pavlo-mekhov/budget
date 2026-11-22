import * as DocumentPicker from 'expo-document-picker';
import { useEffect, useRef, useState } from 'react';
import { Linking, Platform, View } from 'react-native';

import { Spacing } from '@/constants/theme';
import { useFinance, useRulesOf } from '@/data/finance';
import { discardSharedReceipt, useSharedReceipt } from '@/data/pwa';
import { rulesFor, toBusinessCategories } from '@/lib/business';
import { categorize } from '@/lib/categorize';
import { formatDay } from '@/lib/dates';
import { filingBusiness, namesFor } from '@/lib/members';
import { formatMoney } from '@/lib/money';
import { isHeic, RECEIPT_PICK_TYPES, RECEIPT_PICK_TYPES_WEB } from '@/lib/pwa';
import { receiptParts, STILL_READING, STILL_READING_REPLACEMENT, type ReceiptResult } from '@/lib/receipts';
import { ownNamesOf, type Split, type Transaction } from '@/lib/types';

import { ThemedText } from './themed-text';
import { Button, InlineError } from './ui';

/** Claude reads images up to about 8000 px a side but is best near this; it also keeps uploads small. */
const MAX_SIDE = 2000;
const MAX_BYTES = 10 * 1024 * 1024;

/** What the receipt pickers offer here (the web's names .heic too). */
export const PICK_TYPES = Platform.OS === 'web' ? RECEIPT_PICK_TYPES_WEB : RECEIPT_PICK_TYPES;

type Decoded = { source: CanvasImageSource; width: number; height: number; close: () => void };

/**
 * A photo as a JPEG at most MAX_SIDE px a side (or shrunk by `scaleOf`), on the web: phones' HEIC photos and huge
 * originals become something Claude reads. The browser turns it upright by its EXIF orientation as it decodes it. A
 * PDF goes as it is.
 */
export async function prepare(
  blob: Blob,
  type: string,
  scaleOf: (width: number, height: number) => number = (w, h) => Math.min(1, MAX_SIDE / Math.max(w, h))
): Promise<{ blob: Blob; contentType: string }> {
  if (type === 'application/pdf' || Platform.OS !== 'web') return { blob, contentType: type };
  let image: Decoded;
  try {
    image = await decodeImage(blob);
  } catch (e) {
    // Only Safari opens HEIC photos itself; elsewhere libheif decodes them (below).
    if (!isHeic(new Uint8Array(await blob.slice(0, 12).arrayBuffer()))) throw e;
    image = await decodeHeic(blob);
  }
  try {
    const scale = scaleOf(image.width, image.height);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(image.width * scale);
    canvas.height = Math.round(image.height * scale);
    canvas.getContext('2d')!.drawImage(image.source, 0, 0, canvas.width, canvas.height);
    const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    if (!jpeg) throw new Error('That image couldn’t be converted. Try a JPEG or PNG.');
    return { blob: jpeg, contentType: 'image/jpeg' };
  } finally {
    image.close();
  }
}

async function decodeImage(blob: Blob): Promise<Decoded> {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('That image couldn’t be opened. Try a JPEG or PNG.'));
      el.src = url;
    });
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => undefined };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * A HEIC photo decoded by libheif (heic-to, WebAssembly in a worker), turned upright by the rotation stored in it.
 * Its 3 MB is a chunk of its own, loaded the first time a HEIC photo comes up; the `csp` build runs without eval.
 */
async function decodeHeic(blob: Blob): Promise<Decoded> {
  try {
    const { heicTo } = await import('heic-to/csp');
    const bitmap = await heicTo({ blob, type: 'bitmap' });
    return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
  } catch {
    throw new Error('That HEIC photo couldn’t be converted. Try exporting it as a JPEG.');
  }
}

/**
 * Attach a receipt to a transaction and read it, then offer to split the transaction by its lines. `owner`
 * is whose money the row is ('' personal, or a business), so lines get categories that fit it.
 */
export function ReceiptSection({ transaction, owner, amountCents, onSplit }: { transaction: Transaction; owner: string; amountCents: number; onSplit: (parts: Split[]) => void }) {
  const { store, categoriesOf, categoriesById, profile, accountsById, businesses, roleOf } = useFinance();
  const rulesOf = useRulesOf();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ReceiptResult | null>(null);
  const [receiptId, setReceiptId] = useState(transaction.receiptId ?? null);
  /** About the receipt saved earlier: still being read, or why it couldn't be. */
  const [note, setNote] = useState<string | null>(null);
  const picked = useRef(false);
  const busy = useRef(false);
  /** Only accounts the owner turned it on for can read (and upload) receipts; others can still view a linked one. */
  const [canRead, setCanRead] = useState(false);
  const shared = useSharedReceipt();

  useEffect(() => {
    let live = true;
    store.canReadReceipts().then(
      (can) => live && setCanRead(can),
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [store]);

  // A receipt read earlier, or one still reading when the app stopped waiting (the function saves its result).
  const savedId = transaction.receiptId;
  useEffect(() => {
    if (!savedId) return;
    let live = true;
    store.getReceipt(savedId).then(
      (saved) => {
        if (!live || picked.current || !saved) return;
        setReceiptId(savedId);
        setResult(saved.result);
        setNote(saved.result ? null : saved.status === 'failed' ? saved.error : STILL_READING);
      },
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [store, savedId]);

  async function pick() {
    setError(null);
    const res = await DocumentPicker.getDocumentAsync({ type: PICK_TYPES, copyToCacheDirectory: true, multiple: false });
    if (res.canceled) return;
    const asset = res.assets[0];
    await read(async () => {
      const blob = asset.file ?? (await (await fetch(asset.uri)).blob());
      return { blob, type: asset.mimeType ?? blob.type };
    });
  }

  // A receipt shared to the app (web, Android's share sheet), kept until it's used here. It's used up
  // once it's sent to be read, so a failed read isn't sent (and paid for) again by tapping twice; it can be
  // shared again. One that can't be opened stays, so the error shows and the user can discard it.
  async function readShared() {
    if (!shared) return;
    await read(
      async () => ({ blob: shared.blob, type: shared.type || shared.blob.type }),
      () => void discardSharedReceipt().catch(() => undefined)
    );
  }

  /** `onSend` runs once the file is ready, just before it's sent to be read. */
  async function read(source: () => Promise<{ blob: Blob; type: string }>, onSend?: () => void) {
    // A ref, not `reading`: two quick taps both run before the re-render that disables the button.
    if (busy.current) return;
    busy.current = true;
    setError(null);
    picked.current = true;
    setNote(null);
    setReading(true);
    try {
      const { blob, type } = await source();
      const file = await prepare(blob, type);
      if (file.blob.size > MAX_BYTES) throw new Error('That file is over 10 MB.');
      onSend?.();
      const done = await store.readReceipt(transaction.id, file);
      setReceiptId(done.receiptId);
      setResult(done.result);
    } catch (e) {
      // The function links a replacement only once it's read, so the earlier receipt (and its result) stays shown.
      const message = e instanceof Error ? e.message : 'The receipt couldn’t be read.';
      setError(receiptId && message === STILL_READING ? STILL_READING_REPLACEMENT : message);
    } finally {
      busy.current = false;
      setReading(false);
    }
  }

  async function view() {
    if (!receiptId) return;
    const url = await store.receiptUrl(receiptId);
    if (url) await Linking.openURL(url);
    else setError('That receipt’s file isn’t available.');
  }

  // Lines are filed with the categories and rules of the person whose money it is (filingBusiness).
  const filing = filingBusiness(owner, accountsById.get(transaction.accountId), roleOf);
  const categories = categoriesOf(filing);
  const validIds = new Set(categories.map((c) => c.id));
  const sideRules = rulesFor(owner ? 'business' : 'personal', rulesOf(filing), categoriesById);
  const categoryFor = (line: { description: string; amountCents: number }) => {
    const id = categorize(line.description, Math.sign(amountCents) * line.amountCents, sideRules, validIds, namesFor(accountsById.get(transaction.accountId), businesses, ownNamesOf(profile))).categoryId;
    return owner ? toBusinessCategories([{ categoryId: id }], categories)[0].categoryId : id;
  };
  const parts = result ? receiptParts(result, amountCents, categoryFor) : null;
  if (!canRead && !receiptId) return null;

  return (
    <View style={{ gap: Spacing.two }}>
      <ThemedText type="smallBold">Receipt</ThemedText>
      <View style={{ flexDirection: 'row', gap: Spacing.two, flexWrap: 'wrap' }}>
        {canRead ? <Button size="sm" icon="import" label={receiptId ? 'Replace receipt' : 'Read a receipt'} onPress={pick} loading={reading} /> : null}
        {receiptId ? <Button size="sm" variant="ghost" label="View receipt" onPress={view} /> : null}
      </View>
      {canRead && shared ? (
        <View style={{ gap: Spacing.one }}>
          <ThemedText type="small" themeColor="textSecondary" numberOfLines={2}>
            Shared receipt ready: {shared.name}
          </ThemedText>
          <View style={{ flexDirection: 'row', gap: Spacing.two, flexWrap: 'wrap' }}>
            <Button size="sm" variant="primary" label={receiptId ? 'Replace with the shared receipt' : 'Read the shared receipt'} onPress={readShared} disabled={reading} />
            <Button size="sm" variant="ghost" label="Discard it" onPress={() => discardSharedReceipt().catch(() => undefined)} disabled={reading} />
          </View>
        </View>
      ) : null}
      {result ? (
        <ThemedText type="small" themeColor="textSecondary">
          {[result.merchant, result.date ? formatDay(result.date) : null, result.totalCents != null ? formatMoney(result.totalCents) : null, `${result.lines.length} line${result.lines.length === 1 ? '' : 's'}`]
            .filter(Boolean)
            .join(' · ')}
          {result.taxCents ? ` · tax ${formatMoney(result.taxCents)}` : ''}
        </ThemedText>
      ) : null}
      {Array.isArray(parts) ? (
        <Button size="sm" variant="primary" label={`Split by the receipt (${parts.length} parts)`} onPress={() => onSplit(parts)} style={{ alignSelf: 'flex-start' }} />
      ) : typeof parts === 'string' ? (
        <ThemedText type="small" themeColor="textSecondary">
          {parts}
        </ThemedText>
      ) : null}
      {note && !reading ? (
        <ThemedText type="small" themeColor="textSecondary">
          {note}
        </ThemedText>
      ) : null}
      <InlineError message={error} />
    </View>
  );
}
