import * as DocumentPicker from 'expo-document-picker';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Image, Linking, Platform, Pressable, StyleSheet, View } from 'react-native';

import { useConfirm } from '@/components/confirm';
import { PICK_TYPES, prepare } from '@/components/receipt';
import { saveCsv } from '@/components/save-csv';
import { ThemedText } from '@/components/themed-text';
import { Badge, Button, Card, ChipGroup, DateField, Divider, EmptyState, InlineError, Sheet, SkeletonRows, TextField } from '@/components/ui';
import { useUndo } from '@/components/undo-toast';
import { Radius, Spacing } from '@/constants/theme';
import { useFinance } from '@/data/finance';
import { useNow } from '@/data/projects';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useTheme } from '@/hooks/use-theme';
import { formatMoney, parseUserMoney } from '@/lib/money';
import { receiptTypeOf } from '@/lib/pwa';
import { businessLabeler, categoryLabeler, type ReceiptLogCategory, type ReceiptLogEntry } from '@/lib/receipt-log';
import {
  ANY,
  fileNamer,
  filterLedger,
  filterTitle,
  ledgerCsv,
  ledgerHtml,
  ledgerRows,
  ledgerTotals,
  periodOf,
  sortLedger,
  saleLabel,
  STATUS_LABELS,
  subtotalOf,
  type LedgerFilter,
  type LedgerStatus,
} from '@/lib/receipt-ledger';
import {
  averageTokens,
  confirmation,
  estimateMicros,
  fieldsOf,
  formatMicros,
  isStuck,
  MODEL_LABELS,
  monthName,
  PAYMENT_LABELS,
  receiptMoney,
  RECEIPT_TEXT_LIMITS as LIMITS,
  refundLink,
  refundOptions,
  reviewOptions,
  salesOf,
  scanCosts,
  scanScale,
  scanStanding,
  SCAN_TYPES,
  sha256Hex,
  signed,
  type Pairing,
  type PaymentMethod,
  type ReceiptKind,
  type ReceiptScan,
  type ScanFlag,
  type ScanHint,
  type ScanMode,
  type ScanModelChoice,
  type ScannedReceipt,
} from '@/lib/receipt-scan';

import { entryPeriod } from './receipt-log';

const isWeb = Platform.OS === 'web';
const receipts = (n: number) => `${n.toLocaleString()} receipt${n === 1 ? '' : 's'}`;
const MAX_BYTES = 10 * 1024 * 1024;
/** Live reads at once: each is one call to the function. */
const LIVE_AT_ONCE = 3;
/** The most scans the function takes in one batch. */
const BATCH_CHUNK = 200;

const MODEL_OPTIONS: { value: ScanModelChoice; label: string }[] = [
  { value: 'auto', label: 'Auto (Haiku, Sonnet if unsure)' },
  { value: 'haiku', label: 'Haiku 5.5' },
  { value: 'sonnet', label: 'Sonnet 5.5' },
];
const MODE_OPTIONS: { value: ScanMode; label: string }[] = [
  { value: 'live', label: 'Now' },
  { value: 'batch', label: 'Batch (half price, within the hour)' },
];

// ——— Upload ———

interface Upload {
  key: string;
  name: string;
  phase: 'preparing' | 'uploading' | 'uploaded' | 'duplicate' | 'failed';
  progress: number;
  scanId?: string;
  error?: string;
}

/** A file picked or dropped: the browser's File on the web, or a picked document's URI elsewhere. */
type Picked = { name: string; type: string; blob: () => Promise<Blob> };

/**
 * Upload scans: drop files (on the web) or pick them, file them under a month and category (or leave either for the
 * reading and pairing to settle), pick the model and whether to read now or in a batch at half price, and see each
 * file's progress, the estimate before and the cost after.
 */
