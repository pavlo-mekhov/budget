/**
 * The one-time backlog import (docs/receipt-scanning.md): every receipt in a folder tree organized by month (and
 * category), read through the Message Batches API at half price, checked like any scan, and put in the user's
 * review queue. Run it by hand with admin credentials; it's never deployed as a function.
 *
 *   npm --prefix functions run build
 *   node functions/lib/scripts/import-receipts.js --uid <uid> --dir "D:/Receipts" [--dry-run]
 *
 * Resumable: each file is named by its SHA-256, so a file already imported (or uploaded in the app) is skipped, and
 * batches still waiting from an earlier run are collected before anything new is sent. Ctrl+C at any point and run
 * it again. At the end it prints what the readings cost.
 */
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import { join, relative } from 'path';

import Anthropic from '@anthropic-ai/sdk';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';

import { hintFromPath, takenAt, type FolderCategory } from '../scan/folders';
import { MAX_SCAN_BYTES, scanTypeOfName, storedImage } from '../scan/prepare';
import { SCAN_MODELS, type ScanCall, type ScanModelChoice } from '../scan/pricing';
import { collectBatch, scanRef, submitBatch } from '../scan/process';

interface Options {
  uid: string;
  dir: string;
  project: string;
  bucket: string;
  model: ScanModelChoice;
  dryRun: boolean;
  wait: boolean;
  aliases: Record<string, string>;
}

const USAGE = `Usage: node functions/lib/scripts/import-receipts.js --uid <uid> --dir <folder> [options]

  --dry-run             List what each file would be filed under; upload and read nothing.
  --model auto|haiku|sonnet
                        auto (default): Haiku 5.5, then Sonnet 5.5 for readings that look wrong.
  --aliases <file.json> Folder names for categories, e.g. {"fuel": "gas", "meals": "food"}.
  --project <id>        Firebase project (default: mekhov-budget, or GCLOUD_PROJECT).
  --bucket <name>       Storage bucket (default: <project>.firebasestorage.app).
  --no-wait             Send the batches and stop; run again later to collect them.

Needs ANTHROPIC_API_KEY, and Google credentials (gcloud auth application-default login, or
GOOGLE_APPLICATION_CREDENTIALS) with access to the project's Firestore and Storage.`;

async function options(argv: string[]): Promise<Options> {
  const arg = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i === -1 ? undefined : argv[i + 1];
  };
  const uid = arg('uid');
  const dir = arg('dir');
  if (!uid || !dir || argv.includes('--help')) {
    console.log(USAGE);
    process.exit(uid && dir ? 0 : 1);
  }
  const project = arg('project') ?? process.env.GCLOUD_PROJECT ?? 'mekhov-budget';
  const model = (arg('model') ?? 'auto') as ScanModelChoice;
  if (!['auto', 'haiku', 'sonnet'].includes(model)) throw new Error('--model is auto, haiku or sonnet.');
  const aliasFile = arg('aliases');
  const aliases = aliasFile ? (JSON.parse(await fs.readFile(aliasFile, 'utf8')) as Record<string, string>) : {};
  return { uid, dir, project, bucket: arg('bucket') ?? `${project}.firebasestorage.app`, model, dryRun: argv.includes('--dry-run'), wait: !argv.includes('--no-wait'), aliases };
}

async function* walk(dir: string): AsyncGenerator<string> {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}

/** The user's receipt log categories, or the app's defaults when they haven't changed them. */
async function categoriesOf(uid: string): Promise<FolderCategory[]> {
  const saved = (await getFirestore().doc(`users/${uid}`).get()).get('receiptCategories');
  if (Array.isArray(saved) && saved.length) return saved.map((c: FolderCategory) => ({ id: c.id, label: c.label }));
  return categoriesOf.defaults;
}
/** The app's DEFAULT_RECEIPT_CATEGORIES (src/lib/receipt-log.ts). */
categoriesOf.defaults = [
  { id: 'gas', label: 'Gas' },
  { id: 'food', label: 'Food' },
  { id: 'materials', label: 'Materials' },
  { id: 'personal', label: 'Personal' },
] as FolderCategory[];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const money = (micros: number) => `$${(micros / 1_000_000).toFixed(4)}`;

