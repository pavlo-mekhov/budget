# Receipt scanning

Log a receipt's total under its month and category (Receipts → Log). Scan the paper receipts later, one at a time or in a batch. Each scan is read by a model on the server and paired with the receipt you logged. You confirm each one in Review. Ledger shows the details and totals, and exports them for your accountant.

## How it works

```
App: pick or drop files            Server (Cloud Functions, northamerica-northeast2)
  SHA-256 of the file  ──────────▶ users/{uid}/receiptScans/{sha256}   (same file = same scan: skipped)
  shrink to ≤1600 px JPEG          Storage: users/{uid}/receiptScans/{sha256}
  upload + create the scan
  call scanReceipts ─────────────▶ claim (transaction, daily allowance)
                                   prepare: EXIF upright, ≤1600 px; PDF → first page
                                   read: Haiku 5.5 → Sonnet 5.5 if the reading looks wrong  (structured JSON output)
                                   check: math, tax rate, month, duplicates, CRA paperwork
                                   save the reading, flags, model, tokens and cost on the scan
App: pair scans with the log (code, not a model) → Review → Confirm copies the fields onto the log entry
```

- **Files.** One receipt per file: a photo (JPEG, PNG, WebP or an iPhone's HEIC) or a PDF, of which only the first page is read. HEIC photos are made JPEGs before anything else: in the app by the browser (Safari opens them itself; elsewhere `heic-to`, libheif built to WebAssembly, is loaded the first time one is picked, about 3 MB), and in the scripts by `heic-decode`. Storage only ever holds JPEG, PNG, WebP and PDF, which every browser shows.
- **The API key stays on the server.** It's the Functions secret `ANTHROPIC_API_KEY`, also used by `readReceipt`. The app never sees it.
- **Models.** Upload has a switch. **Auto** (the default) reads with `claude-haiku-5-5`, then again with `claude-sonnet-5-5` only when the first reading looks wrong: low confidence, a total that doesn't add up, or a missing total or date. Tax-rate, month and duplicate flags don't trigger a second read, because they're usually a correct reading of an unusual receipt. **Haiku** or **Sonnet** use that one model only. The model that made the final reading is stored on the scan (`model`).
- **Now or batch.** **Now** reads each file as it's uploaded (seconds each). **Batch** sends them to the Message Batches API at half price. The readings land within the hour, usually minutes: `collectScanBatches` collects them every 10 minutes, or Review → "Check batches now".
- **Structured output.** Each request asks for a JSON schema through `output_config.format`, so the answer is always that shape. It's still checked again (`parseExtraction`) before anything stores it. Reads use low effort, since reading a receipt needs little reasoning and thinking tokens are billed.
- **Retries.** The SDK retries rate limits, overloads and dropped connections with exponential backoff: 3 times for live reads, 5 in the backlog import. A rejected API key fails at once.
- **Cost.** Every call's input and output tokens and its cost are stored on its scan (`calls`, `costMicros`, in millionths of a dollar) and logged (`Receipt scan call` in the function logs). Ledger → Scanning cost shows the totals, the average per receipt and the average tokens per model. Upload shows an estimate before you send, based on your earlier readings, and the actual cost after.

### What's read

Date, vendor, vendor address, a short description, subtotal, GST/HST, other sales tax (PST/QST), tip, total, the vendor's GST/HST registration number, the buyer's name, payment method (card type and last 4, cash, e-Transfer…), currency (CAD unless the receipt says otherwise), and a confidence (high, medium or low) with a note on anything hard to read.

### Checks (server, `functions/src/scan/validate.ts`)

Any flag sends the scan to Review with the reason shown. The form marks the fields each flag is about.

| Check | Flags when |
|---|---|
| Math | subtotal + GST/HST + other tax + tip differs from the total by more than $0.02 |
| Tax rate | GST/HST isn't 13%, 5% or 0% of the subtotal (flagged, never rejected: mixed exempt items land in between) |
| Month | the receipt's date isn't in the month it was filed under (upload or backlog folder) |
| Duplicates | the same file again is skipped by its SHA-256. Another scan with the same vendor, date and total is flagged |
| CRA paperwork ([SOR/91-45 s.3](https://laws-lois.justice.gc.ca/eng/regulations/SOR-91-45/section-3.html)) | $100 or more with GST/HST and no vendor GST/HST number; $500 or more with no buyer name; a GST/HST number of the wrong shape |
| Reading | low confidence; no total; no date |

Pairing adds two more flags in the app (`src/lib/receipt-scan.ts`): the logged total was the receipt's subtotal, or the receipt is from the month before or after the one it was logged under.

### Pairing and confirming

A scan pairs with a logged receipt that has no scan yet when:
- its total is within $0.02 of the logged total, or (flagged) its subtotal is,
- the receipt's date is in the logged month (the month either side is allowed, flagged),
- and, if the scan was uploaded under a category, the category matches.

A note that names the vendor or the item makes a pair stronger. The strongest pairs are made first, and each logged receipt pairs only once. A scan that fits two logged receipts equally well is left for you to pick, unless the two are identical, in which case either is right. Pairing runs again whenever the log or the scans change, so a receipt logged after its scan was read gets paired then.

**Confirm** copies the fields, as you left them, onto the log entry (`receipt`, `scanId`), along with the receipt's total and month. Reading the scan again later, for example with Sonnet, only updates the scan. **What you confirmed is never overwritten.** "Confirm N with nothing to check" confirms every clean pair at once, with Undo.

### Ledger

Ledger filters by year and month, category, business and status:
- **Confirmed:** a scan was confirmed onto the receipt.
- **Needs review:** a scan is paired with it and waiting.
- **No receipt:** neither.

The totals are subtotal, GST/HST and total for the receipts on file (CAD only), with logged receipts that have no receipt on file shown separately. **CSV** has one row per receipt with the columns CRA asks about. **PDF** opens a printable page with the table, the totals and each receipt's image, which the browser saves as a PDF. PDF receipts are listed by file name, because a page can't embed them.

The ledger's GST/HST is what the receipts show. It's deliberately **not** added to the GST/HST return: a receipt paid by a card whose statement you import is already a bank row there, so adding it would claim the credit twice.

## Setup

These are all one-time steps. They're the same as for reading receipts (README, "Receipts"), plus a deploy.

| Where | What | How |
|---|---|---|
| Functions secret | `ANTHROPIC_API_KEY` | `firebase functions:secrets:set ANTHROPIC_API_KEY` (already set if `readReceipt` works) |
| Firestore | `receiptReaders/{uid}` | add a document for each account that may scan (the same list as reading receipts) |
| Deploy | functions, Firestore rules and indexes, Storage rules | `npm ci --prefix functions && firebase deploy --only functions,firestore,storage` (CI does this on merge) |

The first deploy adds `scanReceipts`, `checkScanBatches` and the scheduled `collectScanBatches` (Cloud Scheduler, which the CLI turns on), plus a collection-group index on `scanBatches.done`.

**Limits.**
- 300 scans per user per UTC day, live and batched together (`DAILY_SCANS` in `functions/src/scan-calls.ts`).
- Live reads: at most 3 instances, each reading 4 at once.
- At most 200 scans per batch request from the app.

## Trying it on real receipts (no deploy)

`try-receipts` reads files on your computer exactly as the function does, stores nothing, and prints each reading, its flags, its tokens and its cost, then the averages:

```bash
npm --prefix functions run build
ANTHROPIC_API_KEY=sk-ant-... node functions/lib/scripts/try-receipts.js "D:/Receipts/2025/03 March"
ANTHROPIC_API_KEY=sk-ant-... node functions/lib/scripts/try-receipts.js --model haiku receipt1.jpg receipt2.pdf
```

In PowerShell, set the key for that window first, then run the script without the `ANTHROPIC_API_KEY=...` prefix:

```powershell
$env:ANTHROPIC_API_KEY = "sk-ant-..."
node functions/lib/scripts/try-receipts.js "D:\Receipts\2025\03 March"
```

It takes `.jpg`, `.jpeg`, `.png`, `.webp`, `.heic`, `.heif` and `.pdf` files. `--model auto|haiku|sonnet` picks the model (Auto by default), and `--json` prints one JSON line per receipt. If the files sit in month folders (`2025/03 March/...`), the month check runs as well.

## Backlog import (one-time, admin)

`import-receipts` imports a folder tree of old receipts. It runs on your computer with admin credentials and is never deployed.

```bash
npm --prefix functions run build
gcloud auth application-default login          # or GOOGLE_APPLICATION_CREDENTIALS=<service account key>
export ANTHROPIC_API_KEY=sk-ant-...
node functions/lib/scripts/import-receipts.js --uid <your uid> --dir "D:/Receipts" --dry-run   # check the filing first
node functions/lib/scripts/import-receipts.js --uid <your uid> --dir "D:/Receipts"
```

- **Folders → month and category.** Folder names are read from the deepest up:
  - `2025/03 March/Gas/…`, `2025-03/Materials/…`, `March 2025/…` and `2025/Sept/…` all give a month.
  - Failing that, a date in the file's name (`IMG_20250314_…`) gives one.
  - A folder named after one of your receipt log categories, or a word of the file's name, gives the category.
  - `--aliases aliases.json` maps other folder names, e.g. `{"fuel": "gas", "meals": "food"}`.
  - `--dry-run` prints what each file would be filed under and touches nothing (without credentials it uses the default categories).
- **Same pipeline.** Each file (the same types as `try-receipts`; a HEIC photo becomes a JPEG) is shrunk as the app would, uploaded to your scans, and sent through the Message Batches API at half price. The results go through the same checks into Review, where you confirm them. Confirming a scan that's not in the log adds it under the folder's month and category.
- **Resumable.** Files are named by their SHA-256, so a rerun skips everything already imported. Batches still waiting from an earlier run are collected first, and anything uploaded but never sent is sent. Ctrl+C at any point and run it again. `--no-wait` sends the batches and stops, and a later run collects them (so does the deployed `collectScanBatches`).
- **Cost summary.** At the end it prints the receipts read, failed and flagged, the calls per model with average input and output tokens, and the cost in total and per receipt, at batch prices.
- **Other options:** `--model auto|haiku|sonnet`, `--project <id>` (default `mekhov-budget`) and `--bucket <name>` (default `<project>.firebasestorage.app`).

## Where the code is

| What | Where |
|---|---|
| Prompt, schema, cleaning | `functions/src/scan/schema.ts` |
| Image and PDF preparation | `functions/src/scan/prepare.ts` |
| Model calls, live and batch | `functions/src/scan/extract.ts` |
| Checks | `functions/src/scan/validate.ts` |
| Claiming, saving, batches | `functions/src/scan/process.ts` |
| Prices | `functions/src/scan/pricing.ts` (copy in `src/lib/receipt-scan.ts`: change both) |
| Callables, schedule | `functions/src/scan-calls.ts` |
| Folder → month/category | `functions/src/scan/folders.ts` |
| Scripts | `functions/src/scripts/try-receipts.ts`, `import-receipts.ts` |
| Pairing, estimates | `src/lib/receipt-scan.ts` |
| Ledger, CSV, PDF | `src/lib/receipt-ledger.ts` |
| Screens | `src/components/receipt-scan.tsx`, `src/app/(app)/receipts.tsx` |
| Rules | `firestore.rules` (`receiptScans`, `scanBatches`, `receiptLog`), `storage.rules` |

Tests: `npm test` (checks, pairing, ledger, preparation, response handling, folders), `npm run test:rules`, and `npm run test:functions` (who may scan). No test calls the live API.
