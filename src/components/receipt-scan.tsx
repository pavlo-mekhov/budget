import * as DocumentPicker from 'expo-document-picker';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Image, Linking, Platform, Pressable, StyleSheet, View } from 'react-native';

import { useConfirm, useSheetConfirm } from '@/components/confirm';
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
import { combine, roleOf, type Unit } from '@/lib/receipt-bundle';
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
  confirmedEntryOf,
  estimateMicros,
  fieldsOf,
  formatMicros,
  isStuck,
  MODEL_LABELS,
  monthName,
  PAYMENT_LABELS,
  PHOTO_PROBLEM_TITLES,
  photoProblemOf,
  receiptMoney,
  RECEIPT_TEXT_LIMITS as LIMITS,
  refundLink,
  refundOptions,
  AMOUNT_FLAGS,
  liveFlags,
  paidTogether,
  reviewOptions,
  sameVendor,
  salesOf,
  scansOf,
  scanCosts,
  scanScale,
  scanStanding,
  SCAN_TYPES,
  sha256Hex,
  signed,
  type Pairing,
  type PaymentMethod,
  type PhotoProblem,
  type ReceiptKind,
  type ReceiptScan,
  type LiveFlag,
  type ScanFlag,
  type ScanHint,
  type ScanMode,
  type ScanModelChoice,
  type ScannedReceipt,
  withPhotos,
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
  phase: 'preparing' | 'uploading' | 'uploaded' | 'duplicate' | 'failed' | 'deleted';
  progress: number;
  scanId?: string;
  error?: string;
}

/** A file picked or dropped: the browser's File on the web, or a picked document's URI elsewhere. */
type Picked = { name: string; type: string; blob: () => Promise<Blob> };

type FinanceStore = ReturnType<typeof useFinance>['store'];

/** Files picked with the system picker (a phone's offers the camera); none when the person cancels. */
async function pickFiles(multiple: boolean): Promise<Picked[]> {
  const result = await DocumentPicker.getDocumentAsync({ multiple, type: PICK_TYPES, copyToCacheDirectory: false });
  if (result.canceled) return [];
  return result.assets.map((a) => ({
    name: a.name,
    type: a.mimeType ?? '',
    blob: async () => (a.file ? a.file : await (await fetch(a.uri)).blob()),
  }));
}

/**
 * Uploads one file as a scan, sized as the server sends it to the model (scanScale: a long strip keeps its width, to
 * be read in parts): its ID, and whether it was scanned already. Throws a message for people.
 */
async function sendScan(store: FinanceStore, file: Picked, hint: ScanHint | null, onUploading: (progress: number) => void): Promise<{ id: string; duplicate: boolean }> {
  const original = await file.blob();
  const sha256 = await sha256Hex(await original.arrayBuffer());
  // By the name when the browser gives no type (Chrome on Windows, for a .heic photo).
  const type = receiptTypeOf({ name: file.name, type: file.type || original.type });
  if (!type) throw new Error('Scans can be photos or PDFs.');
  const ready = await prepare(original, type, scanScale);
  if (!(SCAN_TYPES as readonly string[]).includes(ready.contentType)) throw new Error('That image couldn’t be converted. Try a JPEG or PNG.');
  if (ready.blob.size > MAX_BYTES) throw new Error('That file is over 10 MB.');
  onUploading(0);
  const result = await store.uploadScan({ blob: ready.blob, contentType: ready.contentType, name: file.name, sha256 }, hint, onUploading);
  return { id: sha256, duplicate: result === 'duplicate' };
}

/**
 * Swaps a scan whose photo has a problem for a new photo of the same receipt: picks it, uploads it filed as the old
 * one was, deletes the old one and reads the new one now. The new scan's ID, or null when nothing was picked.
 * `onSent`: the new scan is up, before the old one goes, so whatever shows the old one can show the new one instead
 * (being read) rather than whatever comes next.
 */