export function UploadSheet({
  visible,
  onClose,
  categories,
  year,
  month,
  scans,
}: {
  visible: boolean;
  onClose: () => void;
  categories: ReceiptLogCategory[];
  year: number;
  month: number;
  scans: ReceiptScan[];
}) {
  const { store } = useFinance();
  const theme = useTheme();
  const [fileMonth, setFileMonth] = useState<'shown' | 'any'>('shown');
  const [categoryId, setCategoryId] = useState<string>('');
  const [model, setModel] = useState<ScanModelChoice>('auto');
  const [mode, setMode] = useState<ScanMode>('live');
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  const scansById = useMemo(() => new Map(scans.map((s) => [s.id, s])), [scans]);
  const hint: ScanHint | null = fileMonth === 'shown' || categoryId ? { year, month: fileMonth === 'shown' ? month : null, categoryId: categoryId || null } : null;
  const history = averageTokens(scans, 'claude-haiku-5-5');

  const patch = (key: string, change: Partial<Upload>) => setUploads((list) => list.map((u) => (u.key === key ? { ...u, ...change } : u)));

  async function uploadOne(file: Picked, key: string): Promise<string | null> {
    try {
      const original = await file.blob();
      const sha256 = await sha256Hex(await original.arrayBuffer());
      // By the name when the browser gives no type (Chrome on Windows, for a .heic photo).
      const type = receiptTypeOf({ name: file.name, type: file.type || original.type });
      if (!type) throw new Error('Scans can be photos or PDFs.');
      // Sized as the server sends it to the model (scanScale): a long strip keeps its width, to be read in parts.
      const ready = await prepare(original, type, scanScale);
      if (!(SCAN_TYPES as readonly string[]).includes(ready.contentType)) throw new Error('That image couldn’t be converted. Try a JPEG or PNG.');
      if (ready.blob.size > MAX_BYTES) throw new Error('That file is over 10 MB.');
      patch(key, { phase: 'uploading' });
      const result = await store.uploadScan({ blob: ready.blob, contentType: ready.contentType, name: file.name, sha256 }, hint, (progress) => patch(key, { progress }));
      patch(key, { phase: result === 'duplicate' ? 'duplicate' : 'uploaded', scanId: sha256, progress: 1 });
      return result === 'duplicate' ? null : sha256;
    } catch (e) {
      patch(key, { phase: 'failed', error: e instanceof Error ? e.message : 'That file couldn’t be uploaded.' });
      return null;
    }
  }

  async function addFiles(files: Picked[]) {
    if (!files.length) return;
    setError(null);
    setBusy(true);
    const added = files.map((f) => ({ file: f, key: `u${++seq.current}` }));
    setUploads((list) => [...added.map(({ file, key }) => ({ key, name: file.name, phase: 'preparing' as const, progress: 0 })), ...list]);
    try {
      if (mode === 'batch') {
        const ids: string[] = [];
        for (const { file, key } of added) {
          const id = await uploadOne(file, key);
          if (id) ids.push(id);
        }
        for (let i = 0; i < ids.length; i += BATCH_CHUNK) await store.scanReceipts(ids.slice(i, i + BATCH_CHUNK), model, 'batch');
      } else {
        // Upload one at a time, and read each as soon as it's up, a few at once.
        const reads: Promise<unknown>[] = [];
        let running = 0;
        const waiters: (() => void)[] = [];
        const slot = async () => {
          while (running >= LIVE_AT_ONCE) await new Promise<void>((r) => waiters.push(r));
          running++;
        };
        for (const { file, key } of added) {
          const id = await uploadOne(file, key);
          if (!id) continue;
          await slot();
          reads.push(
            store
              .scanReceipts([id], model, 'live')
              .catch((e: unknown) => patch(key, { error: e instanceof Error ? e.message : 'The receipt couldn’t be read.' }))
              .finally(() => {
                running--;
                waiters.shift()?.();
              })
          );
        }
        await Promise.all(reads);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The receipts couldn’t be sent.');
    } finally {
      setBusy(false);
    }
  }

  async function pick() {
    const result = await DocumentPicker.getDocumentAsync({ multiple: true, type: PICK_TYPES, copyToCacheDirectory: false });
    if (result.canceled) return;
    await addFiles(
      result.assets.map((a) => ({
        name: a.name,
        type: a.mimeType ?? '',
        blob: async () => (a.file ? a.file : await (await fetch(a.uri)).blob()),
      }))
    );
  }

  // Dropping files anywhere while the sheet is open, on the web: the drop zone shows where, but a near miss onto the
  // page behind would otherwise open the file in the tab.
  const addRef = useRef(addFiles);
  useEffect(() => {
    addRef.current = addFiles;
  });
  useEffect(() => {
    if (!isWeb || !visible || typeof window === 'undefined') return;
    const over = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      setDragging(true);
    };
    const leave = (e: DragEvent) => {
      if (!e.relatedTarget) setDragging(false);
    };
    const drop = (e: DragEvent) => {
      if (!e.dataTransfer?.files.length) return;
      e.preventDefault();
      setDragging(false);
      const files = [...e.dataTransfer.files];
      void addRef.current(files.map((f) => ({ name: f.name, type: f.type, blob: async () => f })));
    };
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, [visible]);

  const done = uploads.filter((u) => u.scanId && u.phase === 'uploaded').map((u) => scansById.get(u.scanId!));
  const spent = done.reduce((s, x) => s + (x?.costMicros ?? 0), 0);
  const perFile = estimateMicros(1, model, mode, scans);

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      title="Scan receipts"
      footer={
        <View style={styles.footer}>
          <Button label={busy ? 'Working…' : 'Done'} variant="primary" onPress={onClose} disabled={busy} />
        </View>
      }>
      <View style={{ gap: Spacing.three }}>
        <ChipGroup<'shown' | 'any'>
          label="File under"
          options={[
            { value: 'shown', label: `${monthName(month)} ${year}` },
            { value: 'any', label: 'The receipt’s own date' },
          ]}
          value={fileMonth}
          onChange={setFileMonth}
        />
        <ChipGroup<string> label="Category" scroll options={[{ value: '', label: 'Any (pair by total)' }, ...categories.map((c) => ({ value: c.id, label: c.label }))]} value={categoryId} onChange={setCategoryId} />
        <ChipGroup<ScanModelChoice> label="Model" options={MODEL_OPTIONS} value={model} onChange={setModel} />
        <ChipGroup<ScanMode> label="Read" options={MODE_OPTIONS} value={mode} onChange={setMode} />
        <ThemedText type="small" themeColor="textSecondary">
          About {formatMicros(perFile)} a receipt{history.calls >= 3 ? `, from your last ${history.calls} readings` : ', until there are readings to go by'}.
          {mode === 'batch' ? ' Batch readings land in Review within the hour, usually minutes.' : ''}
        </ThemedText>

        <View
          style={[styles.drop, { borderColor: dragging ? theme.text : theme.borderStrong, backgroundColor: dragging ? theme.backgroundSelected : theme.backgroundElement }]}>
          <ThemedText type="smallBold">{isWeb ? 'Drop receipts here' : 'Add receipts'}</ThemedText>
          <ThemedText type="caption" themeColor="textMuted">
            One receipt per file: photos (JPEG, PNG, WebP or iPhone HEIC) or PDFs. The same file twice is skipped.
          </ThemedText>
          <Button icon="add" label="Choose files" onPress={() => void pick()} disabled={busy && mode === 'batch'} />
        </View>
        <InlineError message={error} />

        {uploads.length ? (
          <View style={{ gap: Spacing.one }}>
            {uploads.map((u) => {
              const scan = u.scanId ? scansById.get(u.scanId) : undefined;
              const status =
                u.phase === 'failed'
                  ? u.error
                  : u.phase === 'duplicate'
                    ? 'Already scanned: skipped'
                    : u.phase === 'preparing'
                      ? 'Preparing…'
                      : u.phase === 'uploading'
                        ? `Uploading ${Math.round(u.progress * 100)}%`
                        : u.error
                          ? u.error
                          : scan?.status === 'read'
                            ? `Read · ${scan.flags.length ? `${scan.flags.length} to check` : 'nothing to check'} · ${formatMicros(scan.costMicros)}`
                            : scan?.status === 'failed'
                              ? (scan.error ?? 'Couldn’t be read')
                              : scan?.status === 'queued'
                                ? 'In the batch'
                                : scan?.status === 'uploaded' && !busy
                                  ? 'Not read: read it from Review'
                                  : 'Reading…';
              const bad = u.phase === 'failed' || scan?.status === 'failed' || !!u.error;
              return (
                <View key={u.key} style={styles.uploadRow}>
                  <ThemedText type="small" numberOfLines={1} style={{ flex: 1, minWidth: 0 }}>
                    {u.name}
                  </ThemedText>
                  <ThemedText type="caption" tabular numberOfLines={2} style={{ maxWidth: '60%', textAlign: 'right', color: bad ? theme.criticalText : theme.textSecondary }}>
                    {status}
                  </ThemedText>
                </View>
              );
            })}
            {spent > 0 ? (
              <ThemedText type="small" tabular>
                Cost of these readings: {formatMicros(spent)} (estimated {formatMicros(perFile * done.length)})
              </ThemedText>
            ) : null}
          </View>
        ) : null}
      </View>
    </Sheet>
  );
}

// ——— Review ———

interface Form {
  kind: ReceiptKind;
  date: string;
  vendorName: string;
  vendorAddress: string;
  description: string;
  subtotal: string;
  tax: string;
  otherTax: string;
  tip: string;
  total: string;
  gstNumber: string;
  recipientName: string;
  paymentMethod: PaymentMethod | '';
  cardType: string;
  cardLast4: string;
  currency: string;
  documentNumber: string;
  originalReference: string;
  originalDate: string;
}

/** Amounts are typed without a sign: a refund's are made negative on confirming (signed). */
const centsText = (c: number | null) => (c == null ? '' : (Math.abs(c) / 100).toFixed(2));
const orNull = (s: string) => (s.trim() ? s.trim() : null);
const moneyOrNull = (s: string) => (s.trim() ? parseUserMoney(s) : null);

function formOf(r: ScannedReceipt): Form {
  return {
    kind: r.kind ?? 'purchase',
    date: r.date ?? '',
    vendorName: r.vendorName ?? '',
    vendorAddress: r.vendorAddress ?? '',
    description: r.description ?? '',
    subtotal: centsText(r.subtotalCents),
    tax: centsText(r.taxCents),
    otherTax: centsText(r.otherTaxCents),
    tip: centsText(r.tipCents),
    total: centsText(r.totalCents),
    gstNumber: r.gstNumber ?? '',
    recipientName: r.recipientName ?? '',
    paymentMethod: r.paymentMethod ?? '',
    cardType: r.cardType ?? '',
    cardLast4: r.cardLast4 ?? '',
    currency: r.currency ?? 'CAD',
    documentNumber: r.documentNumber ?? '',
    originalReference: r.originalReference ?? '',
    originalDate: r.originalDate ?? '',
  };
}

