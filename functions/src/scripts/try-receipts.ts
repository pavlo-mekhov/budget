/**
 * Reads receipt files on this computer exactly as the scanReceipts function does (the same preparation, prompt,
 * model choice and checks), with nothing stored anywhere, and prints each reading, its flags, its tokens and what
 * it cost, then the averages. For trying the reader on a few real receipts before deploying, and for measuring the
 * cost per receipt (docs/receipt-scanning.md).
 *
 *   npm --prefix functions run build
 *   ANTHROPIC_API_KEY=... node functions/lib/scripts/try-receipts.js [--model auto|haiku|sonnet] [--json] <files or folders>
 *
 * A file's month is read from its folders (2025/03 March/...) as the backlog import does, so the date check runs too.
 * Duplicates are only checked among the files given.
 */
import { promises as fs } from 'fs';
import { basename, join } from 'path';

import Anthropic from '@anthropic-ai/sdk';

import { fromTurned, readLive, type Reading } from '../scan/extract';
import { hintFromPath, takenAt } from '../scan/folders';
import { filePages, prepareScan, scanTypeOfName } from '../scan/prepare';
import { SCAN_MODELS, type ScanCall, type ScanModelChoice } from '../scan/pricing';
import { checkReading, needsEscalation, type Flag, type OtherScan } from '../scan/validate';

async function filesIn(paths: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const p of paths) {
    const stat = await fs.stat(p);
    if (stat.isDirectory()) out.push(...(await filesIn((await fs.readdir(p)).map((n) => join(p, n)))));
    else if (scanTypeOfName(p)) out.push(p);
  }
  return out;
}

const money = (micros: number) => `$${(micros / 1_000_000).toFixed(5)}`;
const dollars = (c: number | null) => (c == null ? '—' : `$${(c / 100).toFixed(2)}`);