async function replaceScan(
  store: FinanceStore,
  old: ReceiptScan,
  model: ScanModelChoice,
  onUploading: (progress: number) => void = () => undefined,
  onSent: (scanId: string) => void = () => undefined
): Promise<string | null> {
  const [file] = await pickFiles(false);
  if (!file) return null;
  const sent = await sendScan(store, file, old.hint, onUploading);
  if (sent.duplicate) throw new Error(sent.id === old.id ? 'That’s the same photo. Take a new one.' : 'That photo was scanned already.');
  onSent(sent.id);
  await store.deleteScan(old.id);
  await store.scanReceipts([sent.id], model, 'live');
  return sent.id;
}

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
  const [confirmFooter, ask] = useSheetConfirm();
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
      const sent = await sendScan(store, file, hint, (progress) => patch(key, { phase: 'uploading', progress }));
      patch(key, { phase: sent.duplicate ? 'duplicate' : 'uploaded', scanId: sent.id, progress: 1 });
      return sent.duplicate ? null : sent.id;
    } catch (e) {
      patch(key, { phase: 'failed', error: e instanceof Error ? e.message : 'That file couldn’t be uploaded.' });
      return null;
    }
  }

  // A photo with a problem (not a receipt, blurry…), right here in the list: take it again, or delete it.
  async function replace(u: Upload, scan: ReceiptScan) {
    try {
      patch(u.key, { error: undefined });
      const id = await replaceScan(store, scan, model, (progress) => patch(u.key, { phase: 'uploading', progress }));
      if (id) patch(u.key, { phase: 'uploaded', scanId: id, progress: 1 });
    } catch (e) {
      patch(u.key, { phase: 'uploaded', error: e instanceof Error ? e.message : 'The new photo couldn’t be sent.' });
    }
  }

  async function remove(u: Upload, scan: ReceiptScan) {
    const ok = await ask({ title: 'Delete this scan?', message: 'The file and its reading are deleted.', confirmLabel: 'Delete', destructive: true });
    if (!ok) return;
    await store.deleteScan(scan.id);
    patch(u.key, { phase: 'deleted' });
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
    await addFiles(await pickFiles(true));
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
  const problems = done.filter((s) => s && s.status === 'read' && photoProblemOf(s) !== 'none').length;
  const spent = done.reduce((s, x) => s + (x?.costMicros ?? 0), 0);
  const perFile = estimateMicros(1, model, mode, scans);

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      title="Scan receipts"
      footer={
        confirmFooter ?? (
          <View style={styles.footer}>
            <Button label={busy ? 'Working…' : 'Done'} variant="primary" onPress={onClose} disabled={busy} />
          </View>
        )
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
                          : u.phase === 'deleted'
                            ? 'Deleted'
                            : scan?.status === 'read' && photoProblemOf(scan) !== 'none'
                              ? PHOTO_PROBLEM_TITLES[photoProblemOf(scan) as Exclude<PhotoProblem, 'none'>]
                              : scan?.status === 'read'
                            ? `Read · ${scan.flags.length ? `${scan.flags.length} to check` : 'nothing to check'} · ${formatMicros(scan.costMicros)}`
                            : scan?.status === 'failed'
                              ? (scan.error ?? 'Couldn’t be read')
                              : scan?.status === 'queued'
                                ? 'In the batch'
                                : scan?.status === 'uploaded' && !busy
                                  ? 'Not read: read it from Review'
                                  : 'Reading…';
              const problem = u.phase === 'uploaded' && scan?.status === 'read' && photoProblemOf(scan) !== 'none';
              const bad = u.phase === 'failed' || scan?.status === 'failed' || !!u.error || problem;
              return (
                <View key={u.key} style={{ gap: 2 }}>
                  <View style={styles.uploadRow}>
                    <ThemedText type="small" numberOfLines={1} style={{ flex: 1, minWidth: 0 }}>
                      {u.name}
                    </ThemedText>
                    <ThemedText type="caption" tabular numberOfLines={2} style={{ maxWidth: '60%', textAlign: 'right', color: bad ? theme.criticalText : theme.textSecondary }}>
                      {status}
                    </ThemedText>
                  </View>
                  {problem && scan ? (
                    <View style={[styles.actions, { justifyContent: 'flex-end' }]}>
                      {photoProblemOf(scan) !== 'not_a_receipt' ? <Button size="sm" icon="rotate" label="Replace with a new photo" onPress={() => void replace(u, scan)} /> : null}
                      <Button size="sm" variant={photoProblemOf(scan) === 'not_a_receipt' ? 'danger' : 'ghost'} icon="delete" label="Delete" onPress={() => void remove(u, scan)} />
                    </View>
                  ) : null}
                </View>
              );
            })}
            {problems ? (
              <ThemedText type="small" themeColor="textSecondary" accessibilityLiveRegion="polite">
                {problems === 1 ? 'One photo needs' : `${problems} photos need`} a look: replace or delete it here, or see all the options first thing in Review.
              </ThemedText>
            ) : null}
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
  redeemed: string;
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
    redeemed: centsText(r.redeemedCents),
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
    redeemedCents: moneyOrNull(f.redeemed) || null,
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
  math: ['subtotal', 'tax', 'otherTax', 'tip', 'redeemed', 'total'],
  amount_misread: ['subtotal', 'tax', 'total'],
  store_money: ['redeemed', 'total'],
  missing_total: ['total'],
  logged_subtotal: ['total'],
  logged_amount: ['total'],
  logged_before_redeemed: ['redeemed', 'total'],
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

type QueueKind = 'problem' | 'photo' | 'paired' | 'unsure' | 'unmatched' | 'confirmed' | 'failed' | 'unread';
interface QueueItem {
  /** The receipt: a scan, or for one of several files, its lead with what they say together (Pairing.units). */
  scan: ReceiptScan;
  kind: QueueKind;
  /** How many files it is. */
  files: number;
}

/**
 * The queue in the order to work through it: paired first (quickest), then those to pick, then those not logged, then
 * failures, then those nothing is reading (isStuck), so each can be read now or deleted. Each as scanStanding says:
 * one no logged receipt names is here, whatever its `review`. A receipt of several files is one item.
 */
export function reviewQueue(scans: ReceiptScan[], pairing: Pairing, now = Date.now()): QueueItem[] {
  const byId = new Map(scans.map((s) => [s.id, s]));
  const items: QueueItem[] = [];
  const item = (id: string, kind: QueueKind): QueueItem => {
    const unit = pairing.units.get(id);
    return { scan: unit?.scan ?? byId.get(id)!, kind, files: unit?.scanIds.length ?? 1 };
  };
  // A photo that isn't a receipt, or one to take again, first: it's quick to settle, and nothing pairs it until then.
  for (const s of scans) if (scanStanding(s, pairing.confirmed, now) === 'problem') items.push({ scan: s, kind: 'problem', files: 1 });
  // Another photo of a receipt logged already: one tap adds it there.
  for (const id of pairing.photos.keys()) items.push(item(id, 'photo'));
  for (const id of pairing.pairs.keys()) items.push(item(id, 'paired'));
  for (const id of pairing.unsure.keys()) items.push(item(id, 'unsure'));
  for (const id of pairing.unmatched) items.push(item(id, 'unmatched'));
  for (const s of scans) if (scanStanding(s, pairing.confirmed, now) === 'failed') items.push({ scan: s, kind: 'failed', files: 1 });
  for (const s of scans) if (scanStanding(s, pairing.confirmed, now) === 'unread') items.push({ scan: s, kind: 'unread', files: 1 });
  return items.filter((i) => i.scan);
}

const NEW_ENTRY = '__new__';
/** "This is" for a payment of several logged receipts (paidTogether): this, then their IDs joined by commas. */
const TOGETHER = '__together__:';
/** "This is" for another photo of a confirmed receipt: this, then its ID. */
const PHOTO_OF = '__photo__:';