function receiptOf(f: Form): ScannedReceipt {
  return {
    kind: f.kind,
    date: orNull(f.date),
    vendorName: orNull(f.vendorName),
    vendorAddress: orNull(f.vendorAddress),
    description: orNull(f.description),
    subtotalCents: moneyOrNull(f.subtotal),
    taxCents: moneyOrNull(f.tax),
    otherTaxCents: moneyOrNull(f.otherTax),
    tipCents: moneyOrNull(f.tip),
    totalCents: moneyOrNull(f.total),
    gstNumber: orNull(f.gstNumber),
    recipientName: orNull(f.recipientName),
    paymentMethod: f.paymentMethod || null,
    cardType: orNull(f.cardType),
    cardLast4: orNull(f.cardLast4),
    currency: orNull(f.currency)?.toUpperCase().slice(0, 3) ?? 'CAD',
    documentNumber: orNull(f.documentNumber),
    originalReference: f.kind === 'refund' ? orNull(f.originalReference) : null,
    originalDate: f.kind === 'refund' ? orNull(f.originalDate) : null,
  };
}

/** The fields each flag is about, so the form marks them. */
const FLAG_FIELDS: Record<string, (keyof Form)[]> = {
  math: ['subtotal', 'tax', 'otherTax', 'tip', 'total'],
  live_math: ['subtotal', 'tax', 'otherTax', 'tip', 'total'],
  missing_total: ['total'],
  logged_subtotal: ['total'],
  logged_amount: ['total'],
  tax_rate: ['tax'],
  missing_date: ['date'],
  date_outside_month: ['date'],
  date_ambiguous: ['date'],
  refund_dates: ['date', 'originalDate'],
  logged_month: ['date'],
  no_gst_number: ['gstNumber'],
  gst_number_format: ['gstNumber'],
  gst_number_check: ['gstNumber'],
  refund_unlinked: ['originalReference', 'originalDate'],
  large_purchase_details: ['recipientName', 'description'],
  foreign_currency: ['currency'],
};

/** The checks that can change as the person types: the sum, and CRA's paperwork. */
function liveFlags(r: ScannedReceipt): ScanFlag[] {
  const flags: ScanFlag[] = [];
  if (r.subtotalCents != null && r.totalCents != null) {
    const parts = r.subtotalCents + (r.taxCents ?? 0) + (r.otherTaxCents ?? 0) + (r.tipCents ?? 0);
    if (Math.abs(parts - r.totalCents) > 2) flags.push({ code: 'live_math', message: `The parts add up to ${receiptMoney(parts, r.currency)}, not the total of ${receiptMoney(r.totalCents, r.currency)}.` });
  }
  if (r.kind !== 'refund' && (r.currency ?? 'CAD') === 'CAD' && (r.taxCents ?? 0) > 0 && (r.totalCents ?? 0) >= 10000 && !r.gstNumber) {
    flags.push({ code: 'no_gst_number', message: 'CRA needs the vendor’s GST/HST number to allow the HST on $100 or more.' });
  }
  return flags;
}

/** The receipt as typed, with its amounts signed by its kind (a refund's negative), for matching. */
const signedReceipt = (r: ScannedReceipt): ScannedReceipt => ({ ...r, totalCents: r.totalCents == null ? null : r.kind === 'refund' ? -Math.abs(r.totalCents) : Math.abs(r.totalCents) });

/**
 * A receipt's image, turned `rotation`° clockwise (the reading found the photo sideways, or the person turned it),
 * fitted into the frame. The file itself is never changed.
 */
