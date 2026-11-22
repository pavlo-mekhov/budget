import * as DocumentPicker from 'expo-document-picker';
import { router, useFocusEffect, useLocalSearchParams, useNavigation } from 'expo-router';
import type { NavigationProp } from 'expo-router/react-navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';

import { useConfirm } from '@/components/confirm';
import { AccountEditor, groupColor } from '@/components/finance';
import { ThemedText } from '@/components/themed-text';
import { useUndo } from '@/components/undo-toast';
import { Badge, Button, Card, ChipGroup, Divider, InlineError, Screen } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { runningAccountJob, startAccountJob, useFinance, useImports, useOwnNames, useRulesOf } from '@/data/finance';
import { discardSharedReceipt, keepSharedReceipt, takeSharedFiles, useSharedReceipt, type SharedFile } from '@/data/pwa';
import { autoTransfersAfterImport, type AutoTransferResult } from '@/data/transfer-actions';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useTheme } from '@/hooks/use-theme';
import {
  applyMapping,
  buildTransactions,
  chooseMapping,
  columnLabels,
  declinedRowIds,
  detectInvertAmounts,
  findRemappedRows,
  importSignature,
  type CsvMapping,
  type ParsedCsv,
} from '@/lib/csv';
import { anchorPatch, storedBalanceCents } from '@/lib/balances';
import { businessOf, rulesFor, toBusinessCategories, toPersonalCategories } from '@/lib/business';
import { detectDateFormat, formatDay, type DateFormat } from '@/lib/dates';
import { accountChange, crossFormatLookupDates, findCrossFormatRows } from '@/lib/imports';
import { accountEditable, filingBusiness, namesFor, rowEditable } from '@/lib/members';
import { formatMoney } from '@/lib/money';
import { buildPdfTransactions, looksLikePdf, NeoStatementError, parseNeoStatement, statementBalanceDate, type NeoStatement } from '@/lib/neo-pdf';
import { accountFor, accountLast4, buildOfxTransactions, decodeBankFile, looksLikeOfx, lossyUtf8Text, parseOfx, rekeyReusedFitIds, type OfxStatement } from '@/lib/ofx';
import { readPdfText } from '@/lib/pdf-text';
import { pickSharedFile, receiptTypeOf } from '@/lib/pwa';
import { MAX_TRANSFER_DAYS } from '@/lib/transfers';
import { importProfileFits, type BalanceAnchor, type ImportBatch, type Transaction } from '@/lib/types';