async function main() {
  const argv = process.argv.slice(2);
  const at = argv.indexOf('--model');
  const choice = (at === -1 ? 'auto' : argv[at + 1]) as ScanModelChoice;
  const json = argv.includes('--json');
  const paths = argv.filter((a, i) => !a.startsWith('--') && (at === -1 || i !== at + 1));
  if (!paths.length || !['auto', 'haiku', 'sonnet'].includes(choice)) {
    console.log('Usage: node functions/lib/scripts/try-receipts.js [--model auto|haiku|sonnet] [--json] <files or folders>');
    process.exit(1);
  }
  const files = await filesIn(paths);
  const client = new Anthropic({ maxRetries: 4 });
  const calls: ScanCall[] = [];
  const seen: OtherScan[] = [];
  let escalated = 0;
  for (const [i, file] of files.entries()) {
    const type = scanTypeOfName(file)!;
    const bytes = await fs.readFile(file);
    const prepared = await prepareScan(bytes, type);
    const hint = hintFromPath(file, []);
    const month = hint.year && hint.month ? { year: hint.year, month: hint.month } : null;
    // No later than the photo (its file name's date), or the file.
    const scannedAt = takenAt(file) ?? (await fs.stat(file)).mtimeMs;
    const check = (r: Reading): { reading: Reading; flags: Flag[] } => {
      if (!r.ok) return { reading: r, flags: [] };
      const { extraction, flags } = checkReading(r.extraction, { month, others: seen, selfId: String(i), scannedAt, pages: filePages(prepared) });
      return { reading: { ...r, extraction }, flags };
    };
    const started = Date.now();
    let { reading, flags } = check(await readLive(client, SCAN_MODELS[choice === 'sonnet' ? 'sonnet' : 'haiku'], prepared));
    const used = reading.call ? [reading.call] : [];
    if (choice === 'auto' && (!reading.ok ? reading.retryable : needsEscalation(flags))) {
      escalated++;
      if (!json) console.log(`\n(${basename(file)}: Haiku's reading is read again with Sonnet: ${reading.ok ? flags.map((f) => f.code).join(', ') : reading.error})`);
      // As the function does: Sonnet gets the photo the right way up.
      const turn = reading.ok ? reading.extraction.rotation : 0;
      const second = fromTurned(await readLive(client, SCAN_MODELS.sonnet, turn ? await prepareScan(bytes, type, turn) : prepared), turn);
      if (second.call) used.push(second.call);
      if (second.ok || !reading.ok) ({ reading, flags } = check(second));
    }
    calls.push(...used);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const cost = used.reduce((s, c) => s + c.costMicros, 0);
    if (reading.ok) seen.push({ id: String(i), vendorName: reading.extraction.vendorName, date: reading.extraction.date, totalCents: reading.extraction.totalCents, documentType: reading.extraction.documentType });
    if (json) {
      console.log(JSON.stringify({ file, ok: reading.ok, reading: reading.ok ? reading.extraction : reading.error, flags, calls: used, seconds: Number(seconds) }));
      continue;
    }
    const size =
      prepared.kind === 'image'
        ? `${prepared.width}×${prepared.height}${prepared.parts.length > 1 ? ` in ${prepared.parts.length} parts` : ''}`
        : `PDF, ${prepared.pages} page${prepared.pages === 1 ? '' : 's'}`;
    console.log(`\n${basename(file)}  (${size}, ${seconds}s)`);
    if (reading.ok) {
      const e = reading.extraction;
      console.log(`  ${e.kind === 'refund' ? 'REFUND · ' : ''}${e.date ?? 'no date'} (printed “${e.dateText ?? '—'}”, ${e.dateOrder}) · ${e.vendorName ?? 'no vendor'} · ${e.description ?? ''}`);
      if (e.documentNumber || e.originalReference) console.log(`  no. ${e.documentNumber ?? '—'}${e.kind === 'refund' ? ` · original: ${e.originalReference ?? '—'}${e.originalDate ? ` of ${e.originalDate}` : ''}` : ''}`);
      if (e.rotation || e.handwriting) console.log(`  ${e.rotation ? `turn ${e.rotation}° to read` : ''}${e.rotation && e.handwriting ? ' · ' : ''}${e.handwriting ? `handwritten: ${e.handwriting}` : ''}`);
      console.log(`  subtotal ${dollars(e.subtotalCents)} + GST/HST ${dollars(e.taxCents)}${e.otherTaxCents ? ` + other ${dollars(e.otherTaxCents)}` : ''}${e.tipCents ? ` + tip ${dollars(e.tipCents)}` : ''}${e.redeemedCents ? ` - store money ${dollars(e.redeemedCents)}` : ''} = total ${dollars(e.totalCents)} ${e.currency}`);
      console.log(`  GST/HST no. ${e.gstNumber ?? '—'} · paid ${e.paymentMethod ?? '—'}${e.cardType ? ` ${e.cardType}` : ''}${e.cardLast4 ? ` …${e.cardLast4}` : ''} · ${e.confidence} confidence${e.confidenceNote ? ` (${e.confidenceNote})` : ''}`);
    } else console.log(`  FAILED: ${reading.error}${reading.detail ? `\n  (API: ${reading.detail})` : ''}`);
    for (const f of flags) console.log(`  ! ${f.message}`);
    for (const c of used) console.log(`  ${c.model}: ${c.inputTokens} in / ${c.outputTokens} out tokens, ${money(c.costMicros)}`);
    console.log(`  cost ${money(cost)} live, ${money(cost / 2)} in a batch`);
  }
  if (json || !files.length) return;
  const total = calls.reduce((s, c) => s + c.costMicros, 0);
  console.log(`\n${files.length} receipt${files.length === 1 ? '' : 's'}, ${escalated} read again with Sonnet.`);
  for (const model of [...new Set(calls.map((c) => c.model))]) {
    const m = calls.filter((c) => c.model === model);
    const sum = (k: 'inputTokens' | 'outputTokens') => m.reduce((s, c) => s + c[k], 0);
    console.log(`  ${model}: ${m.length} calls, avg ${Math.round(sum('inputTokens') / m.length)} in / ${Math.round(sum('outputTokens') / m.length)} out tokens, avg ${money(m.reduce((s, c) => s + c.costMicros, 0) / m.length)} a call`);
  }
  console.log(`Average per receipt: ${money(total / files.length)} live, ${money(total / files.length / 2)} in a batch. In all: ${money(total)}.`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