async function main() {
  const o = await options(process.argv.slice(2));
  initializeApp({ projectId: o.project, storageBucket: o.bucket });
  const db = getFirestore();
  const bucket = getStorage().bucket();
  // A dry run works without credentials too, on the default categories.
  const categories = await categoriesOf(o.uid).catch((e: unknown) => {
    if (!o.dryRun) throw e;
    console.warn('Couldn’t read your categories (no credentials?): using Gas, Food, Materials and Personal.');
    return categoriesOf.defaults;
  });

  // 1. What's there, and what each file is filed under.
  const fresh: string[] = [];
  const unfiled: string[] = [];
  let skipped = 0;
  let unsupported = 0;
  let files = 0;
  for await (const path of walk(o.dir)) {
    const type = scanTypeOfName(path);
    const rel = relative(o.dir, path);
    if (!type) {
      unsupported++;
      continue;
    }
    files++;
    const hint = hintFromPath(rel, categories, o.aliases);
    if (o.dryRun) {
      const month = hint.year && hint.month ? `${hint.year}-${String(hint.month).padStart(2, '0')}` : hint.year ? `${hint.year}-??` : '????-??';
      console.log(`${month}  ${(hint.categoryId ?? '?').padEnd(12)}  ${rel}`);
      continue;
    }
    const bytes = await fs.readFile(path);
    if (bytes.length > MAX_SCAN_BYTES) {
      console.warn(`Skipped (over 10 MB): ${rel}`);
      continue;
    }
    const scanId = createHash('sha256').update(bytes).digest('hex');
    const ref = scanRef(db, o.uid, scanId);
    if ((await ref.get()).exists) {
      skipped++;
      continue;
    }
    if (!hint.year) unfiled.push(rel);
    // Stored as the app stores scans: an image upright and sized by scanScale (a long strip keeps its width); a PDF as it is.
    let stored: Buffer = bytes;
    let contentType: string = type;
    if (type !== 'application/pdf') {
      try {
        const image = await storedImage(bytes, type);
        stored = image.data;
        contentType = image.mediaType;
      } catch {
        console.warn(`Skipped (can’t open the image): ${rel}`);
        continue;
      }
    }
    const storagePath = `users/${o.uid}/receiptScans/${scanId}`;
    await bucket.file(storagePath).save(stored, { contentType, resumable: false });
    const now = Date.now();
    await ref.set({
      fileName: rel.replace(/\\/g, '/').slice(-200),
      path: storagePath,
      contentType,
      bytes: stored.length,
      status: 'queued',
      review: 'needs_review',
      createdAt: now,
      claimedAt: now,
      modelChoice: o.model,
      mode: 'batch',
      source: 'backlog',
      // When the photo was taken (its file name), the latest the receipt can be dated.
      ...(takenAt(rel) ? { takenAt: takenAt(rel) } : {}),
      ...(hint.year ? { hint: { year: hint.year, month: hint.month, categoryId: hint.categoryId } } : {}),
    });
    fresh.push(scanId);
    if (fresh.length % 25 === 0) console.log(`Uploaded ${fresh.length}…`);
  }
  console.log(`${files} receipt${files === 1 ? '' : 's'} found${unsupported ? `, ${unsupported} other files ignored` : ''}${skipped ? `, ${skipped} already imported` : ''}.`);
  if (o.dryRun) return;
  if (unfiled.length) console.warn(`No month could be read from ${unfiled.length} paths; they’ll be in the review queue to file by hand:\n  ${unfiled.slice(0, 10).join('\n  ')}${unfiled.length > 10 ? '\n  …' : ''}`);

  // 2. Send what's new; anything still queued from a run that stopped before sending goes too.
  const client = new Anthropic({ maxRetries: 5 });
  const stranded = (await db.collection(`users/${o.uid}/receiptScans`).where('status', '==', 'queued').get()).docs.filter((d) => !d.get('batchId') && !fresh.includes(d.id)).map((d) => d.id);
  const toSend = [...fresh, ...stranded];
  if (toSend.length) {
    const model = SCAN_MODELS[o.model === 'sonnet' ? 'sonnet' : 'haiku'];
    const batches = await submitBatch(db, bucket, client, o.uid, toSend, model, o.model);
    console.log(`Sent ${toSend.length} receipt${toSend.length === 1 ? '' : 's'} to ${batches.length} batch${batches.length === 1 ? '' : 'es'} (${model}).`);
  }

  // 3. Collect every open batch of this user's (this run's, an earlier run's, and the Sonnet re-reads they start).
  const touched = new Set<string>();
  for (;;) {
    const open = await db.collection(`users/${o.uid}/scanBatches`).where('done', '==', false).get();
    if (open.empty) break;
    for (const d of open.docs) {
      (d.get('scanIds') as string[]).forEach((id) => touched.add(id));
      const state = await collectBatch(bucket, client, d.ref);
      console.log(`Batch ${d.id}: ${state}`);
    }
    if (!o.wait) {
      console.log('Not waiting (--no-wait). Run again to collect the batches once they end.');
      break;
    }
    if (!(await db.collection(`users/${o.uid}/scanBatches`).where('done', '==', false).limit(1).get()).empty) await sleep(60_000);
  }

  // 4. What it cost.
  const ids = [...new Set([...touched, ...fresh])];
  let read = 0;
  let failed = 0;
  let flagged = 0;
  const calls: ScanCall[] = [];
  for (let i = 0; i < ids.length; i += 300) {
    const snaps = await db.getAll(...ids.slice(i, i + 300).map((id) => scanRef(db, o.uid, id)));
    for (const s of snaps) {
      if (s.get('status') === 'read') read++;
      if (s.get('status') === 'failed') failed++;
      if ((s.get('flags') ?? []).length) flagged++;
      calls.push(...((s.get('calls') as ScanCall[] | undefined) ?? []));
    }
  }
  const byModel = new Map<string, { calls: number; input: number; output: number; micros: number }>();
  for (const c of calls) {
    const m = byModel.get(c.model) ?? { calls: 0, input: 0, output: 0, micros: 0 };
    m.calls++;
    m.input += c.inputTokens;
    m.output += c.outputTokens;
    m.micros += c.costMicros;
    byModel.set(c.model, m);
  }
  const total = calls.reduce((s, c) => s + c.costMicros, 0);
  console.log(`\nReceipts: ${ids.length} (read ${read}, failed ${failed}, ${flagged} with something to check)`);
  for (const [model, m] of byModel) {
    console.log(`  ${model}: ${m.calls} calls, ${m.input.toLocaleString()} input + ${m.output.toLocaleString()} output tokens, ${money(m.micros)} (avg ${Math.round(m.input / m.calls)} in / ${Math.round(m.output / m.calls)} out)`);
  }
  console.log(`Cost: ${money(total)} in all, ${money(read ? total / read : 0)} per receipt read (batch prices).`);
  console.log('They’re in the app under Receipts → Review.');
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