function TurnedImage({ uri, rotation, label }: { uri: string; rotation: 0 | 90 | 180 | 270; label: string }) {
  const [frame, setFrame] = useState<{ width: number; height: number } | null>(null);
  const [size, setSize] = useState<{ uri: string; width: number; height: number } | null>(null);
  useEffect(() => {
    let live = true;
    Image.getSize(
      uri,
      (width, height) => live && setSize({ uri, width, height }),
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [uri]);
  const sideways = rotation === 90 || rotation === 270;
  const known = size?.uri === uri ? size : null;
  let box: { width: number; height: number } | null = null;
  if (frame && known) {
    const scale = sideways ? Math.min(frame.width / known.height, frame.height / known.width) : Math.min(frame.width / known.width, frame.height / known.height);
    box = { width: known.width * scale, height: known.height * scale };
  }
  return (
    <View style={[styles.image, styles.turnedFrame]} onLayout={(e) => setFrame({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}>
      {rotation === 0 ? (
        <Image source={{ uri }} style={StyleSheet.absoluteFill} resizeMode="contain" accessibilityLabel={label} />
      ) : box ? (
        <Image source={{ uri }} style={{ width: box.width, height: box.height, transform: [{ rotate: `${rotation}deg` }] }} resizeMode="contain" accessibilityLabel={label} />
      ) : null}
    </View>
  );
}

type QueueKind = 'paired' | 'unsure' | 'unmatched' | 'confirmed' | 'failed' | 'unread';
interface QueueItem {
  scan: ReceiptScan;
  kind: QueueKind;
}

/**
 * The queue in the order to work through it: paired first (quickest), then those to pick, then those not logged, then
 * failures, then those nothing is reading (isStuck), so each can be read now or deleted. Each as scanStanding says:
 * one no logged receipt names is here, whatever its `review`.
 */
export function reviewQueue(scans: ReceiptScan[], pairing: Pairing, now = Date.now()): QueueItem[] {
  const byId = new Map(scans.map((s) => [s.id, s]));
  const items: QueueItem[] = [];
  for (const id of pairing.pairs.keys()) items.push({ scan: byId.get(id)!, kind: 'paired' });
  for (const id of pairing.unsure.keys()) items.push({ scan: byId.get(id)!, kind: 'unsure' });
  for (const id of pairing.unmatched) items.push({ scan: byId.get(id)!, kind: 'unmatched' });
  for (const s of scans) if (scanStanding(s, pairing.confirmed, now) === 'failed') items.push({ scan: s, kind: 'failed' });
  for (const s of scans) if (scanStanding(s, pairing.confirmed, now) === 'unread') items.push({ scan: s, kind: 'unread' });
  return items.filter((i) => i.scan);
}

const NEW_ENTRY = '__new__';

/**
 * The review queue: each scan waiting with its receipt beside its fields (stacked on a phone), its flags shown and
 * the fields they're about marked. Confirm copies the fields onto the logged receipt it's paired with (or the one
 * picked, or a new one); reading it again later never changes them. `focus`: a scan to open first (from the ledger).
 */
export function ReviewPanel({
  entries,
  categories,
  scans,
  pairing,
  focus,
  canScan,
}: {
  entries: ReceiptLogEntry[];
  categories: ReceiptLogCategory[];
  scans: ReceiptScan[];
  pairing: Pairing;
  focus: string | null;
  canScan: boolean;
}) {
  const { store, businesses } = useFinance();
  // Ticks while a read is under way, so one cut off moves from "being read" into the queue without a reload.
  const now = useNow(scans.some((s) => s.status === 'reading' || s.status === 'queued'), 60_000);
  const queue = useMemo(() => reviewQueue(scans, pairing, now), [scans, pairing, now]);
  const [selected, setSelected] = useState<string | null>(focus);
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const showUndo = useUndo();
  const refocus = !!focus && focus !== selected && scans.some((s) => s.id === focus) && !queue.some((q) => q.scan.id === selected);
  if (refocus) setSelected(focus);

  const waiting = scans.filter((s) => (s.status === 'queued' || s.status === 'reading') && !isStuck(s, now));
  const current = scans.find((s) => s.id === selected) ?? queue[0]?.scan ?? null;
  // The one shown stays until the person moves on: a reading landing first in the queue mustn't swap the form, and
  // what's typed in it, for another receipt.
  if (!refocus && current && current.id !== selected) setSelected(current.id);
  const index = current ? queue.findIndex((q) => q.scan.id === current.id) : -1;
  const kind: QueueKind = index >= 0 ? queue[index].kind : current && pairing.confirmed.has(current.id) ? 'confirmed' : 'unmatched';
  const sales = useMemo(() => salesOf(entries, scans, pairing), [entries, scans, pairing]);
  // A refund's sale, when one fits clearly.
  const saleOf = (scan: ReceiptScan) => {
    const link = scan.extracted?.kind === 'refund' ? refundLink(refundOptions(scan.extracted, sales)) : null;
    return link ? (entries.find((e) => e.id === link.entryId) ?? null) : null;
  };
  // Nothing to check: no flags, and a refund linked to its sale.
  const clean = queue.filter((q) => q.kind === 'paired' && !q.scan.flags.length && !pairing.pairs.get(q.scan.id)!.flags.length && (q.scan.extracted?.kind !== 'refund' || saleOf(q.scan)));
  const ownBusinesses = businesses.filter((b) => b.role === 'owner');

  async function checkBatches() {
    setChecking(true);
    setNotice(null);
    try {
      await store.checkScanBatches();
      setNotice('Batches checked: any that ended are in the queue now.');
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Couldn’t check the batches.');
    } finally {
      setChecking(false);
    }
  }

  async function confirmClean() {
    const done: string[] = [];
    for (const { scan } of clean) {
      const entry = entries.find((e) => e.id === pairing.pairs.get(scan.id)!.entryId);
      const result = confirmation(scan, fieldsOf(scan.extracted), entry ?? null, { categoryId: scan.hint?.categoryId ?? categories[0]?.id ?? 'personal' }, saleOf(scan));
      if (typeof result === 'string' || !entry) continue;
      await store.confirmScan(scan.id, entry.id, result.entry);
      done.push(scan.id);
    }
    // The one shown, confirmed so, makes way for the next.
    setSelected((s) => (s && done.includes(s) ? null : s));
    showUndo({ message: `${done.length} receipts confirmed`, undo: async () => void (await Promise.all(done.map((id) => store.unconfirmScan(id)))) });
  }

  return (
    <View style={{ gap: Spacing.three }}>
      {waiting.length || clean.length ? (
        <View style={styles.toolbar}>
          {waiting.length ? (
            <ThemedText type="small" themeColor="textSecondary">
              {waiting.length} being read{waiting.some((s) => s.status === 'queued') ? ' (batch)' : ''}…
            </ThemedText>
          ) : null}
          {waiting.some((s) => s.status === 'queued') && canScan ? <Button size="sm" label="Check batches now" loading={checking} onPress={() => void checkBatches()} /> : null}
          {clean.length > 1 ? <Button size="sm" icon="check" label={`Confirm ${clean.length} with nothing to check`} onPress={() => void confirmClean()} /> : null}
        </View>
      ) : null}
      {notice ? (
        <ThemedText type="small" themeColor="textSecondary" accessibilityLiveRegion="polite">
          {notice}
        </ThemedText>
      ) : null}

      {queue.length ? (
        <View style={styles.queue} accessibilityRole="tablist" accessibilityLabel="Receipts to review">
          {queue.map((q, i) => (
            <QueueChip key={q.scan.id} item={q} n={i + 1} on={q.scan.id === current?.id} onPress={() => setSelected(q.scan.id)} />
          ))}
        </View>
      ) : null}

      {current ? (
        <ScanReview
          // The form starts from the reading: a new one (Read it now, Read again) starts it over, paired afresh, while
          // the same reading arriving again (the scan turned, say) keeps what's typed. A confirmed scan's form shows
          // what was confirmed, which reading it again never changes.
          key={current.id + (kind === 'confirmed' ? ':c' : `:${JSON.stringify(current.extracted)}`)}
          scan={current}
          kind={kind}
          entries={entries}
          categories={categories}
          pairing={pairing}
          sales={sales}
          ownBusinesses={ownBusinesses}
          canScan={canScan}
          stuck={isStuck(current, now)}
          onDone={() => setSelected(queue[index + 1]?.scan.id ?? queue[index - 1]?.scan.id ?? null)}
        />
      ) : waiting.length ? null : (
        <EmptyState icon="receipt" title="Nothing to review" body="Scan receipts and they’ll be paired with what you’ve logged. Each waits here until you confirm it." />
      )}
    </View>
  );
}

function QueueChip({ item, n, on, onPress }: { item: QueueItem; n: number; on: boolean; onPress: () => void }) {
  const theme = useTheme();
  const e = item.scan.extracted;
  const color = item.kind === 'failed' ? theme.critical : item.kind === 'paired' && !item.scan.flags.length ? theme.good : theme.warning;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="tab"
      accessibilityState={{ selected: on }}
      accessibilityLabel={`Receipt ${n}: ${e?.vendorName ?? item.scan.fileName}, ${e?.totalCents != null ? receiptMoney(e.totalCents, e.currency) : 'no total'}, ${KIND_LABELS[item.kind]}`}
      style={({ hovered }: { hovered?: boolean }) => [
        styles.queueChip,
        { borderColor: on ? theme.text : theme.border, backgroundColor: on ? theme.backgroundSelected : hovered ? theme.backgroundElement : theme.surfaceRaised },
      ]}>
      <View style={[styles.dot, { backgroundColor: color }]} />
      <ThemedText type="small" numberOfLines={1} style={{ maxWidth: 140 }}>
        {e?.vendorName ?? item.scan.fileName}
      </ThemedText>
      <ThemedText type="small" tabular themeColor="textSecondary">
        {e?.totalCents != null ? receiptMoney(e.totalCents, e.currency) : '—'}
      </ThemedText>
    </Pressable>
  );
}

const KIND_LABELS: Record<QueueKind, string> = {
  paired: 'paired with a logged receipt',
  unsure: 'fits more than one logged receipt',
  unmatched: 'not in the log',
  confirmed: 'confirmed',
  failed: 'couldn’t be read',
  unread: 'not read yet',
};

function ScanReview({
  scan,
  kind,
  entries,
  categories,
  pairing,
  sales,
  ownBusinesses,
  canScan,
  stuck,
  onDone,
}: {
  scan: ReceiptScan;
  kind: QueueKind;
  entries: ReceiptLogEntry[];
  categories: ReceiptLogCategory[];
  pairing: Pairing;
  /** Every logged sale with what its receipt says, for a refund to name its own. */
  sales: { entry: ReceiptLogEntry; receipt: ScannedReceipt }[];
  ownBusinesses: { id: string; name: string }[];
  canScan: boolean;
  /** Nothing is reading it (isStuck): uploaded and never claimed, or its read was cut off. */
  stuck: boolean;
  onDone: () => void;
}) {
  const { store } = useFinance();
  const theme = useTheme();
  const { isWide } = useBreakpoint();
  const [confirmDialog, ask] = useConfirm();
  const confirmedOn = kind === 'confirmed' ? entries.find((e) => e.scanId === scan.id) : undefined;
  const [form, setForm] = useState<Form>(() => formOf(confirmedOn?.receipt ?? fieldsOf(scan.extracted)));
  // undefined while the link is fetched; null when there is no file to show (the demo has none).
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [rereading, setRereading] = useState(false);
  const labelOf = useMemo(() => categoryLabeler(categories), [categories]);

  // Every logged receipt this scan could be, best first: the pairing's own choice leads, then others near its date.
  // With no reading, those near what's typed and the month it was filed under.
  const typed = useMemo(() => (scan.extracted ? undefined : signedReceipt(receiptOf(form))), [scan.extracted, form]);
  // A reading the person says is the other kind (a purchase read off a return slip) is offered that kind's logged
  // receipts, not the pairing's: a refund never goes onto the sale it refunds, nor a purchase onto a refund.
  const turned = !!scan.extracted && form.kind !== scan.extracted.kind;
  const options = useMemo(
    () => reviewOptions(entries, turned && scan.extracted ? { ...scan, extracted: { ...scan.extracted, ...signed({ ...scan.extracted, kind: form.kind }) } } : scan, turned ? undefined : pairing.pairs.get(scan.id), typed),
    [entries, scan, pairing, typed, turned, form.kind]
  );
  // What the person picked; until they pick, what the pairing says now, which can change with the form open. One with
  // no reading, or turned to the other kind, is picked by the person when anything logged could be it: it's most
  // likely logged already. So is one not paired when something is logged at its total (under another month or
  // category, say).
  const [picked, setTarget] = useState<string | null>(null);
  const unread = (kind === 'failed' || kind === 'unread') && !scan.extracted;
  const atTotal = kind === 'unmatched' && options.some((o) => !o.flags.some((f) => f.code === 'logged_amount' || f.code === 'logged_cad'));
  const target = picked ?? confirmedOn?.id ?? (kind === 'paired' && !turned ? (options[0]?.entryId ?? NEW_ENTRY) : kind === 'unsure' || atTotal || ((unread || turned) && options.length) ? '' : NEW_ENTRY);
  const [newCategory, setNewCategory] = useState(scan.hint?.categoryId ?? categories[0]?.id ?? '');
  const [newBusiness, setNewBusiness] = useState('');
  // A refund's sale: the one the person picked, else the one that fits clearly ('' for none).
  const [pickedSale, setPickedSale] = useState<string | null>(confirmedOn ? (confirmedOn.refundOf ?? '') : null);
  // A receipt in another currency: what it cost in CAD, as typed (null: what's logged for the chosen receipt).
  const [cadText, setCadText] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    store.scanUrl(scan.id).then((u) => live && setUrl(u));
    return () => {
      live = false;
    };
  }, [store, scan.id]);

  const receipt = receiptOf(form);
  const chosen = target && target !== NEW_ENTRY ? entries.find((e) => e.id === target) : undefined;
  const pairFlags = chosen ? (options.find((o) => o.entryId === chosen.id)?.flags ?? []) : [];
  const refund = form.kind === 'refund';
  const foreign = receipt.currency !== 'CAD';
  const cad = cadText ?? (chosen ? centsText(chosen.cents) : '');
  // A sale named by its receipt: confirmed, or read from its paired scan.
  const saleText = (id: string) => {
    const known = sales.find((x) => x.entry.id === id);
    const e = known?.entry ?? entries.find((x) => x.id === id);
    if (!e) return 'A sale no longer in the log';
    const { vendorName, date, totalCents, currency, documentNumber } = known?.receipt ?? e.receipt ?? ({} as Partial<ScannedReceipt>);
    return [date ?? entryPeriod(e), vendorName ?? labelOf(e.categoryId), totalCents != null ? receiptMoney(totalCents, currency) : formatMoney(e.cents), documentNumber ? `no. ${documentNumber}` : null].filter(Boolean).join(' · ');
  };
  const saleOptions = refund ? refundOptions(signedReceipt(receipt), sales).filter((o) => o.entryId !== chosen?.id) : [];
  const saleId = pickedSale ?? refundLink(saleOptions)?.entryId ?? '';
  const sale = saleId ? (entries.find((e) => e.id === saleId) ?? null) : null;
  const refundFlags: ScanFlag[] =
    refund && !sale
      ? [{ code: 'refund_unlinked', message: saleOptions.length ? 'Pick the sale this refunds, or confirm it without one.' : `The sale this refunds${receipt.originalReference ? ` (${receipt.originalReference})` : ''} isn’t in the log. Log or scan it to link them, or confirm the refund on its own.` }]
      : [];
  const flags = [...scan.flags, ...pairFlags, ...refundFlags, ...liveFlags(receipt).filter((f) => !scan.flags.some((g) => g.code === f.code))];
  const marked = new Set(flags.flatMap((f) => FLAG_FIELDS[f.code] ?? []));
  const set = (k: keyof Form) => (v: string) => setForm((f) => ({ ...f, [k]: v }));
  const mark = (k: keyof Form) => (marked.has(k) ? 'Check this' : undefined);
  const pdf = scan.contentType === 'application/pdf';

  // Being read again: its place in the queue (and so what it's paired with) is known once the reading lands, and the
  // form starts over from it then.
  const midRead = kind !== 'confirmed' && (rereading || ((scan.status === 'reading' || scan.status === 'queued') && !stuck));

  function confirm() {
    setError(null);
    if (midRead) return;
    if (!target) return setError('Pick which logged receipt this is, or add it as a new one.');
    const result = confirmation(scan, receipt, chosen ?? null, { categoryId: newCategory, businessId: newBusiness || null }, refund ? sale : null, foreign ? moneyOrNull(cad) : null);
    if (typeof result === 'string') return setError(result);
    store.confirmScan(scan.id, chosen?.id ?? null, result.entry).catch((e: unknown) => setError(e instanceof Error ? e.message : 'That didn’t save.'));
    onDone();
  }

  async function reread() {
    setRereading(true);
    setError(null);
    try {
      // One nothing ever read gets the usual first reading; one read already, a second look from Sonnet.
      await store.scanReceipts([scan.id], stuck && !scan.extracted ? 'auto' : 'sonnet', 'live');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'It couldn’t be read again.');
    } finally {
      setRereading(false);
    }
  }

  async function remove() {
    const ok = await ask({
      title: 'Delete this scan?',
      message: confirmedOn ? 'The receipt’s file is deleted. The logged receipt keeps what you confirmed, but CRA may ask to see the receipt itself.' : 'The receipt’s file and its reading are deleted.',
      confirmLabel: 'Delete',
      destructive: true,
    });
    if (!ok) return;
    await store.deleteScan(scan.id);
    onDone();
  }

  const image = (
    <View style={[styles.imageBox, { borderColor: theme.border, backgroundColor: theme.backgroundElement }, isWide && { flexBasis: 0, flexGrow: 1 }]}>
      {url && !pdf ? (
        <TurnedImage uri={url} rotation={scan.rotation} label={`Receipt: ${scan.fileName}`} />
      ) : (
        <View style={styles.imagePlaceholder}>
          <ThemedText type="small" themeColor="textSecondary">
            {pdf ? 'A PDF receipt.' : url === undefined ? 'Loading the receipt…' : 'The receipt’s image isn’t available.'}
          </ThemedText>
        </View>
      )}
      <View style={styles.imageBar}>
        <ThemedText type="caption" themeColor="textMuted" numberOfLines={1} style={{ flex: 1 }}>
          {scan.fileName}
        </ThemedText>
        {url && !pdf ? (
          <Button size="sm" variant="ghost" icon="rotate" label="Turn" accessibilityLabel="Turn the receipt a quarter turn" onPress={() => void store.turnScan(scan.id, (((scan.rotation + 90) % 360) as 0 | 90 | 180 | 270))} />
        ) : null}
        {url ? <Button size="sm" variant="ghost" label={pdf ? 'Open PDF' : 'Full size'} onPress={() => void Linking.openURL(url)} /> : null}
      </View>
    </View>
  );

  const moneyField = (label: string, k: keyof Form) => <TextField label={label} value={form[k]} onChangeText={set(k)} prefix="$" inputMode="decimal" error={mark(k)} style={styles.half} />;

  return (
    <Card>
      <View style={[styles.reviewColumns, isWide && { flexDirection: 'row' }]}>
        {image}
        <View style={[{ gap: Spacing.three }, isWide && { flexBasis: 0, flexGrow: 1 }]}>
          <View style={styles.toolbar}>
            <Badge label={KIND_LABELS[kind]} status={kind === 'failed' ? 'critical' : kind === 'paired' && !flags.length ? 'good' : kind === 'confirmed' ? 'good' : 'warning'} />
            {scan.extracted ? (
              <ThemedText type="caption" themeColor="textMuted" tabular>
                {MODEL_LABELS[scan.model ?? ''] ?? scan.model} · {scan.extracted.confidence} confidence · {formatMicros(scan.costMicros)}
              </ThemedText>
            ) : null}
          </View>
          {scan.error ? <InlineError message={scan.error} /> : null}
          {flags.length ? (
            <View style={[styles.flags, { borderColor: theme.warning }]} accessibilityLiveRegion="polite">
              {flags.map((f, i) => (
                <View key={`${f.code}-${i}`} style={styles.flagLine}>
                  <ThemedText type="small" style={{ flexShrink: 1 }}>
                    • {f.message}
                  </ThemedText>
                  {f.code === 'date_ambiguous' && f.date && form.date !== f.date ? <Button size="sm" label={`Use ${f.date}`} onPress={() => set('date')(f.date!)} /> : null}
                </View>
              ))}
            </View>
          ) : null}
          {scan.extracted?.handwriting ? (
            <ThemedText type="small" themeColor="textSecondary">
              Written on it by hand: “{scan.extracted.handwriting}” (not read as an amount)
            </ThemedText>
          ) : null}
          <ChipGroup<ReceiptKind>
            label="It’s a"
            options={[
              { value: 'purchase', label: 'Purchase' },
              { value: 'refund', label: 'Refund or return' },
            ]}
            value={form.kind}
            onChange={(v) => setForm((f) => ({ ...f, kind: v }))}
          />

          {kind !== 'confirmed' ? (
            <ChipGroup<string>
              label="This is"
              options={[
                // The one picked stays listed when what's typed since moves it out of the options.
                ...[...options.map((o) => o.entryId), ...(chosen && !options.some((o) => o.entryId === chosen.id) ? [chosen.id] : [])].map((id) => {
                  const e = entries.find((x) => x.id === id)!;
                  return { value: id, label: `${labelOf(e.categoryId)} · ${entryPeriod(e)} · ${formatMoney(e.cents)}${e.note ? ` · ${e.note}` : ''}` };
                }),
                { value: NEW_ENTRY, label: 'A receipt not in the log' },
              ]}
              value={target}
              onChange={setTarget}
            />
          ) : (
            <ThemedText type="small" themeColor="textSecondary">
              Confirmed onto {confirmedOn ? `${labelOf(confirmedOn.categoryId)} · ${entryPeriod(confirmedOn)}` : 'a receipt no longer in the log'}.
            </ThemedText>
          )}
          {refund ? (
            <>
              <ChipGroup<string>
                label="Refund of"
                options={[
                  ...saleOptions.map((o) => ({ value: o.entryId, label: saleText(o.entryId) })),
                  ...(sale && !saleOptions.some((o) => o.entryId === sale.id) ? [{ value: sale.id, label: saleText(sale.id) }] : []),
                  { value: '', label: 'A sale not in the log' },
                ]}
                value={saleId}
                onChange={setPickedSale}
              />
              {sale && saleOptions.find((o) => o.entryId === sale.id) ? (
                <ThemedText type="caption" themeColor="textMuted">
                  Matched by {saleOptions.find((o) => o.entryId === sale.id)!.why.join(', ')}.
                </ThemedText>
              ) : null}
              <View style={styles.fieldGrid}>
                <TextField label="Original receipt or invoice no." value={form.originalReference} onChangeText={set('originalReference')} maxLength={LIMITS.originalReference} error={mark('originalReference')} style={styles.half} />
                <DateField label="Original sale’s date" value={form.originalDate} onChange={set('originalDate')} style={styles.half} />
              </View>
            </>
          ) : null}
          {target === NEW_ENTRY && refund && sale ? (
            <ThemedText type="small" themeColor="textSecondary">
              Logged as a refund under the sale’s category, {labelOf(sale.categoryId)}.
            </ThemedText>
          ) : target === NEW_ENTRY ? (
            <>
              <ChipGroup<string> label="Category" scroll options={categories.map((c) => ({ value: c.id, label: c.label }))} value={newCategory} onChange={setNewCategory} />
              {ownBusinesses.length ? (
                <ChipGroup<string> label="For" scroll options={[{ value: '', label: 'Not assigned' }, ...ownBusinesses.map((b) => ({ value: b.id, label: b.name }))]} value={newBusiness} onChange={setNewBusiness} />
              ) : null}
            </>
          ) : null}

          <View style={styles.fieldGrid}>
            <DateField label="Date" value={form.date} onChange={set('date')} error={mark('date')} style={styles.half} />
            <TextField label="Vendor" value={form.vendorName} onChangeText={set('vendorName')} maxLength={LIMITS.vendorName} style={styles.half} />
            <TextField label="Vendor address" value={form.vendorAddress} onChangeText={set('vendorAddress')} maxLength={LIMITS.vendorAddress} style={styles.full} />
            <TextField label="What was bought" value={form.description} onChangeText={set('description')} maxLength={LIMITS.description} error={mark('description')} style={styles.full} />
            {moneyField('Subtotal', 'subtotal')}
            {moneyField('GST/HST', 'tax')}
            {moneyField('Other tax (PST, QST)', 'otherTax')}
            {moneyField('Tip', 'tip')}
            {moneyField(refund ? 'Total refunded' : 'Total', 'total')}
            <TextField label="Currency" value={form.currency} onChangeText={set('currency')} autoCapitalize="characters" maxLength={LIMITS.currency} error={mark('currency')} style={styles.half} />
            {foreign ? (
              <TextField label={refund ? 'Refunded in CAD' : 'Cost in CAD'} value={cad} onChangeText={setCadText} prefix="$" inputMode="decimal" placeholder="As charged to your card" style={styles.half} />
            ) : null}
            <TextField label="Vendor’s GST/HST number" value={form.gstNumber} onChangeText={set('gstNumber')} maxLength={LIMITS.gstNumber} placeholder="123456789 RT0001" error={mark('gstNumber')} style={styles.half} />
            <TextField label="Your name on it (from $500)" value={form.recipientName} onChangeText={set('recipientName')} maxLength={LIMITS.recipientName} error={mark('recipientName')} style={styles.half} />
            <TextField label="Receipt or invoice no." value={form.documentNumber} onChangeText={set('documentNumber')} maxLength={LIMITS.documentNumber} style={styles.half} />
          </View>
          <ChipGroup<PaymentMethod | ''>
            label="Paid by"
            options={[{ value: '', label: 'Not shown' }, ...(Object.keys(PAYMENT_LABELS) as PaymentMethod[]).map((m) => ({ value: m, label: PAYMENT_LABELS[m] }))]}
            value={form.paymentMethod}
            onChange={(v) => setForm((f) => ({ ...f, paymentMethod: v }))}
          />
          {form.paymentMethod === 'card' || form.paymentMethod === 'debit' ? (
            <View style={styles.fieldGrid}>
              <TextField label="Card" value={form.cardType} onChangeText={set('cardType')} maxLength={LIMITS.cardType} placeholder="Visa" style={styles.half} />
              <TextField label="Last 4" value={form.cardLast4} onChangeText={(v) => set('cardLast4')(v.replace(/\D/g, '').slice(0, 4))} inputMode="numeric" style={styles.half} />
            </View>
          ) : null}

          <InlineError message={error} />
          {midRead ? (
            <ThemedText type="small" themeColor="textSecondary" accessibilityLiveRegion="polite">
              Reading again… Confirm once the new reading is in.
            </ThemedText>
          ) : null}
          <View style={styles.actions}>
            <Button variant="primary" icon="check" label={kind === 'confirmed' ? 'Save changes' : 'Confirm'} disabled={midRead} onPress={confirm} />
            {kind === 'confirmed' ? <Button label="Unpair" onPress={() => void store.unconfirmScan(scan.id).then(onDone)} /> : null}
            {canScan && (stuck || (scan.model !== 'claude-sonnet-5-5' && scan.status !== 'reading' && scan.status !== 'queued')) ? (
              <Button label={stuck && !scan.extracted ? 'Read it now' : 'Read again with Sonnet'} loading={rereading} onPress={() => void reread()} />
            ) : null}
            <Button variant="ghost" icon="delete" label="Delete scan" onPress={() => void remove()} />
          </View>
        </View>
      </View>
      {confirmDialog}
    </Card>
  );
}