const MAX_BYTES = 5 * 1024 * 1024;
const HISTORY_SHOWN = 5;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export default function ImportScreen() {
  const params = useLocalSearchParams<{ account?: string; shared?: string }>();
  const navigation = useNavigation<NavigationProp<{ import: { account?: string; shared?: string } }>>();
  const theme = useTheme();
  const { isCompact } = useBreakpoint();
  const { accounts: allAccounts, accountsById, categories: allCategories, categoriesOf, categoriesById, store, businesses, roleOf, shared } = useFinance();
  // Not a business's shared with the user as its accountant: they read its money, and import none (firestore.rules).
  const accounts = useMemo(() => allAccounts.filter((a) => accountEditable(a, roleOf)), [allAccounts, roleOf]);
  const rulesOf = useRulesOf();
  const profileNames = useOwnNames();
  const imports = useImports();
  const [confirmDialog, confirm] = useConfirm();
  const undo = useUndo();
  const [selectedAccountId, setAccountId] = useState<string | null>(params.account ?? accounts[0]?.id ?? null);
  const [creatingAccount, setCreatingAccount] = useState(false);
  const [fileName, setFileName] = useState<string | null>(null);
  const [parsed, setParsed] = useState<ParsedCsv | null>(null);
  // A CSV that isn't valid UTF-8, read as it was before files were read as Windows-1252: its rows keep their IDs.
  const [lossy, setLossy] = useState<ParsedCsv | null>(null);
  const [mapping, setMapping] = useState<CsvMapping | null>(null);
  // Set while the mapping is as chooseMapping left it: `from` is the account whose saved settings it used.
  const [guess, setGuess] = useState<{ from: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  // An OFX/QFX/QBO file instead of a CSV: its statements, the one shown, and "Flip signs".
  const [ofx, setOfx] = useState<{ statements: OfxStatement[]; index: number; invert: boolean } | null>(null);
  // A Neo PDF statement, read and checked.
  const [neo, setNeo] = useState<NeoStatement | null>(null);
  // The account the file's account number picked, to say so.
  const [autoPicked, setAutoPicked] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  // loadFile reads the file after awaiting the picker, so its `importing` can be stale by then.
  const importingRef = useRef(false);
  const [result, setResult] = useState<{
    added: number;
    skipped: number;
    remapped: number;
    crossFormat: number;
    rekeyed: number;
    importId: string | null;
    /** What the account's auto-transfers did to the rows added ("Do this every time"). */
    auto: AutoTransferResult;
  } | null>(null);
  const [undoing, setUndoing] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [showAllHistory, setShowAllHistory] = useState(false);

  // Tabs stay mounted, so the selection can outlive its account (deleted on the Accounts tab) or predate the accounts loading.
  const accountId = selectedAccountId && accounts.some((a) => a.id === selectedAccountId) ? selectedAccountId : (accounts[0]?.id ?? null);
  const account = accountId ? accountsById.get(accountId) : undefined;
  // Whose own-name e-Transfers count as transfers: the owner's, on a business's account shared with the user.
  const ownNames = useMemo(() => namesFor(account, businesses, profileNames), [account, businesses, profileNames]);
  // Whose categories and learned rules file its rows: on a business's account shared with the user, its owner's;
  // otherwise the user's own (filingBusiness). Never the other person's.
  const filing = filingBusiness(null, account, roleOf);
  const categories = useMemo(() => categoriesOf(filing), [categoriesOf, filing]);
  const rules = useMemo(() => rulesOf(filing), [rulesOf, filing]);
  // When the account shown is deleted, its file and result mustn't carry over to the account shown instead.
  // Track the one shown, not the selection, which can be unset or stale while the first account shows.
  // The account shown is always listed (a new account shows only once it is), so one that's no longer listed was deleted.
  const [prevAccountId, setPrevAccountId] = useState(accountId);
  if (prevAccountId !== accountId) {
    setPrevAccountId(accountId);
    if (prevAccountId && !accountsById.has(prevAccountId)) reset();
  }

  // The chips, "New account" and the Accounts tab's "Import" link all pick the account through here.
  function selectAccount(id: string, type = accountsById.get(id)?.type) {
    // Not mid-import: its result would then land on an account it didn't import into.
    if (importing) return;
    setAccountId(id);
    if (id === accountId) return;
    setShowAllHistory(false);
    setHistoryError(null);
    setAutoPicked(null);
    // An imported file is final: its IDs include the account, so importing it again elsewhere would duplicate it.
    if (result) reset();
    else if (parsed && guess) {
      // Untouched: choose again, as the new account may have saved settings of its own.
      const chosen = chooseMapping(parsed, accountsById.get(id) ?? { id, type }, accounts);
      setMapping(chosen.mapping);
      setGuess({ from: chosen.from });
    }
    // Re-guess "Flip signs" for the new account, so a credit card's positive purchases get flipped.
    // The rest stays as the user set it (a date format they fixed, say).
    else if (parsed && mapping) setMapping({ ...mapping, invertAmounts: detectInvertAmounts(parsed, mapping, type) });
  }

  // "Import" on an account row deep-links here; follow it even if this tab is already open.
  const [seenAccountParam, setSeenAccountParam] = useState(params.account);
  if (seenAccountParam !== params.account) {
    setSeenAccountParam(params.account);
    if (params.account && accountsById.has(params.account)) selectAccount(params.account);
  }
  // Clear it once read, so a repeat link to the same account (after picking another chip) still counts as a change.
  useEffect(() => {
    if (params.account) navigation.setParams({ account: undefined });
  }, [params.account, navigation]);

  async function pickFile() {
    if (!account) return;
    setError(null);
    const res = await DocumentPicker.getDocumentAsync({
      type: [
        'text/csv',
        'text/comma-separated-values',
        'application/vnd.ms-excel',
        'text/plain',
        '.csv',
        'application/x-ofx',
        'application/vnd.intu.qfx',
        'application/vnd.intu.qbo',
        '.ofx',
        '.qfx',
        '.qbo',
        'application/pdf',
        '.pdf',
      ],
      // Without the copy Android returns a content:// URI, which fetch can't read (file:// works on iOS and Android).
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (res.canceled) return;
    const asset = res.assets[0];
    await loadFile(asset.name, asset.size, () => (asset.file ? asset.file.arrayBuffer() : fetch(asset.uri).then((r) => r.arrayBuffer())));
  }

  // The picker and a file dropped on the screen (web) both land here.
  async function loadFile(name: string, size: number | undefined, read: () => Promise<ArrayBuffer>) {
    if (!account || importingRef.current) return;
    setError(null);
    if (size && size > MAX_BYTES) return setError('That file is over 5 MB. Export a shorter date range.');
    try {
      // Bytes, not .text(): that's always UTF-8, and many bank files are Windows-1252.
      const bytes = await read();
      if (looksLikePdf(bytes)) {
        const statement = parseNeoStatement(await readPdfText(bytes));
        if (importingRef.current) return;
        setResult(null);
        setFileName(name);
        setParsed(null);
        setLossy(null);
        setMapping(null);
        setGuess(null);
        setOfx(null);
        setAutoPicked(null);
        setNeo(statement);
        return;
      }
      const text = decodeBankFile(bytes);
      if (importingRef.current) return; // Import was tapped mid-read: leave the file it's importing on screen.
      if (looksLikeOfx(text)) {
        const statements = parseOfx(text);
        // Several accounts in one download: start with the one shown, if the file has it.
        const index = Math.max(0, statements.findIndex((s) => account.accountNumberLast4 && accountLast4(s.accountId) === account.accountNumberLast4));
        const picked = accountFor(statements[index], accounts);
        // Only now: cancelling the picker (or a bad file) must not unlock the file that was just imported.
        setResult(null);
        setFileName(name);
        setParsed(null);
        setLossy(null);
        setMapping(null);
        setGuess(null);
        setNeo(null);
        setOfx({ statements, index, invert: false });
        if (picked && picked !== account.id) {
          setAccountId(picked);
          setShowAllHistory(false);
          setHistoryError(null);
        }
        setAutoPicked(picked);
        return;
      }
      const { parseCsvText } = await import('@/lib/csv-text');
      const p = parseCsvText(text);
      if (p.rows.length === 0) return setError('That file is empty.');
      if (p.columnCount < 2) return setError('That doesn’t look like a CSV or OFX file with transactions. Check the export format.');
      setResult(null);
      setFileName(name);
      setOfx(null);
      setNeo(null);
      setAutoPicked(null);
      setParsed(p);
      const lossyText = lossyUtf8Text(bytes);
      setLossy(lossyText == null ? null : parseCsvText(lossyText));
      const chosen = chooseMapping(p, account, accounts);
      setMapping(chosen.mapping);
      setGuess({ from: chosen.from });
    } catch (e) {
      // A statement that doesn't add up names the row, as printed, so it can be checked against the PDF.
      if (e instanceof NeoStatementError) setError(`${e.message}${e.row ? ` Row: “${e.row}”` : ''}`);
      else setError(e instanceof Error ? `Couldn’t read the file: ${e.message}` : 'Couldn’t read the file.');
    }
  }

  // Web: drop a file anywhere on this screen. Only while it's the tab shown, as tabs stay mounted.
  const onDrop = useRef<(file: File) => void>(() => {});
  useEffect(() => {
    onDrop.current = (file) => {
      if (!account) return setError('Add an account first.');
      if (importing) return;
      void loadFile(file.name, file.size, () => file.arrayBuffer());
    };
  });
  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== 'web' || typeof window === 'undefined') return;
      const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');
      const over = (e: DragEvent) => {
        if (!hasFiles(e)) return;
        e.preventDefault(); // Otherwise the browser opens the file instead.
        setDragging(true);
      };
      const leave = (e: DragEvent) => {
        if (!e.relatedTarget) setDragging(false);
      };
      const drop = (e: DragEvent) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        setDragging(false);
        const file = e.dataTransfer?.files[0];
        if (file) onDrop.current(file);
      };
      window.addEventListener('dragover', over);
      window.addEventListener('dragleave', leave);
      window.addEventListener('drop', drop);
      return () => {
        window.removeEventListener('dragover', over);
        window.removeEventListener('dragleave', leave);
        window.removeEventListener('drop', drop);
        setDragging(false);
      };
    }, [])
  );

  // Web (Android): files shared to the app arrive here as /import?shared=1 (see public/sw.js). A statement
  // goes through the same path as a picked file; an image waits as a receipt for its transaction; a PDF
  // could be either (a Neo statement or a receipt), so the user says which.
  const sharedReceipt = useSharedReceipt();
  const [shareNote, setShareNote] = useState<string | null>(null);
  const [sharedPdf, setSharedPdf] = useState<SharedFile | null>(null);
  const [canReadReceipts, setCanReadReceipts] = useState<boolean | null>(null);
  useEffect(() => {
    if (!sharedReceipt) return;
    let live = true;
    store.canReadReceipts().then(
      (can) => live && setCanReadReceipts(can),
      () => live && setCanReadReceipts(false)
    );
    return () => {
      live = false;
    };
  }, [store, sharedReceipt]);

  function openSharedStatement(file: SharedFile) {
    setSharedPdf(null);
    if (!account) return setError('Add an account first, then share the file again.');
    void loadFile(file.name, file.size, () => file.blob.arrayBuffer());
  }

  async function keepAsReceipt(file: SharedFile) {
    setSharedPdf(null);
    // Kept under a real type: a phone's application/octet-stream would be opened as an image, then refused.
    const type = receiptTypeOf(file);
    if (!type) return setShareNote(`${file.name} isn’t an image or PDF, so it can’t be read as a receipt.`);
    await keepSharedReceipt({ ...file, type }).catch(() => setShareNote('The receipt couldn’t be kept. Share it again.'));
  }

  async function receiveShared(flag: string) {
    setShareNote(null);
    setSharedPdf(null);
    if (flag === 'error') return setShareNote('The shared file couldn’t be received. Share it again, or choose it below.');
    let files: SharedFile[];
    try {
      files = await takeSharedFiles();
    } catch {
      return setShareNote('The shared file couldn’t be opened. Share it again, or choose it below.');
    }
    // Already picked up (the page was reloaded, say).
    if (!files.length) {
      if (flag === 'none') setShareNote('No file came with the share. Share the file itself, not a link to it.');
      return;
    }
    const { file, kind, extra, unsupported } = pickSharedFile(files);
    const notes: string[] = [];
    if (unsupported.length) {
      notes.push(`${unsupported.join(', ')} can’t be used here. Share a CSV, OFX, QFX or QBO download, a Neo PDF statement, or a receipt photo or PDF.`);
    }
    if (file && extra) notes.push(`Only ${file.name} was opened: share the other ${plural(extra, 'file')} one at a time.`);
    setShareNote(notes.join(' ') || null);
    if (!file) return;
    if (kind === 'statement') openSharedStatement(file);
    else if (kind === 'image') await keepAsReceipt(file);
    else setSharedPdf(file);
  }

  const onShared = useRef<(flag: string) => void>(() => {});
  useEffect(() => {
    onShared.current = (flag) => void receiveShared(flag);
  });
  useEffect(() => {
    if (!params.shared) return;
    const flag = params.shared;
    // Cleared once read, so the next share (or a reload) isn't mistaken for this one.
    navigation.setParams({ shared: undefined });
    onShared.current(flag);
  }, [params.shared, navigation]);

  function reset() {
    setFileName(null);
    setParsed(null);
    setLossy(null);
    setMapping(null);
    setGuess(null);
    setOfx(null);
    setNeo(null);
    setAutoPicked(null);
    setResult(null);
    setError(null);
  }

  const signature = useMemo(() => (parsed ? importSignature(parsed) : null), [parsed]);
  const labels = useMemo(() => (parsed && mapping ? columnLabels(parsed, mapping.hasHeader) : []), [parsed, mapping]);
  const mapped = useMemo(() => (parsed && mapping ? applyMapping(parsed, mapping) : []), [parsed, mapping]);
  const lossyMapped = useMemo(() => (lossy && mapping ? applyMapping(lossy, mapping) : null), [lossy, mapping]);
  const validCategoryIds = useMemo(() => new Set(categories.map((c) => c.id)), [categories]);
  const statement = ofx ? ofx.statements[ofx.index] : null;
  // A business account's rows are filed by the rules learned from a business's money, a personal one's by
  // the personal rules: the same merchant can be a client lunch on one side and a coffee on the other.
  const forBusiness = !!account && businessOf({ accountId: account.id }, accountsById, businesses) !== null;
  const sideRules = useMemo(() => rulesFor(forBusiness ? 'business' : 'personal', rules, categoriesById), [forBusiness, rules, categoriesById]);
  const fromOfx = useMemo(
    () => (statement && ofx && accountId ? buildOfxTransactions(statement, accountId, sideRules, validCategoryIds, ofx.invert, ownNames) : null),
    [statement, ofx, accountId, sideRules, validCategoryIds, ownNames]
  );
  const fromPdf = useMemo(
    () => (neo && accountId ? buildPdfTransactions(neo, accountId, sideRules, validCategoryIds, ownNames) : null),
    [neo, accountId, sideRules, validCategoryIds, ownNames]
  );
  const fromCsv = useMemo(
    () => (accountId && !fromOfx && !fromPdf ? buildTransactions(mapped, accountId, sideRules, validCategoryIds, lossyMapped, ownNames) : []),
    [mapped, accountId, sideRules, validCategoryIds, fromOfx, fromPdf, lossyMapped, ownNames]
  );
  // The IDs the file's declined rows got when they were imported, before declined rows were skipped.
  const declinedIds = useMemo(
    () => (accountId && !fromOfx && !fromPdf ? declinedRowIds(mapped, accountId, lossyMapped) : []),
    [mapped, accountId, lossyMapped, fromOfx, fromPdf]
  );
  // Those still in the account, to list for deleting. Read again on coming back, so the ones deleted since drop off.
  // Only the latest read lands: an older one (another file, or before a delete) is stale.
  const [declinedStored, setDeclinedStored] = useState<Transaction[]>([]);
  const declinedRead = useRef(0);
  const readDeclined = useCallback(() => {
    const seq = ++declinedRead.current;
    if (!declinedIds.length) return setDeclinedStored([]);
    store.getTransactionsById(declinedIds.map((d) => d.id)).then(
      (rows) => seq === declinedRead.current && setDeclinedStored(rows.filter((t) => t.accountId === accountId && t.source === 'csv')),
      () => seq === declinedRead.current && setDeclinedStored([])
    );
  }, [declinedIds, store, accountId]);
  useFocusEffect(readDeclined);
  // Undo and a failed delete read the list for the file shown then, which may not be the one Delete was tapped for.
  const readDeclinedLatest = useRef(readDeclined);
  useEffect(() => {
    readDeclinedLatest.current = readDeclined;
  });
  // Identical to a charge that went through, so the stored row may be that charge (declinedRowIds).
  const declinedLikeCharged = useMemo(() => new Set(declinedIds.filter((d) => d.matchesCharge).map((d) => d.id)), [declinedIds]);
  // Deleted here in one go: the ones with nothing else hanging off them. A receipt would be deleted with its row,
  // and a transfer link or splits need the editor's handling, so those are left for Transactions.
  const canDeleteDeclined = (t: Transaction) =>
    !declinedLikeCharged.has(t.id) && !t.receiptId && !t.transferId && !t.splits?.length && rowEditable(t, accountsById, roleOf);
  const declinedDeletable = declinedStored.filter(canDeleteDeclined);
  const declinedLikeChargedCount = declinedStored.filter((t) => declinedLikeCharged.has(t.id)).length;
  const declinedOtherKept = declinedStored.length - declinedDeletable.length - declinedLikeChargedCount;
  const [deletingDeclined, setDeletingDeclined] = useState(false);
  const [declinedError, setDeclinedError] = useState<string | null>(null);
  async function deleteDeclined() {
    if (!declinedDeletable.length || !accountId || deletingDeclined) return;
    const running = runningAccountJob(accountId);
    if (running) return setDeclinedError(`${running === 'delete' ? 'This account is being deleted' : 'An import or undo in this account is still running'}. Try again once it finishes.`);
    setDeclinedError(null);
    setDeletingDeclined(true);
    try {
      // Read again first, as the editor's delete does: a receipt or link added since, or an edit on another
      // device, keeps the row here, and Undo puts back the latest copy.
      const fresh = await store.getTransactionsById(declinedDeletable.map((t) => t.id));
      const rows = fresh.filter((t) => t.accountId === accountId && t.source === 'csv' && canDeleteDeclined(t));
      for (const t of rows) await store.deleteTransaction(t.id);
      const gone = new Set(rows.map((t) => t.id));
      declinedRead.current++;
      setDeclinedStored((s) => s.filter((t) => !gone.has(t.id)));
      // Some changed since the list was read: show them as they are now.
      if (rows.length < declinedDeletable.length) readDeclinedLatest.current();
      if (!rows.length) return;
      undo({
        message: `Deleted ${plural(rows.length, 'declined charge')}`,
        undo: async () => {
          for (const t of rows) await store.restoreTransaction(t);
          readDeclinedLatest.current();
        },
      });
    } catch (e) {
      setDeclinedError(e instanceof Error ? e.message : 'Couldn’t delete them.');
      readDeclinedLatest.current();
    } finally {
      setDeletingDeclined(false);
    }
  }
  const built = fromOfx ? fromOfx.transactions : (fromPdf ?? fromCsv);
  // A business account's rows go on its T2125 lines: dining becomes meals, groceries is left to decide. A
  // personal account's keep off them (a safety net: neither its rules nor the built-in keywords pick one).
  const ready = useMemo(() => (forBusiness ? toBusinessCategories : toPersonalCategories)(built, categories), [forBusiness, built, categories]);
  const errors = fromOfx ? fromOfx.errors.map((e) => ({ rowIndex: e.index, error: e.error })) : fromPdf ? [] : mapped.filter((r) => r.error);
  const loaded = !!(fromOfx || fromPdf || (parsed && mapping));
  // The statement's balance as the account stores it, and what saving it would change.
  const anchor: BalanceAnchor | null =
    statement?.ledgerBalance && account && ofx
      ? { cents: storedBalanceCents(statement.ledgerBalance.cents, account.type, ofx.invert), date: statement.ledgerBalance.date, source: 'ofx' }
      : neo && account
        ? { cents: storedBalanceCents(neo.closingCents, account.type, false), date: statementBalanceDate(neo), source: 'pdf' }
        : null;
  const last4 = statement ? accountLast4(statement.accountId) : null;
  const ambiguousDates = useMemo(() => {
    if (!parsed || !mapping) return false;
    const rows = mapping.hasHeader ? parsed.rows.slice(1) : parsed.rows;
    return detectDateFormat(rows.map((r) => r[mapping.dateColumn] ?? '')).ambiguous;
  }, [parsed, mapping]);

  // Locked once imported: IDs hash the signed amount, date and description, so a different mapping
  // gives every row a new ID. A new file (or "Import another file") starts over, and runImport then
  // skips rows that look imported before with other settings.
  const locked = !!result;
  // Mid-import too: runImport has taken its rows, and its result locks whatever is on screen when it ends.
  const frozen = locked || importing;
  const update = (patch: Partial<CsvMapping>) => {
    if (frozen) return;
    setMapping((m) => (m ? { ...m, ...patch } : m));
    setGuess(null);
  };

  async function runImport() {
    if (!ready.length || !accountId || !account || (!fromOfx && !fromPdf && (!mapping || !signature))) return;
    const running = runningAccountJob(accountId);
    if (running) return setError(`${running === 'delete' ? 'This account is being deleted' : 'An import into this account is being undone'}, so nothing was imported.`);
    const done = startAccountJob(accountId, 'import');
    importingRef.current = true;
    setImporting(true);
    setError(null);
    try {
      // The neighbouring days too: the other side of a transfer added here can be a few days off its statement row.
      // And for OFX, the rows already under the file's IDs, whatever their date: a FITID the bank used before
      // for another transaction gets the row's date and amount in its ID, rather than the row being dropped.
      const [stored, sameIds] = await Promise.all([
        store.getTransactionsOn(crossFormatLookupDates(ready)),
        fromOfx ? store.getTransactionsById([...ready.map((t) => t.id), ...fromOfx.reuseIds.values()]) : [],
      ]);
      const reused = fromOfx ? rekeyReusedFitIds(ready, fromOfx.reuseIds, sameIds) : null;
      const rows = reused?.transactions ?? ready;
      // Only CSV rows move with column settings; OFX IDs come from the bank, PDF ones from the printed rows.
      const remapped = fromOfx || fromPdf ? new Set<string>() : findRemappedRows(rows, stored);
      const { twins: crossFormat, statementRows: found } = findCrossFormatRows(rows.filter((t) => !remapped.has(t.id)), stored);
      // Marked only on sides the user may change (rowEditable): the store refuses a mark on one its owner filed to
      // another of their businesses, and the import with it. Still that statement row's twin, just left unmarked.
      const statementRows = new Map([...found].filter(([id]) => stored.some((s) => s.id === id && rowEditable(s, accountsById, roleOf))));
      // The number picks this account for the next file; the balance is the statement's.
      const patch = fromOfx
        ? { ...(last4 && { accountNumberLast4: last4 }), ...(anchor && anchorPatch(account, anchor)) }
        : fromPdf
          ? { ...(anchor && anchorPatch(account, anchor)) }
          : null;
      // Kept on the import's record, so undoing it puts the account back as well.
      const change = patch && accountChange(account, patch);
      const imported = rows.filter((t) => !remapped.has(t.id) && !crossFormat.has(t.id));
      const added = await store.addTransactions(
        imported,
        {
          accountId,
          format: fromOfx ? 'ofx' : fromPdf ? 'pdf' : 'csv',
          fileName: fileName ?? '',
          ...(change && { accountChange: change }),
          // Kept per import, so each statement can be checked against the one before (reconcile.ts): a PDF's
          // opening balance against the previous statement's closing one.
          ...(anchor && {
            statementBalance: {
              cents: anchor.cents,
              date: anchor.date,
              ...(anchor.source === 'pdf' && neo && { openingCents: storedBalanceCents(neo.openingCents, account.type, false) }),
            },
          }),
          // The marks saved below, so undoing this import clears them and the sides can pair with the right file.
          ...(statementRows.size > 0 && { statementRows: Object.fromEntries(statementRows) }),
        }
      );
      // Each added side a row was skipped for is that row now, so the next statement's rows don't pair with it too.
      await Promise.all([...statementRows].map(([id, rowId]) => store.updateTransaction(id, { statementRowId: rowId })));
      if (patch) {
        if (Object.keys(patch).length) await store.updateAccount(accountId, patch);
      } else if (mapping && signature && importProfileFits({ signature, mapping })) {
        // The next file of this layout starts from these settings (unless its header is too long to keep).
        await store.updateAccount(accountId, { importProfile: { signature, mapping } });
      }
      // "Do this every time": the transfers it added that fall under the account's auto-transfers get their other side,
      // as the Transfers review's "Add the other side" would. Once the import is stored: a failure here is said as
      // such, and leaves those rows for the review.
      let auto: AutoTransferResult;
      try {
        auto = await autoTransfersAfterImport(store, accountId, added.importId, imported, { accountsById, categories: allCategories, businesses, roleOf, shared });
      } catch (e) {
        auto = { linked: 0, failed: 1, error: e instanceof Error ? e.message : 'Couldn’t add the other sides.' };
      }
      setResult({
        ...added,
        remapped: remapped.size,
        crossFormat: crossFormat.size,
        rekeyed: [...(reused?.rekeyed ?? [])].filter((id) => !crossFormat.has(id)).length,
        auto,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Import failed.');
    } finally {
      done();
      importingRef.current = false;
      setImporting(false);
    }
  }

  const columnOptions = labels.map((label, i) => {
    const sample = parsed?.rows[mapping?.hasHeader ? 1 : 0]?.[i] ?? '';
    const short = sample.length > 16 ? `${sample.slice(0, 16)}…` : sample;
    return { value: i, label: mapping?.hasHeader ? label : `${label}${short ? ` (${short})` : ''}` };
  });

  async function undoImport(batch: ImportBatch) {
    const accountName = accountsById.get(batch.accountId)?.name ?? 'the account';
    const ok = await confirm({
      title: 'Undo this import?',
      message:
        `This deletes the ${plural(batch.count, 'transaction')} that ${batch.fileName} added to ${accountName}, including any you’ve ` +
        'edited since (category, notes, date or amount), and any receipts attached to them. Transactions that were already there before this import stay. ' +
        'Any other sides it added to your other accounts by itself (“Do this every time”) go too, unless a statement has since been found to have one. ' +
        (batch.accountChange ? `It also puts back the balance or account number it changed on ${accountName}, unless they’ve changed since. ` : '') +
        'This can’t be undone.',
      confirmLabel: `Delete ${plural(batch.count, 'transaction')}`,
      destructive: true,
    });
    if (!ok) return;
    const running = runningAccountJob(batch.accountId);
    if (running) {
      return setHistoryError(
        running === 'delete'
          ? `${accountName} is being deleted.`
          : `An ${running === 'import' ? 'import into' : 'undo in'} ${accountName} is still running. Try again once it finishes.`
      );
    }
    setHistoryError(null);
    const done = startAccountJob(batch.accountId, 'undo');
    setUndoing(batch.id);
    try {
      await store.undoImport(batch.id);
      // The file on screen was the one undone: unlock it, so its settings can be fixed and it can be imported again.
      setResult((r) => (r?.importId === batch.id ? null : r));
    } catch (e) {
      setHistoryError(e instanceof Error ? e.message : 'Could not undo the import.');
    } finally {
      done();
      setUndoing(null);
    }
  }

  const history = (imports ?? []).filter((b) => b.accountId === accountId);
  const savedFrom = guess?.from ? (guess.from === accountId ? 'this account' : (accountsById.get(guess.from)?.name ?? 'another account')) : null;

  const dateRange = ready.length ? [ready.reduce((a, t) => (t.date < a ? t.date : a), ready[0].date), ready.reduce((a, t) => (t.date > a ? t.date : a), ready[0].date)] : null;

  // A statement's balance, and whether importing changes the account's.
  const anchorLine =
    anchor && account ? (
      <ThemedText type="small" themeColor="textSecondary">
        {account.type === 'credit' || account.type === 'loan'
          ? `${anchor.cents < 0 ? 'In credit' : 'Owing'} ${formatMoney(Math.abs(anchor.cents), { currency: account.currency })}`
          : `Balance ${formatMoney(anchor.cents, { currency: account.currency })}`}{' '}
        on {formatDay(anchor.date)}
        {locked ? '.' : anchorPatch(account, anchor)?.balanceCents != null ? `. Importing updates ${account.name}’s balance to this.` : `. ${account.name}’s balance was entered later, so it stays.`}
      </ThemedText>
    ) : null;

  return (
    <Screen title="Import transactions" subtitle="Bring in a CSV or OFX/QFX download from your bank, or a Neo PDF statement.">
      {sharedPdf || sharedReceipt || shareNote ? (
        <Card title={sharedPdf ? 'Shared PDF' : sharedReceipt ? 'Shared receipt' : 'Shared file'}>
          {shareNote ? (
            <ThemedText type="small" themeColor="textSecondary">
              {shareNote}
            </ThemedText>
          ) : null}
          {sharedPdf ? (
            <>
              <ThemedText type="small" themeColor="textSecondary">
                Is {sharedPdf.name} a Neo statement to import, or a receipt for one of your transactions?
              </ThemedText>
              <View style={styles.fileRow}>
                <Button label="Import the statement" variant="primary" icon="import" onPress={() => openSharedStatement(sharedPdf)} disabled={importing} />
                <Button label="It’s a receipt" onPress={() => keepAsReceipt(sharedPdf)} />
                <Button label="Discard" variant="ghost" onPress={() => setSharedPdf(null)} />
              </View>
            </>
          ) : sharedReceipt ? (
            canReadReceipts == null ? null : canReadReceipts ? (
              <>
                <ThemedText type="small" themeColor="textSecondary">
                  {sharedReceipt.name} is ready to attach. Transactions lists your recent spending without a receipt: open the one it’s for
                  and tap “Read the shared receipt”. It waits until you use it or discard it.
                </ThemedText>
                <View style={styles.fileRow}>
                  <Button label="Open transactions" variant="primary" icon="transactions" onPress={() => router.navigate('/transactions')} />
                  <Button label="Discard" variant="ghost" onPress={() => discardSharedReceipt().catch(() => undefined)} />
                </View>
              </>
            ) : (
              <>
                <ThemedText type="small" themeColor="textSecondary">
                  {sharedReceipt.name} looks like a receipt, but reading receipts isn’t turned on for this account, so it can’t be attached
                  to a transaction. Log its amount in Receipts instead, where receipts are totalled by year and category for tax time.
                </ThemedText>
                <View style={styles.fileRow}>
                  <Button
                    label="Log it in Receipts"
                    variant="primary"
                    icon="receipt"
                    onPress={() => {
                      discardSharedReceipt().catch(() => undefined);
                      router.navigate('/receipts');
                    }}
                  />
                  <Button label="Discard" variant="ghost" onPress={() => discardSharedReceipt().catch(() => undefined)} />
                </View>
              </>
            )
          ) : (
            <Button size="sm" variant="ghost" label="Dismiss" onPress={() => setShareNote(null)} style={{ alignSelf: 'flex-start', paddingHorizontal: 8 }} />
          )}
        </Card>
      ) : null}
      <Card title="1. Which account is this for?">
        {accounts.length ? (
          <ChipGroup
            options={accounts.map((a) => ({ value: a.id, label: a.name }))}
            value={accountId}
            onChange={(id) => selectAccount(id)}
            disabled={importing}
          />
        ) : (
          <ThemedText themeColor="textSecondary">You need an account first.</ThemedText>
        )}
        <Button size="sm" variant="ghost" icon="add" label="New account" onPress={() => setCreatingAccount(true)} disabled={importing} style={{ alignSelf: 'flex-start', paddingHorizontal: 8 }} />
      </Card>

      <Card title="2. Choose the file" style={dragging && { borderColor: theme.text, borderStyle: 'dashed' }}>
        <ThemedText type="small" themeColor="textSecondary">
          In your online banking, open the account, look for “Download transactions” (or “Export”), and choose OFX, QFX
          (Quicken) or QBO if offered, or CSV. For Neo, which has no downloads, use the monthly PDF statement. Overlapping date
          ranges are fine: transactions already imported are skipped. Importing again doesn’t change them, so check the preview
          before you import.
        </ThemedText>
        {dragging ? <Badge status="good" label="Drop the file to read it" /> : null}
        <View style={styles.fileRow}>
          <Button label={fileName ? 'Choose a different file' : 'Choose file'} icon="import" variant={fileName ? 'secondary' : 'primary'} onPress={pickFile} disabled={!accountId || importing} />
          {fileName ? (
            <>
              <ThemedText type="smallBold" numberOfLines={1} style={{ flexShrink: 1 }}>
                {fileName}
              </ThemedText>
              <Button size="sm" variant="ghost" label="Clear" onPress={reset} disabled={importing} />
            </>
          ) : null}
        </View>
        <InlineError message={!loaded ? error : null} />
      </Card>

      {statement && ofx && account ? (
        <Card title="3. Check the statement">
          {ofx.statements.length > 1 ? (
            <ChipGroup
              label="This file has several accounts. Import:"
              disabled={frozen}
              options={ofx.statements.map((s, i) => ({ value: i, label: `${s.kind === 'credit' ? 'Card' : 'Account'} ending ${accountLast4(s.accountId) ?? '?'}` }))}
              value={ofx.index}
              onChange={(index) => {
                setOfx({ ...ofx, index });
                const picked = accountFor(ofx.statements[index], accounts);
                if (picked) setAccountId(picked);
                setAutoPicked(picked);
              }}
            />
          ) : null}
          <ThemedText type="small" themeColor="textSecondary">
            {statement.kind === 'credit' ? 'Credit card' : 'Bank account'} statement
            {last4 ? ` for the account ending ${last4}` : ''}
            {autoPicked === accountId ? `, matched to ${account.name} by that number` : ''}.
            {last4 && !account.accountNumberLast4 && autoPicked !== accountId ? ` ${account.name} will remember this number for next time.` : ''}
          </ThemedText>
          {last4 && account.accountNumberLast4 && account.accountNumberLast4 !== last4 ? (
            <Badge status="warning" label={`${account.name} was last imported from the account ending ${account.accountNumberLast4}. Check you picked the right account.`} />
          ) : null}
          {statement.currency && statement.currency !== account.currency ? (
            <Badge status="warning" label={`This statement is in ${statement.currency}, but ${account.name} is a ${account.currency} account.`} />
          ) : null}
          {anchorLine}
          <ChipGroup
            multiple
            disabled={frozen}
            options={[{ value: 'invert', label: 'Flip signs (purchases show as positive)' }]}
            value={ofx.invert ? ['invert'] : []}
            onChange={() => {
              if (!frozen) setOfx({ ...ofx, invert: !ofx.invert });
            }}
          />
        </Card>
      ) : null}

      {neo && account ? (
        <Card title="3. Check the statement">
          <ThemedText type="small" themeColor="textSecondary">
            Neo statement for {formatDay(neo.from)}
            {neo.from.slice(0, 4) !== neo.to.slice(0, 4) ? `, ${neo.from.slice(0, 4)}` : ''} – {formatDay(neo.to)}, {neo.to.slice(0, 4)}:{' '}
            {plural(neo.rows.length, 'transaction')}, opening{' '}
            {formatMoney(neo.openingCents, { currency: account.currency })}, closing {formatMoney(neo.closingCents, { currency: account.currency })}.
          </ThemedText>
          <Badge status="good" label="Every row’s running balance and the statement’s totals add up" />
          {anchorLine}
        </Card>
      ) : null}

      {parsed && mapping ? (
        <Card title="3. Check the columns">
          <ThemedText type="small" themeColor="textSecondary">
            {locked
              ? 'Imported with these columns.'
              : savedFrom
                ? `Using the column settings from your last import into ${savedFrom}${guess?.from === accountId ? '' : ', with “Flip signs” guessed again for this account'}. If the preview below looks wrong, adjust them here.`
                : 'We guessed the layout. If the preview below looks wrong, adjust it here.'}
          </ThemedText>
          <ChipGroup
            multiple
            disabled={frozen}
            options={[
              { value: 'header', label: 'First row is a header' },
              { value: 'invert', label: 'Flip signs (purchases show as positive)' },
            ]}
            value={[mapping.hasHeader ? 'header' : null, mapping.invertAmounts ? 'invert' : null].filter(Boolean) as string[]}
            onChange={(v) => (v === 'header' ? update({ hasHeader: !mapping.hasHeader }) : update({ invertAmounts: !mapping.invertAmounts }))}
          />
          <ChipGroup label="Date" options={columnOptions} value={mapping.dateColumn} onChange={(i) => update({ dateColumn: i })} disabled={frozen} />
          <View style={{ gap: 6 }}>
            <ChipGroup<DateFormat>
              label="Date format"
              disabled={frozen}
              options={[
                { value: 'MDY', label: 'MM/DD/YYYY' },
                { value: 'DMY', label: 'DD/MM/YYYY' },
                { value: 'YMD', label: 'YYYY-MM-DD' },
              ]}
              value={mapping.dateFormat}
              onChange={(f) => update({ dateFormat: f })}
            />
            {ambiguousDates ? <Badge status="warning" label="Every date in this file works both ways — check the preview dates are right" /> : null}
          </View>
          <ChipGroup
            multiple
            label="Description (pick one or more)"
            disabled={frozen}
            options={columnOptions}
            value={mapping.descriptionColumns}
            onChange={(i) =>
              update({
                descriptionColumns: mapping.descriptionColumns.includes(i)
                  ? mapping.descriptionColumns.filter((c) => c !== i)
                  : [...mapping.descriptionColumns, i].sort((a, b) => a - b),
              })
            }
          />
          <ChipGroup
            label="Amounts are in"
            disabled={frozen}
            options={[
              { value: 'single', label: 'One column (+/−)' },
              { value: 'split', label: 'Separate debit & credit columns' },
            ]}
            value={mapping.amountMode}
            onChange={(mode) =>
              update(
                mode === 'single'
                  ? { amountMode: 'single', amountColumn: Math.max(mapping.amountColumn, 0) }
                  : { amountMode: 'split', debitColumn: Math.max(mapping.debitColumn, 0), creditColumn: Math.max(mapping.creditColumn, 0) }
              )
            }
          />
          {mapping.amountMode === 'single' ? (
            <ChipGroup label="Amount" options={columnOptions} value={mapping.amountColumn} onChange={(i) => update({ amountColumn: i })} disabled={frozen} />
          ) : (
            <>
              <ChipGroup label="Debit (money out)" options={columnOptions} value={mapping.debitColumn} onChange={(i) => update({ debitColumn: i })} disabled={frozen} />
              <ChipGroup label="Credit (money in)" options={columnOptions} value={mapping.creditColumn} onChange={(i) => update({ creditColumn: i })} disabled={frozen} />
            </>
          )}
        </Card>
      ) : null}

      {loaded ? (
        <Card title="4. Preview and import" padded>
          <ThemedText>
            <ThemedText style={{ fontWeight: 600 }}>{ready.length}</ThemedText> transaction{ready.length === 1 ? '' : 's'} ready
            {dateRange ? ` · ${formatDay(dateRange[0])} – ${formatDay(dateRange[1])}` : ''}
            {errors.length ? ` · ${errors.length} row${errors.length === 1 ? '' : 's'} skipped` : ''}
          </ThemedText>
          {errors.length ? (
            <View style={{ gap: 2 }}>
              {errors.slice(0, 3).map((e) => (
                <ThemedText key={e.rowIndex} type="small" themeColor="textSecondary">
                  {fromOfx ? 'Transaction' : 'Row'} {e.rowIndex + 1}: {e.error}
                </ThemedText>
              ))}
              {errors.length > 3 ? (
                <ThemedText type="small" themeColor="textMuted">
                  …and {errors.length - 3} more.{fromOfx ? '' : ' Summary or balance lines at the end of a file are normal.'}
                </ThemedText>
              ) : null}
            </View>
          ) : null}
          {declinedStored.length ? (
            <View style={{ gap: 2 }}>
              <Badge
                status="warning"
                label={`${declinedStored.length === 1 ? '1 declined charge was' : `${declinedStored.length} declined charges were`} imported before, as if paid`}
              />
              <ThemedText type="small" themeColor="textSecondary">
                The bank never charged {declinedStored.length === 1 ? 'it' : 'them'}, so {declinedStored.length === 1 ? 'it' : 'they'} can go:
              </ThemedText>
              {declinedStored.map((t) => (
                <ThemedText key={t.id} type="small" themeColor="textSecondary" tabular numberOfLines={1}>
                  {formatDay(t.date)} · {t.description} · {formatMoney(t.amountCents, { currency: account?.currency })}
                </ThemedText>
              ))}
              {declinedLikeChargedCount ? (
                <ThemedText type="small" themeColor="textSecondary">
                  {declinedLikeChargedCount === 1 ? 'One is' : `${declinedLikeChargedCount} are`} identical to a charge that went through, so which
                  is the real one can’t be told: in Transactions, keep one per real charge and delete the rest.
                </ThemedText>
              ) : null}
              {declinedOtherKept ? (
                <ThemedText type="small" themeColor="textSecondary">
                  {declinedOtherKept === 1 ? 'One has' : `${declinedOtherKept} have`} a receipt, a transfer link or splits, or can’t be changed
                  here: delete {declinedOtherKept === 1 ? 'it' : 'those'} in Transactions.
                </ThemedText>
              ) : null}
              <View style={styles.fileRow}>
                {declinedDeletable.length ? (
                  <Button
                    size="sm"
                    icon="delete"
                    label={declinedDeletable.length === declinedStored.length ? `Delete ${declinedDeletable.length === 1 ? 'it' : `all ${declinedDeletable.length}`}` : `Delete the other ${declinedDeletable.length}`}
                    onPress={() => void deleteDeclined()}
                    disabled={deletingDeclined || importing}
                  />
                ) : null}
                {declinedStored.length > declinedDeletable.length ? (
                  <Button size="sm" variant="ghost" icon="transactions" label="Open transactions" onPress={() => router.navigate('/transactions')} />
                ) : null}
              </View>
              <InlineError message={declinedError} />
            </View>
          ) : null}

          <View style={[styles.preview, { borderColor: theme.border }]}>
            {ready.slice(0, 8).map((t, i) => {
              const category = t.categoryId ? categoriesById.get(t.categoryId) : undefined;
              return (
                <View key={t.id}>
                  {i > 0 ? <Divider /> : null}
                  <View style={[styles.previewRow, isCompact && { flexWrap: 'wrap' }]}>
                    <ThemedText type="small" themeColor="textSecondary" tabular style={{ width: 52 }}>
                      {formatDay(t.date)}
                    </ThemedText>
                    <ThemedText type="small" style={{ flex: 1, minWidth: 120 }} numberOfLines={1}>
                      {t.description}
                    </ThemedText>
                    <View style={styles.previewCategory}>
                      <View style={[styles.dot, { backgroundColor: category ? groupColor(theme, category.group) : theme.track }]} />
                      <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
                        {category?.name ?? 'Uncategorized'}
                      </ThemedText>
                    </View>
                    <ThemedText type="small" tabular style={[{ minWidth: 80, textAlign: 'right', fontWeight: 600 }, t.amountCents > 0 && { color: theme.positive }]}>
                      {formatMoney(t.amountCents, { currency: account?.currency, signed: t.amountCents > 0 })}
                    </ThemedText>
                  </View>
                </View>
              );
            })}
          </View>
          {ready.length > 8 ? (
            <ThemedText type="caption">Showing 8 of {ready.length}.</ThemedText>
          ) : null}
          {/* A PDF's signs are proven by its running balances. */}
          {!locked && !fromPdf ? (
            <ThemedText type="small" themeColor="textSecondary">
              Money out should be negative, money in positive (green). If it’s backwards, use “Flip signs” above before you import: importing
              again later won’t fix it.
            </ThemedText>
          ) : null}

          <InlineError message={error} />
          {result ? (
            <>
              {result.remapped ? (
                <ThemedText type="small" themeColor="textSecondary">
                  {result.remapped === 1 ? '1 row looks' : `${result.remapped} rows look`} already imported with different column settings
                  (signs or description), so {result.remapped === 1 ? 'it was' : 'they were'} skipped, not added twice. If
                  that earlier import was wrong, undo it under Import history below (or delete its transactions), then import this
                  file again.
                </ThemedText>
              ) : null}
              {result.crossFormat ? (
                <ThemedText type="small" themeColor="textSecondary">
                  {result.crossFormat === 1 ? '1 row matches a transaction' : `${result.crossFormat} rows match transactions`} already
                  imported into {account?.name ?? 'this account'} from another kind of file (CSV, OFX or PDF) on the same day for the same
                  amount, or the other side of a transfer added here up to {MAX_TRANSFER_DAYS} days off, so{' '}
                  {result.crossFormat === 1 ? 'it was' : 'they were'} skipped, not added twice. If one was a real second transaction, add it
                  by hand.
                </ThemedText>
              ) : null}
              {result.rekeyed ? (
                <ThemedText type="small" themeColor="textSecondary">
                  The bank gave {result.rekeyed === 1 ? '1 row the ID of a different transaction' : `${result.rekeyed} rows the IDs of different transactions`} in
                  a file imported before (another day or amount), so {result.rekeyed === 1 ? 'it was' : 'they were'} imported as new rather
                  than skipped as already there. If one really is a duplicate, delete it.
                </ThemedText>
              ) : null}
              {result.auto.linked ? (
                <ThemedText type="small" themeColor="textSecondary">
                  {result.auto.linked === 1 ? '1 transfer got its' : `${result.auto.linked} transfers got their`} other side added to another
                  account and linked, as you set with “Do this every time” (see {account?.name ?? 'this account'}’s Edit on the Accounts tab).
                </ThemedText>
              ) : null}
              {result.auto.failed ? (
                <InlineError
                  message={`${result.auto.failed === 1 ? '1 transfer’s' : `${result.auto.failed} transfers’`} other side couldn’t be added automatically: ${result.auto.error}`}
                />
              ) : null}
              <View style={styles.result}>
                <Badge
                  status={result.remapped || result.crossFormat || result.rekeyed ? 'warning' : 'good'}
                  label={`Imported ${result.added}${result.skipped ? ` · ${result.skipped} already there` : ''}${result.remapped + result.crossFormat ? ` · ${result.remapped + result.crossFormat} skipped` : ''}`}
                />
                <Button label="See transactions" variant="primary" onPress={() => router.navigate('/transactions')} />
                <Button label="Import another file" onPress={reset} />
              </View>
            </>
          ) : (
            <Button
              label={`Import ${ready.length} transaction${ready.length === 1 ? '' : 's'}`}
              variant="primary"
              icon="check"
              onPress={runImport}
              loading={importing}
              disabled={!ready.length || !accountId}
              style={{ alignSelf: isCompact ? 'stretch' : 'flex-start' }}
            />
          )}
        </Card>
      ) : null}

      {history.length ? (
        <Card title="Import history" padded>
          <ThemedText type="small" themeColor="textSecondary">
            Undo deletes the transactions an import added, so you can fix the column settings and import the file again.
          </ThemedText>
          <InlineError message={historyError} />
          <View style={[styles.preview, { borderColor: theme.border }]}>
            {(showAllHistory ? history : history.slice(0, HISTORY_SHOWN)).map((b, i) => (
              <View key={b.id}>
                {i > 0 ? <Divider /> : null}
                <View style={styles.historyRow}>
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <ThemedText type="smallBold" numberOfLines={1}>
                      {b.fileName}
                    </ThemedText>
                    <ThemedText type="small" themeColor="textSecondary">
                      {plural(b.count, 'transaction')} · {formatDay(b.from)}
                      {b.from.slice(0, 4) !== b.to.slice(0, 4) ? `, ${b.from.slice(0, 4)}` : ''}
                      {b.to !== b.from ? ` – ${formatDay(b.to)}` : ''}, {b.to.slice(0, 4)}
                    </ThemedText>
                    <ThemedText type="caption">
                      Imported {new Date(b.createdAt).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric' })}
                    </ThemedText>
                  </View>
                  {accountEditable(accountsById.get(b.accountId), roleOf) ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="undo"
                      label="Undo"
                      accessibilityLabel={`Undo the import of ${b.fileName}`}
                      onPress={() => undoImport(b)}
                      loading={undoing === b.id}
                      disabled={importing || (undoing !== null && undoing !== b.id)}
                    />
                  ) : null}
                </View>
              </View>
            ))}
          </View>
          {history.length > HISTORY_SHOWN ? (
            <Button
              size="sm"
              variant="ghost"
              label={showAllHistory ? 'Show fewer' : `Show all ${history.length}`}
              onPress={() => setShowAllHistory((v) => !v)}
              style={{ alignSelf: 'flex-start', paddingHorizontal: 8 }}
            />
          ) : null}
        </Card>
      ) : null}

      <AccountEditor visible={creatingAccount} account={null} onClose={() => setCreatingAccount(false)} onSaved={(id, type) => selectAccount(id, type)} />
      {confirmDialog}
    </Screen>
  );
}

const styles = StyleSheet.create({
  fileRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap' },
  preview: { borderWidth: 1, borderRadius: 10, overflow: 'hidden' },
  previewRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingHorizontal: 12, paddingVertical: 8 },
  previewCategory: { flexDirection: 'row', alignItems: 'center', gap: 6, width: 160 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  result: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap' },
  historyRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingHorizontal: 12, paddingVertical: 10 },
});