/** What to do about each photo problem, under its heading in Review. */
const PHOTO_PROBLEM_ADVICE: Record<Exclude<PhotoProblem, 'none'>, string> = {
  not_a_receipt: 'If it was picked by mistake, delete it. If it is a receipt, read it again with the stronger model, or keep it and type in what it says.',
  blurry: 'If you still have the paper, take the photo again: Replace swaps this one for the new photo and reads it. If not, keep it and check every field against what you can make out.',
  cut_off: 'If you still have the paper, take the photo again with the whole receipt in it: Replace swaps this one for the new photo and reads it. If not, keep it and type in what’s missing.',
  too_dark: 'If you still have the paper, take the photo again in better light: Replace swaps this one for the new photo and reads it. If not, keep it and check every field.',
  glare: 'If you still have the paper, take the photo again at an angle, away from the light: Replace swaps this one for the new photo and reads it. If not, keep it and check every field.',
};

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
  focus: focusScan,
  focusEntry = null,
  canScan,
}: {
  entries: ReceiptLogEntry[];
  categories: ReceiptLogCategory[];
  scans: ReceiptScan[];
  pairing: Pairing;
  focus: string | null;
  /** The logged receipt to pick for the focused scan (a suggestion from the ledger), or the confirmed one it's opened as. */
  focusEntry?: string | null;
  canScan: boolean;
}) {
  const { store, businesses } = useFinance();
  // Ticks while a read is under way, so one cut off moves from "being read" into the queue without a reload.
  const now = useNow(scans.some((s) => s.status === 'reading' || s.status === 'queued'), 60_000);
  const queue = useMemo(() => reviewQueue(scans, pairing, now), [scans, pairing, now]);
  const byId = useMemo(() => new Map(scans.map((s) => [s.id, s])), [scans]);
  // A confirmed receipt opened from its ledger row shows as that logged receipt: a card slip it shares with others, or
  // whose rest waits with another receipt, opens as its file, not theirs.
  const opened = focusEntry ? entries.find((e) => e.id === focusEntry && !!e.receipt) : undefined;
  // A scan that's part of a receipt of several files opens as that receipt.
  const leadFor = (id: string) => (opened && scansOf(opened).includes(id) ? id : (pairing.leadOf.get(id) ?? id));
  const focus = focusScan ? leadFor(focusScan) : null;
  const [selected, setSelected] = useState<string | null>(focus);
  // The file a receipt of several opened on, deleted (ScanReview): the receipt is what's left of it.
  const [heirs, setHeirs] = useState<{ of: string; ids: string[] } | null>(null);
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const showUndo = useUndo();
  const refocus = !!focus && focus !== selected && scans.some((s) => s.id === focus) && !queue.some((q) => q.scan.id === selected);
  if (refocus) setSelected(focus);

  const waiting = scans.filter((s) => (s.status === 'queued' || s.status === 'reading') && !isStuck(s, now));
  // The one shown may have become one file of a receipt led by another since (its other page read after it): that receipt.
  const heir = selected && heirs?.of === selected && !byId.has(selected) ? heirs.ids.find((id) => byId.has(id)) : undefined;
  const shownLead = selected ? leadFor(heir ?? selected) : null;
  const current = (shownLead ? (pairing.units.get(shownLead)?.scan ?? byId.get(shownLead)) : undefined) ?? queue[0]?.scan ?? null;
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

  // The receipt shown as its files: those the pairing put together, or for one confirmed, those its logged receipt names.
  const confirmedOn = current && kind === 'confirmed' ? confirmedEntryOf(entries, current.id, focusEntry) : undefined;
  const unit: Unit | null = current
    ? (pairing.units.get(current.id) ??
      (confirmedOn ? combine(scansOf(confirmedOn).flatMap((id) => byId.get(id) ?? [])) : combine([current])))
    : null;
  // Other receipts waiting, for linking to this one: the same vendor first, then the nearest in date.
  const linkable = useMemo(() => {
    if (!current) return [];
    const mine = new Set(unit?.scanIds ?? [current.id]);
    const r = current.extracted;
    const near = (u: Unit) => {
      const x = u.scan.extracted;
      const vendor = r?.vendorName && x?.vendorName && sameVendor(r.vendorName, x.vendorName) ? 0 : 1;
      const gap = r?.date && x?.date ? Math.abs(Date.parse(r.date) - Date.parse(x.date)) : Number.MAX_SAFE_INTEGER;
      return { vendor, gap };
    };
    return [...pairing.units.values()]
      .filter((u) => !u.scanIds.some((id) => mine.has(id)))
      .map((u) => ({ u, ...near(u) }))
      .sort((a, b) => a.vendor - b.vendor || a.gap - b.gap || (a.u.lead < b.u.lead ? -1 : 1))
      .slice(0, 12)
      .map((x) => x.u);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `unit` follows `current` and `pairing`.
  }, [current, pairing]);

  /**
   * Adds waiting photos to the logged receipts they're another photo of (Pairing.photos): each logged receipt once,
   * with all of its. Undo puts each back as it was, and the photos back here.
   */
  async function addPhotos(leads: string[]) {
    const byEntry = new Map<string, string[]>();
    for (const lead of leads) {
      const p = pairing.photos.get(lead);
      const u = pairing.units.get(lead);
      if (p && u) byEntry.set(p.entryId, [...(byEntry.get(p.entryId) ?? []), ...u.scanIds]);
    }
    await addFiles(byEntry);
  }

  /** Adds files to logged receipts, each filling in what its receipt lacks from them. Undo puts each back as it was. */
  async function addFiles(byEntry: Map<string, string[]>) {
    const before: ReceiptLogEntry[] = [];
    let added = 0;
    try {
      for (const [entryId, ids] of byEntry) {
        const e = entries.find((x) => x.id === entryId);
        if (!e?.receipt) continue;
        const next = withPhotos(e, ids, ids.map((id) => byId.get(id)?.extracted));
        await store.confirmScan(e.scanId ?? null, e.id, next);
        before.push(e);
        added += (next.linkedScanIds?.length ?? 0) - (e.linkedScanIds?.length ?? 0);
      }
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'A photo couldn’t be added to its receipt.');
    }
    if (!before.length) return;
    const files = [...byEntry.values()].flat();
    setSelected((s) => (s && files.includes(s) ? null : s));
    showUndo({
      message: added === 1 ? 'Photo added to its receipt' : `${added} photos added to their receipts`,
      undo: async () => void (await Promise.all(before.map((e) => store.confirmScan(e.scanId ?? null, e.id, withPhotos(e, []))))),
    });
  }
  // Added in bulk only when a time or number printed on both says it's the same paper: one only alike is looked at.
  const photoLeads = queue.filter((q) => q.kind === 'photo' && pairing.photos.get(q.scan.id)?.by !== 'alike').map((q) => q.scan.id);

  /**
   * Puts one payment's files (a card slip) on each of the logged receipts it paid for (paidTogether), each keeping its
   * own amount and any receipt confirmed onto it. Undo puts each back as it was, and the files back here.
   */
  async function payFor(entryIds: string[], files: string[]) {
    const before: ReceiptLogEntry[] = [];
    try {
      for (const id of entryIds) {
        const e = entries.find((x) => x.id === id);
        if (!e) continue;
        await store.confirmScan(e.scanId ?? null, e.id, withPhotos(e, files));
        before.push(e);
      }
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'The card slip couldn’t be put on every receipt it paid for.');
    }
    if (!before.length) return;
    setSelected((s) => (s && files.includes(s) ? null : s));
    showUndo({
      message: `Put on the ${before.length} logged receipts it paid for`,
      undo: async () => void (await Promise.all(before.map((e) => store.confirmScan(e.scanId ?? null, e.id, withPhotos(e, []))))),
    });
  }

  async function confirmClean() {
    const done: string[] = [];
    for (const { scan } of clean) {
      const entry = entries.find((e) => e.id === pairing.pairs.get(scan.id)!.entryId);
      const linked = pairing.units.get(scan.id)?.scanIds.filter((id) => id !== scan.id) ?? [];
      const result = confirmation(scan, fieldsOf(scan.extracted), entry ?? null, { categoryId: scan.hint?.categoryId ?? categories[0]?.id ?? 'personal' }, saleOf(scan), null, linked);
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
      {waiting.length || clean.length || photoLeads.length > 1 ? (
        <View style={styles.toolbar}>
          {waiting.length ? (
            <ThemedText type="small" themeColor="textSecondary">
              {waiting.length} being read{waiting.some((s) => s.status === 'queued') ? ' (batch)' : ''}…
            </ThemedText>
          ) : null}
          {waiting.some((s) => s.status === 'queued') && canScan ? <Button size="sm" label="Check batches now" loading={checking} onPress={() => void checkBatches()} /> : null}
          {clean.length > 1 ? <Button size="sm" icon="check" label={`Confirm ${clean.length} with nothing to check`} onPress={() => void confirmClean()} /> : null}
          {photoLeads.length > 1 ? <Button size="sm" icon="add" label={`Add ${photoLeads.length} photos to their receipts`} onPress={() => void addPhotos(photoLeads)} /> : null}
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
          unit={unit ?? combine([current])}
          linkable={linkable}
          byId={byId}
          initialTarget={focusEntry && focusScan && (current.id === focusScan || unit?.scanIds.includes(focusScan)) ? focusEntry : null}
          kind={kind}
          confirmedOn={confirmedOn}
          entries={entries}
          categories={categories}
          pairing={pairing}
          sales={sales}
          ownBusinesses={ownBusinesses}
          canScan={canScan}
          stuck={isStuck(current, now)}
          onDone={() => setSelected(queue[index + 1]?.scan.id ?? queue[index - 1]?.scan.id ?? null)}
          onFileDeleted={(id, rest) => setHeirs({ of: id, ids: rest })}
          onReplaced={setSelected}
          onReplaceFailed={setNotice}
          onAddPhoto={() => void addPhotos([current.id])}
          onPayFor={(ids, files) => void payFor(ids, files)}
          onAddTo={(entryId, files) => void addFiles(new Map([[entryId, files]]))}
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
  const color = item.kind === 'failed' || item.kind === 'problem' ? theme.critical : item.kind === 'paired' && !item.scan.flags.length ? theme.good : theme.warning;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="tab"
      accessibilityState={{ selected: on }}
      accessibilityLabel={`Receipt ${n}: ${e?.vendorName ?? item.scan.fileName}, ${e?.totalCents != null ? receiptMoney(e.totalCents, e.currency) : 'no total'}${item.files > 1 ? `, ${item.files} files` : ''}, ${KIND_LABELS[item.kind]}`}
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
      {item.files > 1 ? (
        <ThemedText type="caption" themeColor="textMuted">
          {item.files} files
        </ThemedText>
      ) : null}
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
  problem: 'the photo needs a look',
  photo: 'another photo of a logged receipt',
};

function ScanReview({
  scan: current,
  unit,
  linkable,
  byId,
  initialTarget,
  kind,
  confirmedOn,
  entries,
  categories,
  pairing,
  sales,
  ownBusinesses,
  canScan,
  stuck,
  onDone,
  onFileDeleted,
  onReplaced,
  onReplaceFailed,
  onAddPhoto,
  onPayFor,
  onAddTo,
}: {
  /** The receipt as the queue shows it: a scan, or a receipt of several files as one (Unit.scan). */
  scan: ReceiptScan;
  /** Its files. */
  unit: Unit;
  /** Other receipts waiting, which the person can link to this one. */
  linkable: Unit[];
  byId: ReadonlyMap<string, ReceiptScan>;
  /** A logged receipt to pick to start with (a suggestion from the ledger). */
  initialTarget: string | null;
  kind: QueueKind;
  /** Confirmed: the logged receipt it's confirmed onto (confirmedEntryOf). */
  confirmedOn: ReceiptLogEntry | undefined;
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
  /** One file of several deleted: the receipt stays on the rest. */
  onFileDeleted: (scanId: string, rest: string[]) => void;
  /** Its photo was swapped for a new one (Replace): show that. */
  onReplaced: (scanId: string) => void;
  /** Deleting the old photo or reading the new one failed, after the new one was shown in its place. */
  onReplaceFailed: (message: string) => void;
  /** Another photo of a logged receipt (kind 'photo'): add it there. */
  onAddPhoto: () => void;
  /** One payment of several logged receipts (paidTogether): put its files on each. */
  onPayFor: (entryIds: string[], files: string[]) => void;
  /** Another photo of a confirmed receipt, picked by the person: add its files there. */
  onAddTo: (entryId: string, files: string[]) => void;
}) {
  const { store } = useFinance();
  const theme = useTheme();
  const { isWide } = useBreakpoint();
  const [confirmDialog, ask] = useConfirm();
  // The receipt's files: as the pairing put them together (or its logged receipt names them), or as linked here.
  const [members, setMembers] = useState<string[] | null>(null);
  const together = useMemo(() => (members ? combine(members.flatMap((id) => byId.get(id) ?? [])) : unit), [members, unit, byId]);
  // The receipt as one: what's read off all its files.
  const scan = members ? together.scan : current;
  // The file shown (and turned, read again or deleted).
  const [shownId, setShownId] = useState(current.id);
  const shown = byId.get(together.scanIds.includes(shownId) ? shownId : together.lead) ?? current;
  const [linking, setLinking] = useState(false);
  const [form, setForm] = useState<Form>(() => formOf(confirmedOn?.receipt ?? fieldsOf(scan.extracted)));
  // The shown file's link; null when there is no file to show (the demo has none).
  const [link, setLink] = useState<{ id: string; url: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rereading, setRereading] = useState(false);
  const labelOf = useMemo(() => categoryLabeler(categories), [categories]);

  // Every logged receipt this scan could be, best first: the pairing's own choice leads, then others near its date.
  // With no reading, those near what's typed and the month it was filed under. So for one whose reading has nothing to
  // go by: a photo kept that wasn't read as a receipt, or one read with no total or date.
  const blank = !scan.extracted || scan.extracted.photoProblem === 'not_a_receipt' || (scan.extracted.totalCents == null && !scan.extracted.date);
  const typed = useMemo(() => (blank ? signedReceipt(receiptOf(form)) : undefined), [blank, form]);
  // A reading the person says is the other kind (a purchase read off a return slip) is offered that kind's logged
  // receipts, not the pairing's: a refund never goes onto the sale it refunds, nor a purchase onto a refund. Files
  // linked or unlinked here are offered what fits them now.
  const turned = !!scan.extracted && form.kind !== scan.extracted.kind;
  const asRead = useMemo(() => (turned && scan.extracted ? { ...scan, extracted: { ...scan.extracted, ...signed({ ...scan.extracted, kind: form.kind }) } } : scan), [scan, turned, form.kind]);
  const options = useMemo(
    () => reviewOptions(entries, asRead, turned || members ? undefined : pairing.pairs.get(scan.id), typed, together),
    [entries, asRead, scan.id, pairing, typed, turned, members, together]
  );
  // Logged one by one, paid at once: the logged receipts this may be the card slip of. Only when no logged receipt is
  // at its total, which is then what it is.
  const exact = options.some((o) => !o.flags.some((f) => f.code === 'logged_amount' || f.code === 'logged_cad' || f.code === 'logged_subtotal' || f.code === 'logged_before_redeemed'));
  const paidSets = useMemo(() => {
    if (kind === 'confirmed' || kind === 'photo' || exact) return [];
    // A logged receipt not confirmed yet goes by the vendor of the scan paired with it.
    const waitingVendor = new Map<string, string | null>();
    for (const [lead, o] of pairing.pairs) waitingVendor.set(o.entryId, pairing.units.get(lead)?.scan.extracted?.vendorName ?? null);
    return paidTogether(entries, asRead, byId, together.scanIds, (e) => e.receipt?.vendorName ?? waitingVendor.get(e.id) ?? null);
  }, [kind, exact, entries, asRead, byId, together.scanIds, pairing]);
  // What the person picked; until they pick, what the pairing says now, which can change with the form open. One with
  // no reading (or nothing read to go by), or turned to the other kind, is picked by the person when anything logged could be it: it's most
  // likely logged already. So is one not paired when something is logged at its total (under another month or
  // category, say).
  const [picked, setTarget] = useState<string | null>(initialTarget);

  /** Links or unlinks files: the receipt is what they say together, and the form starts over from that. */
  function relink(next: string[]) {
    const c = combine(next.flatMap((id) => byId.get(id) ?? []));
    setMembers(next);
    setForm(formOf(fieldsOf(c.scan.extracted)));
    setCadText(null);
    setLinking(false);
    if (!next.includes(shownId)) setShownId(c.lead);
  }
  const unread = (kind === 'failed' || kind === 'unread' || kind === 'unmatched') && blank;
  // Confirmed receipts at its total, near its date: it may be another photo of one, which "This is" can add it to.
  const photoTargets = useMemo(() => {
    const r = asRead.extracted;
    if (kind === 'confirmed' || kind === 'photo' || !r || r.totalCents == null) return [];
    const mine = new Set(together.scanIds);
    const date = r.date && /^\d{4}-\d{2}-\d{2}$/.test(r.date) ? { year: Number(r.date.slice(0, 4)), month: Number(r.date.slice(5, 7)) } : asRead.hint;
    return entries
      .filter((e) => {
        if (!e.receipt || scansOf(e).some((id) => mine.has(id)) || Math.abs(e.cents - r.totalCents!) > 2) return false;
        if (!date) return true;
        if (!e.month || !date.month) return e.year === date.year;
        return Math.abs(e.year * 12 + e.month - (date.year * 12 + date.month)) <= 1;
      })
      .map((e) => e.id);
  }, [kind, asRead, together.scanIds, entries]);
  const atTotal = kind === 'unmatched' && options.some((o) => !o.flags.some((f) => f.code === 'logged_amount' || f.code === 'logged_cad'));
  // One payment of logged receipts of its vendor is picked; any other such set, the person picks: confirming it as new
  // would count it twice.
  const sureTogether = kind === 'unmatched' && paidSets.length === 1 && paidSets[0].sure ? TOGETHER + paidSets[0].entryIds.join(',') : null;
  const target =
    picked ??
    confirmedOn?.id ??
    (kind === 'paired' && !turned
      ? (options[0]?.entryId ?? NEW_ENTRY)
      : (sureTogether ?? (kind === 'unsure' || kind === 'photo' || atTotal || paidSets.length || photoTargets.length || ((unread || turned) && options.length) ? '' : NEW_ENTRY)));
  const payingFor = target.startsWith(TOGETHER) ? target.slice(TOGETHER.length).split(',') : null;
  const photoFor = target.startsWith(PHOTO_OF) ? target.slice(PHOTO_OF.length) : null;
  // Confirmed only as the card slip of logged receipts with none of their own yet: nothing of its own to save.
  const slipOnly = kind === 'confirmed' && !!confirmedOn && !confirmedOn.receipt && !confirmedOn.scanId;
  const slipEntries = slipOnly ? entries.filter((e) => scansOf(e).includes(current.id)) : [];
  const formless = !!payingFor || !!photoFor || slipOnly;
  const payingLabel = (ids: string[]) =>
    ids
      .map((id) => entries.find((x) => x.id === id))
      .map((e) => (e ? `${labelOf(e.categoryId)} · ${formatMoney(e.cents)}` : 'a receipt no longer in the log'))
      .join(' + ');
  const [newCategory, setNewCategory] = useState(scan.hint?.categoryId ?? categories[0]?.id ?? '');
  const [newBusiness, setNewBusiness] = useState('');
  // A refund's sale: the one the person picked, else the one that fits clearly ('' for none).
  const [pickedSale, setPickedSale] = useState<string | null>(confirmedOn ? (confirmedOn.refundOf ?? '') : null);
  // A receipt in another currency: what it cost in CAD, as typed (null: what's logged for the chosen receipt).
  const [cadText, setCadText] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    store.scanUrl(shown.id).then((u) => live && setLink({ id: shown.id, url: u }));
    return () => {
      live = false;
    };
  }, [store, shown.id]);
  // undefined while the shown file's link is fetched.
  const url = link?.id === shown.id ? link.url : undefined;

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
  // The sum and the GST/HST rate as the amounts are now: a fee put into the subtotal clears them.
  const live = liveFlags(receipt);
  const flags: LiveFlag[] = [...scan.flags.filter((f) => !AMOUNT_FLAGS.has(f.code) && !live.some((g) => g.code === f.code)), ...pairFlags, ...refundFlags, ...live];
  const marked = new Set(flags.flatMap((f) => FLAG_FIELDS[f.code] ?? []));
  const set = (k: keyof Form) => (v: string) => setForm((f) => ({ ...f, [k]: v }));
  const mark = (k: keyof Form) => (marked.has(k) ? 'Check this' : undefined);
  const pdf = shown.contentType === 'application/pdf';

  // Being read again: its place in the queue (and so what it's paired with) is known once the reading lands, and the
  // form starts over from it then.
  const midRead = kind !== 'confirmed' && (rereading || (together.scanIds.some((id) => byId.get(id)?.status === 'reading' || byId.get(id)?.status === 'queued') && !stuck));

  function confirm() {
    setError(null);
    if (midRead) return;
    if (!target) return setError('Pick which logged receipt this is, or add it as a new one.');
    if (payingFor) {
      onPayFor(payingFor, together.scanIds);
      return onDone();
    }
    if (photoFor) {
      onAddTo(photoFor, together.scanIds);
      return onDone();
    }
    // A receipt of several files is confirmed by its lead, the others linked to it.
    const lead = members ? together.lead : current.id;
    const linked = together.scanIds.filter((id) => id !== lead);
    const result = confirmation({ ...scan, id: lead }, receipt, chosen ?? null, { categoryId: newCategory, businessId: newBusiness || null }, refund ? sale : null, foreign ? moneyOrNull(cad) : null, linked);
    if (typeof result === 'string') return setError(result);
    // A confirmed receipt whose own scan was deleted stays without one, its files all linked: made its own, a card slip
    // it shares would come off the other receipt it paid for.
    const ownless = !!confirmedOn && chosen?.id === confirmedOn.id && !confirmedOn.scanId;
    const entry = ownless ? { ...result.entry, scanId: null, linkedScanIds: together.scanIds.length ? together.scanIds : null } : result.entry;
    store.confirmScan(ownless ? null : lead, chosen?.id ?? null, entry).catch((e: unknown) => setError(e instanceof Error ? e.message : 'That didn’t save.'));
    onDone();
  }

  async function reread() {
    setRereading(true);
    setError(null);
    try {
      // One nothing ever read gets the usual first reading; one read already, a second look from Sonnet.
      await store.scanReceipts([shown.id], stuck && !shown.extracted ? 'auto' : 'sonnet', 'live');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'It couldn’t be read again.');
    } finally {
      setRereading(false);
    }
  }

  async function remove() {
    const ok = await ask({
      title: together.scanIds.length > 1 ? 'Delete this file?' : 'Delete this scan?',
      message: together.scanIds.length > 1 ? 'This file and its reading are deleted. The receipt’s other files stay.' : confirmedOn ? 'The receipt’s file is deleted. The logged receipt keeps what you confirmed, but CRA may ask to see the receipt itself.' : 'The receipt’s file and its reading are deleted.',
      confirmLabel: 'Delete',
      destructive: true,
    });
    if (!ok) return;
    await store.deleteScan(shown.id);
    if (together.scanIds.length > 1) {
      const rest = together.scanIds.filter((id) => id !== shown.id);
      onFileDeleted(shown.id, rest);
      relink(rest);
    } else onDone();
  }

  // A receipt of several files: one tab each, to show it.
  const fileTabs =
    together.scanIds.length > 1 ? (
      <View style={styles.queue} accessibilityRole="tablist" accessibilityLabel="This receipt’s files">
        {together.scanIds.map((id, i) => {
          const r = byId.get(id)?.extracted;
          const on = id === shown.id;
          return (
            <Pressable
              key={id}
              onPress={() => setShownId(id)}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              style={({ hovered }: { hovered?: boolean }) => [styles.queueChip, { borderColor: on ? theme.text : theme.border, backgroundColor: on ? theme.backgroundSelected : hovered ? theme.backgroundElement : theme.surfaceRaised }]}>
              <ThemedText type="small" numberOfLines={1} style={{ maxWidth: 220 }}>
                {i + 1}. {roleOf(together, id, byId)}
              </ThemedText>
              <ThemedText type="small" tabular themeColor="textSecondary">
                {r?.totalCents != null ? receiptMoney(r.totalCents, r.currency) : '—'}
              </ThemedText>
            </Pressable>
          );
        })}
      </View>
    ) : null;

  // Files the pairing didn't put with this one (the other pages, invoices or card slip of the same purchase), and any
  // of its own unlinked here.
  const offers = [
    ...unit.scanIds.filter((id) => !together.scanIds.includes(id)).flatMap((id) => (byId.get(id) ? [combine([byId.get(id)!])] : [])),
    ...linkable.filter((u) => !u.scanIds.some((id) => together.scanIds.includes(id))),
  ];
  const linkSection =
    offers.length || together.notes.length ? (
      <View style={{ gap: Spacing.two }}>
        {together.notes.map((n) => (
          <ThemedText key={n} type="small" themeColor="textSecondary">
            {n}
          </ThemedText>
        ))}
        {offers.length ? (
          <Button size="sm" icon={linking ? undefined : 'add'} label={linking ? 'Done linking' : 'Link another file of this purchase'} onPress={() => setLinking((v) => !v)} />
        ) : null}
        {linking ? (
          <View style={styles.actions}>
            {offers.map((u) => {
              const r = u.scan.extracted;
              const label = [r?.vendorName ?? u.scan.fileName, r?.date, r?.totalCents != null ? receiptMoney(r.totalCents, r.currency) : null, u.scanIds.length > 1 ? `${u.scanIds.length} files` : roleOf(u, u.lead, byId)].filter(Boolean).join(' · ');
              return <Button key={u.lead} size="sm" variant="ghost" icon="add" label={label} accessibilityLabel={`Link ${label}`} onPress={() => relink([...together.scanIds, ...u.scanIds])} />;
            })}
          </View>
        ) : null}
      </View>
    ) : null;

  const image = (
    <View style={[styles.imageBox, { borderColor: theme.border, backgroundColor: theme.backgroundElement }]}>
      {url && !pdf ? (
        <TurnedImage uri={url} rotation={shown.rotation} label={`Receipt: ${shown.fileName}`} />
      ) : (
        <View style={styles.imagePlaceholder}>
          <ThemedText type="small" themeColor="textSecondary">
            {pdf ? 'A PDF receipt.' : url === undefined ? 'Loading the receipt…' : 'The receipt’s image isn’t available.'}
          </ThemedText>
        </View>
      )}
      <View style={styles.imageBar}>
        <ThemedText type="caption" themeColor="textMuted" numberOfLines={1} style={{ flex: 1 }}>
          {shown.fileName}
        </ThemedText>
        {url && !pdf ? (
          <Button size="sm" variant="ghost" icon="rotate" label="Turn" accessibilityLabel="Turn the receipt a quarter turn" onPress={() => void store.turnScan(shown.id, (((shown.rotation + 90) % 360) as 0 | 90 | 180 | 270))} />
        ) : null}
        {together.scanIds.length > 1 ? <Button size="sm" variant="ghost" label="Unlink" accessibilityLabel="Take this file off the receipt" onPress={() => relink(together.scanIds.filter((id) => id !== shown.id))} /> : null}
        {url ? <Button size="sm" variant="ghost" label={pdf ? 'Open PDF' : 'Full size'} onPress={() => void Linking.openURL(url)} /> : null}
      </View>
    </View>
  );

  // A photo that isn't a receipt, or one to take again: say so, and offer what fits.
  const problem = photoProblemOf(current);
  const [replacing, setReplacing] = useState(false);
  async function replace() {
    setReplacing(true);
    setError(null);
    // The new photo is shown as soon as it's up, while it's read: this form goes with the old one.
    let sent = false;
    try {
      await replaceScan(store, current, 'auto', undefined, (id) => {
        sent = true;
        onReplaced(id);
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : 'The new photo couldn’t be sent.';
      if (sent) onReplaceFailed(message);
      else setError(message);
    } finally {
      if (!sent) setReplacing(false);
    }
  }
  // Another photo of a receipt logged already: add it there, or confirm it below as a receipt of its own.
  const photoOf = kind === 'photo' ? pairing.photos.get(current.id) : undefined;
  const photoEntry = photoOf ? entries.find((e) => e.id === photoOf.entryId) : undefined;
  const photoPanel = photoEntry ? (
    <View style={[styles.flags, { borderColor: theme.good }]} accessibilityLiveRegion="polite">
      <ThemedText type="smallBold">{photoOf!.by === 'alike' ? 'Maybe another photo of a receipt you’ve logged' : 'Another photo of a receipt you’ve logged'}</ThemedText>
      <ThemedText type="small">
        {[photoEntry.receipt?.vendorName, photoEntry.receipt?.date ?? entryPeriod(photoEntry), formatMoney(photoEntry.cents), labelOf(photoEntry.categoryId)].filter(Boolean).join(' · ')}
      </ThemedText>
      <ThemedText type="small" themeColor="textSecondary">
        {photoOf!.by === 'time'
          ? `Same vendor, date, total and time printed (${scan.extracted?.time}).`
          : photoOf!.by === 'number'
            ? scan.extracted?.documentNumber
              ? `Same vendor, date, total and receipt number (${scan.extracted.documentNumber}).`
              : `Same vendor, date, total and transaction ID (${scan.extracted?.transactionId}).`
            : 'Same vendor, date and total, but no time or number printed on both to tell it’s the same paper: compare the two photos first. Two sales of the same amount the same day look like this too.'}{' '}
        Add it to that receipt to keep both photos, counted once. If it’s a purchase of its own, confirm it below instead.
      </ThemedText>
      <View style={styles.actions}>
        <Button icon="add" label="Add to that receipt" onPress={onAddPhoto} />
      </View>
    </View>
  ) : null;
  const sonnetRead = scan.model === 'claude-sonnet-5-5';
  const problemPanel =
    problem !== 'none' ? (
      <View style={{ gap: Spacing.three }}>
        <View style={[styles.flags, { borderColor: theme.critical }]} accessibilityLiveRegion="polite">
          <ThemedText type="smallBold">{PHOTO_PROBLEM_TITLES[problem]}</ThemedText>
          {/* What the reading saw: what the photo shows instead, or what was hard to read. */}
          {current.extracted?.confidenceNote ? <ThemedText type="small">{current.extracted.confidenceNote}</ThemedText> : null}
          <ThemedText type="small" themeColor="textSecondary">
            {PHOTO_PROBLEM_ADVICE[problem]}
          </ThemedText>
        </View>
        <InlineError message={error} />
        {midRead || replacing ? (
          <ThemedText type="small" themeColor="textSecondary" accessibilityLiveRegion="polite">
            {replacing ? 'Sending the new photo…' : 'Reading again…'}
          </ThemedText>
        ) : null}
        <View style={styles.actions}>
          {problem === 'not_a_receipt' ? (
            <>
              <Button variant="danger" icon="delete" label="Delete it" onPress={() => void remove()} />
              {canScan && !sonnetRead ? <Button label="It is a receipt: read it again" loading={rereading} disabled={replacing} onPress={() => void reread()} /> : null}
              <Button label="Keep it and type it in" onPress={() => void store.keepScan(current.id)} />
            </>
          ) : (
            <>
              {canScan ? <Button variant="primary" icon="add" label="Replace with a new photo" loading={replacing} disabled={rereading} onPress={() => void replace()} /> : null}
              {canScan && !sonnetRead ? <Button label="Read again with Sonnet" loading={rereading} disabled={replacing} onPress={() => void reread()} /> : null}
              <Button label="Keep it and check what was read" onPress={() => void store.keepScan(current.id)} />
              <Button variant="ghost" icon="delete" label="Delete" onPress={() => void remove()} />
            </>
          )}
        </View>
      </View>
    ) : null;

  const moneyField = (label: string, k: keyof Form) => <TextField label={label} value={form[k]} onChangeText={set(k)} prefix="$" inputMode="decimal" error={mark(k)} style={styles.half} />;

  return (
    <Card>
      <View style={[styles.reviewColumns, isWide && { flexDirection: 'row' }]}>
        <View style={[{ gap: Spacing.two }, isWide && { flexBasis: 0, flexGrow: 1 }]}>
          {fileTabs}
          {image}
        </View>
        <View style={[{ gap: Spacing.three }, isWide && { flexBasis: 0, flexGrow: 1 }]}>
          <View style={styles.toolbar}>
            <Badge label={KIND_LABELS[kind]} status={kind === 'failed' || kind === 'problem' ? 'critical' : kind === 'paired' && !flags.length ? 'good' : kind === 'confirmed' ? 'good' : 'warning'} />
            {scan.extracted ? (
              <ThemedText type="caption" themeColor="textMuted" tabular>
                {MODEL_LABELS[scan.model ?? ''] ?? scan.model} · {scan.extracted.confidence} confidence · {formatMicros(scan.costMicros)}
              </ThemedText>
            ) : null}
          </View>
          {scan.error ? <InlineError message={scan.error} /> : null}
          {kind === 'problem' ? (
            problemPanel
          ) : (
          <>
          {photoPanel}
          {flags.length ? (
            <View style={[styles.flags, { borderColor: theme.warning }]} accessibilityLiveRegion="polite">
              {flags.map((f, i) => (
                <View key={`${f.code}-${i}`} style={styles.flagLine}>
                  <ThemedText type="small" style={{ flexShrink: 1 }}>
                    • {f.message}
                  </ThemedText>
                  {f.code === 'date_ambiguous' && f.date && form.date !== f.date ? <Button size="sm" label={`Use ${f.date}`} onPress={() => set('date')(f.date!)} /> : null}
                  {f.addToSubtotal ? (
                    <Button size="sm" label={`Add ${receiptMoney(f.addToSubtotal, receipt.currency)} to the subtotal`} onPress={() => set('subtotal')(centsText(Math.abs(receipt.subtotalCents ?? 0) + f.addToSubtotal!))} />
                  ) : null}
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
                ...[...paidSets.map((t) => t.entryIds), ...(payingFor && !paidSets.some((t) => t.entryIds.join(',') === payingFor.join(',')) ? [payingFor] : [])].map((ids) => ({
                  value: TOGETHER + ids.join(','),
                  label: `Paid together: ${payingLabel(ids)}`,
                })),
                ...photoTargets.map((id) => {
                  const e = entries.find((x) => x.id === id)!;
                  return { value: PHOTO_OF + id, label: `Another photo of: ${[e.receipt?.vendorName, e.receipt?.date ?? entryPeriod(e), formatMoney(e.cents), labelOf(e.categoryId)].filter(Boolean).join(' · ')}` };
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
          {linkSection}
          {formless ? (
            <ThemedText type="small" themeColor="textSecondary">
              {photoFor
                ? 'Another photo of that receipt: added to it as one of its files, counted once. Anything its receipt is missing that this photo shows (its GST/HST number, say) is filled in; nothing it has is changed.'
                : slipOnly
                ? `The card slip of ${payingLabel(slipEntries.map((e) => e.id))}. What it paid for is confirmed from each one’s own receipt.`
                : `One payment for ${payingFor!.length} logged receipts: ${payingFor!.length > 1 ? 'its files go' : 'it goes'} on each of them as the card slip, and each keeps its own amount. Confirm each one’s own receipt (the invoice) as usual.`}
            </ThemedText>
          ) : (
          <>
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
              {moneyField('Store money, gift card', 'redeemed')}
              {moneyField(refund ? 'Total refunded' : 'Total paid', 'total')}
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
          </>
          )}

          <InlineError message={error} />
          {midRead ? (
            <ThemedText type="small" themeColor="textSecondary" accessibilityLiveRegion="polite">
              Reading again… Confirm once the new reading is in.
            </ThemedText>
          ) : null}
          <View style={styles.actions}>
            {slipOnly ? null : <Button variant="primary" icon="check" label={kind === 'confirmed' ? 'Save changes' : 'Confirm'} disabled={midRead} onPress={confirm} />}
            {slipOnly ? (
              <Button label="Take it off them" onPress={() => void store.unconfirmScan(current.id).then(onDone)} />
            ) : kind === 'confirmed' ? (
              <Button label="Unpair" onPress={() => void store.unconfirmScan(scan.id, confirmedOn?.id).then(onDone)} />
            ) : null}
            {canScan && (stuck || (scan.model !== 'claude-sonnet-5-5' && scan.status !== 'reading' && scan.status !== 'queued')) ? (
              <Button label={stuck && !scan.extracted ? 'Read it now' : 'Read again with Sonnet'} loading={rereading} onPress={() => void reread()} />
            ) : null}
            <Button variant="ghost" icon="delete" label="Delete scan" onPress={() => void remove()} />
          </View>
          </>
          )}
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
  /** Opens a scan in Review: with entryId, that logged receipt picked for it (a suggestion). */
  onOpenScan: (scanId: string, entryId?: string) => void;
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
        if (r.status !== 'confirmed') continue;
        for (const id of r.scanIds) {
          const url = await store.scanUrl(id);
          if (url) images.set(id, { url, pdf: byId.get(id)?.contentType === 'application/pdf', rotation: byId.get(id)?.rotation ?? 0 });
        }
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
          {totals.receipts.redeemedCents ? <Total label="Paid in store money or gift cards" cents={totals.receipts.redeemedCents} /> : null}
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
            const suggested = r.status === 'no_receipt' ? (pairing.suggestions.get(r.entry.id) ?? []) : [];
            const badge = <Badge label={STATUS_LABELS[r.status]} status={r.status === 'confirmed' ? 'good' : r.status === 'needs_review' ? 'warning' : 'info'} />;
            return (
              <View key={r.entry.id}>
                {i > 0 ? <Divider /> : null}
                <Pressable
                  disabled={!r.scanId}
                  onPress={() => r.scanId && onOpenScan(r.scanId, r.status === 'confirmed' ? r.entry.id : undefined)}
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
                {suggested.length ? (
                  // Nothing paired with it, but scans waiting say what may have been logged instead of their total.
                  <View style={styles.suggestions}>
                    <ThemedText type="caption" themeColor="textMuted">
                      You logged {formatMoney(r.entry.cents)}. Could it be:
                    </ThemedText>
                    {suggested.map((sg) => {
                      const u = pairing.units.get(sg.lead);
                      const x = u?.scan.extracted;
                      const label = [x?.vendorName ?? u?.scan.fileName ?? 'A scan', x?.date, x?.totalCents != null ? receiptMoney(x.totalCents, x.currency) : null, u && u.scanIds.length > 1 ? `${u.scanIds.length} files` : null].filter(Boolean).join(' · ');
                      return (
                        <View key={sg.lead} style={styles.suggestion}>
                          <Button size="sm" variant="ghost" icon="receipt" label={label} accessibilityLabel={`Check ${label} in Review`} onPress={() => onOpenScan(sg.lead, r.entry.id)} />
                          <ThemedText type="caption" themeColor="textMuted" style={{ flexShrink: 1 }}>
                            {formatMoney(r.entry.cents)} is {sg.why}
                          </ThemedText>
                        </View>
                      );
                    })}
                  </View>
                ) : null}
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
  suggestions: { gap: 2, paddingHorizontal: Spacing.three, paddingBottom: Spacing.two },
  suggestion: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: Spacing.two },
});