// ——— Ledger ———

const STATUS_FILTERS: { value: LedgerStatus | ''; label: string }[] = [
  { value: '', label: 'All' },
  { value: 'confirmed', label: STATUS_LABELS.confirmed },
  { value: 'needs_review', label: STATUS_LABELS.needs_review },
  { value: 'no_receipt', label: STATUS_LABELS.no_receipt },
];

/**
 * The ledger: the log with each receipt's details, filtered by month, category, business and status, its totals
 * (GST/HST from the receipts on file: a filing period's input tax credits at a glance), what scanning has cost, and
 * the CSV and PDF for an accountant. Tapping a row with a scan opens it in Review.
 */
export function LedgerPanel({
  entries,
  categories,
  scans,
  pairing,
  onOpenScan,
}: {
  entries: ReceiptLogEntry[];
  categories: ReceiptLogCategory[];
  scans: ReceiptScan[];
  pairing: Pairing;
  onOpenScan: (scanId: string) => void;
}) {
  const { store, businesses } = useFinance();
  const theme = useTheme();
  const { isWide } = useBreakpoint();
  const [filter, setFilter] = useState<LedgerFilter>(() => ({ ...ANY, year: new Date().getFullYear() }));
  const [printing, setPrinting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const labels = useMemo(
    () => ({ category: categoryLabeler(categories), business: businessLabeler(businesses.map((b) => ({ id: b.id, name: b.name }))), fileName: fileNamer(scans) }),
    [categories, businesses, scans]
  );
  const all = useMemo(() => ledgerRows(entries, pairing), [entries, pairing]);
  const rows = useMemo(() => sortLedger(filterLedger(all, filter)), [all, filter]);
  const totals = useMemo(() => ledgerTotals(rows), [rows]);
  const costs = useMemo(() => scanCosts(scans), [scans]);
  const title = filterTitle(filter, labels);
  const set = (change: Partial<LedgerFilter>) => setFilter((f) => ({ ...f, ...change }));
  const owned = businesses.filter((b) => b.role === 'owner');

  async function exportPdf() {
    setError(null);
    if (!isWeb) return setError('Save the PDF from the web app: it uses the browser’s print to PDF.');
    // Opened now, while the click still counts: a window opened after waiting for links would be blocked.
    const w = window.open('', '_blank');
    if (!w) return setError('Allow pop-ups for this site to save the PDF.');
    setPrinting(true);
    try {
      const images = new Map<string, { url: string; pdf: boolean; rotation: number }>();
      const byId = new Map(scans.map((s) => [s.id, s]));
      for (const r of rows) {
        if (r.status !== 'confirmed' || !r.scanId) continue;
        const url = await store.scanUrl(r.scanId);
        if (url) images.set(r.scanId, { url, pdf: byId.get(r.scanId)?.contentType === 'application/pdf', rotation: byId.get(r.scanId)?.rotation ?? 0 });
      }
      w.document.open();
      w.document.write(ledgerHtml(rows, title, labels, images, new Date().toISOString().slice(0, 10)));
      w.document.close();
      // Print once the receipts' images are in, so they're on the PDF.
      const ready = () => [...w.document.images].every((img) => img.complete);
      for (let i = 0; i < 100 && !ready(); i++) await new Promise((r) => setTimeout(r, 100));
      w.focus();
      w.print();
    } catch (e) {
      w.close();
      setError(e instanceof Error ? e.message : 'The PDF couldn’t be made.');
    } finally {
      setPrinting(false);
    }
  }

  const fileBase = `receipts_${periodOf({ year: filter.year ?? 0, month: filter.month }).replace(/^0$/, 'all')}${filter.categoryId ? `_${filter.categoryId}` : ''}`;

  return (
    <View style={{ gap: Spacing.three }}>
      <View style={styles.toolbar}>
        <Button size="sm" variant="ghost" icon="chevronLeft" accessibilityLabel="Previous year" onPress={() => set({ year: (filter.year ?? new Date().getFullYear()) - 1 })} />
        <ThemedText type="heading" tabular>
          {filter.year ?? 'All years'}
        </ThemedText>
        <Button size="sm" variant="ghost" icon="chevronRight" accessibilityLabel="Next year" onPress={() => set({ year: (filter.year ?? new Date().getFullYear()) + 1 })} />
        <Button size="sm" variant="ghost" label={filter.year == null ? 'This year' : 'All years'} onPress={() => set({ year: filter.year == null ? new Date().getFullYear() : null, month: null })} />
      </View>
      <ChipGroup<number>
        scroll
        options={[{ value: 0, label: 'Whole year' }, ...Array.from({ length: 12 }, (_, i) => ({ value: i + 1, label: monthName(i + 1).slice(0, 3) }))]}
        value={filter.month ?? 0}
        onChange={(m) => set({ month: m || null })}
        disabled={filter.year == null}
      />
      <ChipGroup<string> scroll label="Category" options={[{ value: '', label: 'All' }, ...categories.map((c) => ({ value: c.id, label: c.label }))]} value={filter.categoryId ?? ''} onChange={(c) => set({ categoryId: c || null })} />
      {owned.length ? (
        <ChipGroup<string>
          scroll
          label="Business"
          options={[{ value: '*', label: 'All' }, { value: '', label: 'Not assigned' }, ...owned.map((b) => ({ value: b.id, label: b.name }))]}
          value={filter.businessId ?? '*'}
          onChange={(b) => set({ businessId: b === '*' ? null : b })}
        />
      ) : null}
      <ChipGroup<LedgerStatus | ''> scroll label="Status" options={STATUS_FILTERS} value={filter.status ?? ''} onChange={(s) => set({ status: s || null })} />

      <View style={styles.totalsRow}>
        <Card title={title} style={{ flexGrow: 2, flexBasis: 320 }}>
          <Total label={`Subtotal · ${receipts(totals.receipts.count)} on file`} cents={totals.receipts.subtotalCents} />
          <Total label="GST/HST on those receipts" cents={totals.receipts.taxCents} strong />
          {totals.receipts.otherTaxCents ? <Total label="Other sales tax" cents={totals.receipts.otherTaxCents} /> : null}
          <Total label="Total of those receipts" cents={totals.receipts.totalCents} />
          <Divider />
          {totals.withoutReceipt.count ? <Total label={`Logged with no receipt on file · ${totals.withoutReceipt.count}`} cents={totals.withoutReceipt.totalCents} /> : null}
          {totals.otherCurrency.count ? <Total label={`Receipts in another currency, in CAD as logged · ${totals.otherCurrency.count}`} cents={totals.otherCurrency.totalCents} /> : null}
          {totals.refunds.count ? <Total label={`Refunds, taken off the totals · ${totals.refunds.count}`} cents={totals.refunds.totalCents} /> : null}
          <Total label={`Everything logged · ${totals.count}`} cents={totals.totalCents} strong />
          <ThemedText type="caption" themeColor="textMuted">
            GST/HST as the receipts show it. The GST/HST return counts card purchases from your bank rows, so check against it rather than adding these on top.
          </ThemedText>
          <View style={styles.actions}>
            <Button size="sm" icon="download" label="CSV" onPress={() => void saveCsv(`${fileBase}.csv`, ledgerCsv(rows, labels))} disabled={!rows.length} />
            <Button size="sm" icon="download" label="PDF" loading={printing} onPress={() => void exportPdf()} disabled={!rows.length} />
          </View>
          <InlineError message={error} />
        </Card>
        <Card title="Scanning cost" style={{ flexGrow: 1, flexBasis: 240 }}>
          <Total label={`${receipts(costs.read)} read`} cents={null} text={formatMicros(costs.totalMicros)} strong />
          <Total label="Per receipt" cents={null} text={formatMicros(costs.perReceiptMicros)} />
          {costs.byModel.map((m) => (
            <ThemedText key={m.model} type="caption" themeColor="textMuted" tabular>
              {MODEL_LABELS[m.model] ?? m.model}: {m.calls} calls, avg {Math.round(m.inputTokens / m.calls).toLocaleString()} in / {Math.round(m.outputTokens / m.calls).toLocaleString()} out tokens, {formatMicros(m.micros)}
            </ThemedText>
          ))}
        </Card>
      </View>

      <Card padded={false} title={receipts(rows.length)}>
        {rows.length === 0 ? (
          <ThemedText type="small" themeColor="textSecondary" style={{ padding: Spacing.three }}>
            Nothing logged for this filter.
          </ThemedText>
        ) : (
          rows.map((r, i) => {
            const rc = r.receipt;
            // The receipt's amounts are in its currency; with no total on it, what's logged, in CAD.
            const own = (c: number) => receiptMoney(c, rc?.currency);
            const total = rc?.totalCents != null ? own(rc.totalCents) : formatMoney(r.entry.cents);
            const badge =<Badge label={STATUS_LABELS[r.status]} status={r.status === 'confirmed' ? 'good' : r.status === 'needs_review' ? 'warning' : 'info'} />;
            return (
              <View key={r.entry.id}>
                {i > 0 ? <Divider /> : null}
                <Pressable
                  disabled={!r.scanId}
                  onPress={() => r.scanId && onOpenScan(r.scanId)}
                  accessibilityRole={r.scanId ? 'button' : undefined}
                  accessibilityLabel={`${rc?.vendorName ?? labels.category(r.entry.categoryId)}, ${total}, ${STATUS_LABELS[r.status]}`}
                  style={({ hovered }: { hovered?: boolean }) => [styles.ledgerRow, hovered && r.scanId ? { backgroundColor: theme.backgroundElement } : null]}>
                  {isWide ? (
                    <ThemedText type="small" tabular themeColor="textSecondary" style={{ width: 84 }}>
                      {rc?.date ?? entryPeriod(r.entry)}
                    </ThemedText>
                  ) : null}
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <ThemedText numberOfLines={1}>
                      {r.entry.cents < 0 ? 'Refund · ' : ''}
                      {rc?.vendorName ?? r.entry.note ?? labels.category(r.entry.categoryId)}
                    </ThemedText>
                    <ThemedText type="caption" themeColor="textMuted" numberOfLines={1}>
                      {[
                        isWide ? null : (rc?.date ?? entryPeriod(r.entry)),
                        labels.category(r.entry.categoryId),
                        r.entry.businessId ? labels.business(r.entry.businessId) : null,
                        rc?.gstNumber ? `GST/HST ${rc.gstNumber}` : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </ThemedText>
                    {r.entry.cents < 0 && (r.original || rc?.originalReference) ? (
                      <ThemedText type="caption" themeColor="textMuted" numberOfLines={1}>
                        Refund of {r.original ? saleLabel(r.original, labels) : rc?.originalReference}
                      </ThemedText>
                    ) : null}
                  </View>
                  {isWide ? (
                    <>
                      <ThemedText type="small" tabular themeColor="textSecondary" style={styles.moneyCell}>
                        {rc && subtotalOf(rc) != null ? own(subtotalOf(rc)!) : ''}
                      </ThemedText>
                      <ThemedText type="small" tabular themeColor="textSecondary" style={styles.moneyCell}>
                        {rc?.taxCents != null ? own(rc.taxCents) : ''}
                      </ThemedText>
                      <ThemedText tabular style={styles.moneyCell}>
                        {total}
                      </ThemedText>
                      {badge}
                    </>
                  ) : (
                    // Narrower, the columns don't fit beside the vendor: the amounts and status stack at the right.
                    <View style={styles.stackedAmounts}>
                      <ThemedText tabular>{total}</ThemedText>
                      {rc?.taxCents != null ? (
                        <ThemedText type="caption" tabular themeColor="textMuted">
                          GST/HST {own(rc.taxCents)}
                        </ThemedText>
                      ) : null}
                      {badge}
                    </View>
                  )}
                </Pressable>
              </View>
            );
          })
        )}
      </Card>
    </View>
  );
}

function Total({ label, cents, text, strong }: { label: string; cents: number | null; text?: string; strong?: boolean }) {
  return (
    <View style={styles.totalLine}>
      <ThemedText type={strong ? 'smallBold' : 'small'} style={{ flex: 1 }}>
        {label}
      </ThemedText>
      <ThemedText type={strong ? 'smallBold' : 'small'} tabular>
        {text ?? formatMoney(cents ?? 0)}
      </ThemedText>
    </View>
  );
}

/** While the scans load: rows shaped like the review queue. */
export function ScanSkeleton() {
  return <SkeletonRows count={4} />;
}

const styles = StyleSheet.create({
  footer: { flexDirection: 'row', justifyContent: 'flex-end', gap: Spacing.two },
  drop: { borderWidth: 2, borderStyle: 'dashed', borderRadius: Radius.lg, padding: Spacing.four, alignItems: 'center', gap: Spacing.two },
  uploadRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, minHeight: 28 },
  toolbar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: Spacing.two },
  queue: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  queueChip: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: Spacing.three, borderWidth: 1, borderRadius: Radius.lg },
  dot: { width: 10, height: 10, borderRadius: 5 },
  reviewColumns: { gap: Spacing.three },
  imageBox: { borderWidth: 1, borderRadius: Radius.md, overflow: 'hidden', minHeight: 320 },
  image: { width: '100%', height: 560 },
  imagePlaceholder: { height: 320, alignItems: 'center', justifyContent: 'center' },
  imageBar: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingHorizontal: Spacing.two, minHeight: 44 },
  turnedFrame: { alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  flagLine: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: Spacing.two },
  flags: { borderLeftWidth: 3, paddingLeft: Spacing.two, gap: 4 },
  fieldGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  half: { flexGrow: 1, flexBasis: 180, minWidth: 0 },
  full: { flexBasis: '100%' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  totalsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.three, alignItems: 'flex-start' },
  totalLine: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, minHeight: 26 },
  ledgerRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, minHeight: 52, paddingHorizontal: Spacing.three, paddingVertical: Spacing.one },
  moneyCell: { width: 88, textAlign: 'right' },
  stackedAmounts: { flexShrink: 0, alignItems: 'flex-end', gap: 2 },
});
