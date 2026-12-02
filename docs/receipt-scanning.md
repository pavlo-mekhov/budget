# Receipt scanning

Log a receipt's total under its month and category (Receipts → Log). Scan the paper receipts later, one at a time or in a batch. Each scan is read by a model on the server and paired with the receipt you logged. You confirm each one in Review. Ledger shows the details and totals, and exports them for your accountant.

## How it works

```
App: pick or drop files            Server (Cloud Functions, northamerica-northeast2)
  SHA-256 of the file  ──────────▶ users/{uid}/receiptScans/{sha256}   (same file = same scan: skipped)
  shrink by scanScale (JPEG)       Storage: users/{uid}/receiptScans/{sha256}
  upload + create the scan
  call scanReceipts ─────────────▶ claim (transaction, daily allowance)
                                   prepare: EXIF upright, ≤1600 px (a strip in parts); PDF of ≤4 pages whole, else page 1
                                   read: Haiku 5.5 → Sonnet 5.5 if the reading looks wrong  (structured JSON output)
                                   check: math, tax rate, month, duplicates, GST/HST number
                                   save the reading, flags, model, tokens and cost on the scan
App: pair scans with the log (code, not a model) → Review → Confirm copies the fields onto the log entry
```

- **Files.** A photo (JPEG, PNG, WebP or an iPhone's HEIC) or a PDF. A PDF of up to 4 pages is read whole, as one document (an invoice whose total is on its last page); a longer one only its first page. A receipt of several files (pages photographed one by one, several invoices, the card slip) is put together in the app: see **Receipts of several files**. HEIC photos are made JPEGs before anything else: in the app by the browser (Safari opens them itself; elsewhere `heic-to`, libheif built to WebAssembly, is loaded the first time one is picked, about 3 MB), and in the scripts by `heic-decode`. Storage only ever holds JPEG, PNG, WebP and PDF, which every browser shows.
- **The API key stays on the server.** It's the Functions secret `ANTHROPIC_API_KEY`, also used by `readReceipt`. The app never sees it.
- **Models.** Upload has a switch. **Auto** (the default) reads with `claude-haiku-5-5`, then again with `claude-sonnet-5-5` only when the first reading looks wrong: low confidence, a total that doesn't add up, or a missing total or date. Tax-rate, month and duplicate flags don't trigger a second read, because they're usually a correct reading of an unusual receipt. **Haiku** or **Sonnet** use that one model only. The model that made the final reading is stored on the scan (`model`).
- **Now or batch.** **Now** reads each file as it's uploaded (seconds each). **Batch** sends them to the Message Batches API at half price. The readings land within the hour, usually minutes: `collectScanBatches` collects them every 10 minutes, or Review → "Check batches now".
- **Structured output.** Each request asks for a JSON schema through `output_config.format`, so the answer is always that shape. It's still checked again (`parseExtraction`) before anything stores it. Reads use low effort, since reading a receipt needs little reasoning and thinking tokens are billed.
- **Retries.** The SDK retries rate limits, overloads and dropped connections with exponential backoff: 3 times for live reads, 5 in the backlog import. A rejected API key fails at once.
- **Cost.** Every call's input and output tokens and its cost are stored on its scan (`calls`, `costMicros`, in millionths of a dollar) and logged (`Receipt scan call` in the function logs). Ledger → Scanning cost shows the totals, the average per receipt and the average tokens per model. Upload shows an estimate before you send, based on your earlier readings, and the actual cost after.

### What's read

Purchase or refund, date (and the date as printed), vendor, vendor address, a short description, subtotal, GST/HST, other sales tax (PST/QST), tip, store money or a gift card used after the total (Canadian Tire Money), the total paid after it, the vendor's GST/HST registration number, the buyer's name, the receipt's own number (invoice, transaction), a long transaction ID printed on its own (under the barcode, digits only), for a refund what it says about the original sale (its number and date), payment method (card type and last 4, cash, e-Transfer…), currency (CAD unless the receipt says otherwise), how far the photo must turn to be upright, anything handwritten on it, and a confidence (high, medium or low) with a note on anything hard to read.

### Receipts that need more than a plain read

Found on real receipts (`D:/Receipts/test`, not in the repo):

| Case | Example | What happens |
|---|---|---|
| Refund with minus signs | "REFUND", `-$24.92`, `ORIG REC 7033 001 31532 31/10/26` | read as a refund: every amount negative, the original sale's number and date kept. A refund comes after its sale, so its own date is the latest transaction date it prints (the model lists the others): a date taken off the "Orig" line is put right and flagged |
| Credit note in parentheses | "Cash Sale Refund", `($42.92)`, "Invoice number 2384208" | the same: parentheses, "CR" and minus signs all become negative amounts |
| Long thermal strip | a gas station's 3139×512 photo | sent as up to 4 overlapping parts at full width (`prepare.ts`, `MAX_PARTS`, `STRIP_WIDTH`) instead of shrunk to 1600 px long, where its text was a few pixels tall; about the same tokens as a photo |
| Sideways photo | all six test photos | the model says how far to turn it (`rotation`); kept on the scan, so Review shows it upright and every later read (Auto's Sonnet read too) sends it upright. **Turn** in Review fixes a wrong one |
| HST included, split | `FHST INCLUDE $8.58`, `PHST INCLUDE $13.73`, no subtotal | both parts are GST/HST ($22.31); the rate is checked on the total less tax |
| Day or month first | `06/11/26` (6 Nov), `11/03/26` (Nov 3), `11/06/2026` (?) | another date on the receipt or a day over 12 settles it; else the month it was filed under; else the latest reading not after the upload, flagged with the other one and a button to use it |
| GST/HST number forms | `R135772911`, `137236287`, `103039624RT0001` | all accepted; each is checked against the business number's check digit, and one that fails was misread, so Auto reads it again |
| Header cut off, logo only | a receipt torn at the top; a name only in a logo | the legal name in the footer, or the logo, gives the vendor |
| Handwriting | a circled quantity, "R2" | shown in Review, never read as an amount |

### Checks (server, `functions/src/scan/validate.ts`)

Any flag sends the scan to Review with the reason shown. The form marks the fields each flag is about.

| Check | Flags when |
|---|---|
| Math | subtotal + GST/HST + other tax + tip, less any store money, differs from the total paid by more than $0.02. A total read as the till's, above the store money, is taken as what was paid (the till's less the store money), so it pairs with what was charged to the card. A sale the store money or gift card paid for in full is read at the till's total, with no store money. The subtotal is read with any delivery, freight or other fee charged before tax added in. Review checks the amounts as they're typed (not as read); a total that's more by a fee the GST/HST was charged on too says so, with **Add $X to the subtotal** |
| Misread digit | the subtotal, GST/HST and total disagree, and exactly one of them, one digit changed, makes them agree with the GST/HST at 13% or 5% of the subtotal to the cent: a till never adds wrong, so it was misread (faded print turns an 8 into a 3). Only a digit print mistakes for the other counts (3/8, 5/6, 6/8, 0/8, 1/7, 8/9, 5/8, 0/6), and never a total off by whole dollars: that's likelier store money or a gift card taken off (`$47.86` less `$10` Canadian Tire Money is `$37.86` paid, left as read). It's put right and flagged (`amount_misread`, with the amount as read kept on the flag), not read again: the stronger model reads the same faded digit. **The log has the last word on a total**: cents taken off after the tax (store money) can make what was paid differ by a look-alike digit too (`$47.87` less `$0.50` Canadian Tire Money is `$47.37`). A receipt logged at the total as read (within a year of its month, not confirmed with other files) and none at the total put right takes it as read (`asLogged` in `src/lib/receipt-scan.ts`): paired at that total, no misread flag, the sum flagged as not adding up, and confirmed at what was read. The model is told to read every amount as printed and never adjust one to make them add up. Scans read before this are put right in the app as they load. The Home Depot's `$563.73` is `$563.78`: `$498.92` + `$64.86` (13% to the cent) |
| Store money | any store money or gift card read (`store_money`): it takes the total down, so the sum adds up either way, and a line like `CTM EARNED` read as it would pass unseen. Checked on the receipt, not read again (every Canadian Tire Money receipt would be read twice). Review checks it as it's typed: cleared, it goes |
| Tax rate | GST/HST isn't 13%, 5% or 0% of the subtotal (flagged, never rejected: mixed exempt items land in between) |
| Month | the receipt's date isn't in the month it was filed under (upload or backlog folder) |
| Duplicates | the same file again is skipped by its SHA-256, unless it was never read (then it's read now). Another scan with the same vendor, date and total (as put right, for either) is flagged, unless the two print different times |
| GST/HST number shape | a GST/HST number read in the wrong shape. A receipt with no number (CRA's [SOR/91-45 s.3](https://laws-lois.justice.gc.ca/eng/regulations/SOR-91-45/section-3.html) asks for one from $100 to claim the HST) or no buyer name (from $500) isn't flagged: many receipts don't print them, and the owner chose not to be asked (2026-12-02); scans flagged so before are read without those flags |
| GST/HST number check digit | the number fails the business number's check digit (Luhn): a digit was misread |
| Date order | a date like `11/06/2026` that nothing on the receipt or its filing settles. A date read year first (`26/11/10`, as card terminals print it) is taken so only when that's a likely day: not after the scan, and in the month it was filed under or within about a year of the scan. `17/08/26` is 17 August 2026, not 26 August 2017 (flagged so you can check). The same date printed again with its year in full (`17/08/2026` under the barcode) settles it outright. **The month it was filed under comes first**: of the ways the date can be read (day or month first, year first), and of the other dates it prints for the sale (an order's `Ordered 07/22`, `Delivery 08/25`, `Printed 08/31`), one in that month (the latest, of several, not after the scan) is taken, flagged when the receipt alone says otherwise. Copp's `08/05/2026` filed under August is 5 August; SiteOne's order summary filed under August is 31 August. The filed month's day read in another year is taken in the filed year (a fold through `08/31/26` read as 2008), flagged. A refund's other dates are its sale's, so only its own is read so |
| Reading | low confidence; no total; no date |
| Photo | not a receipt (`not_a_receipt`, the only flag then); blurry, cut off, too dark or glare (`photo_problem`) |

Auto reads again with Sonnet only for a reading that looks wrong: low confidence, a total that doesn't add up, a missing total or date, or a GST/HST number that fails its check digit.

Pairing adds two more flags in the app (`src/lib/receipt-scan.ts`): the logged total was the receipt's subtotal, or the receipt is from the month before or after the one it was logged under.

### Pairing and confirming

A scan pairs with a logged receipt that has no scan yet when:
- its total is within $0.02 of the logged total, or (flagged) its subtotal is,
- the receipt's date is in the logged month (the month either side is allowed, flagged),
- and, if the scan was uploaded under a category, the category matches.

A note that names the vendor or the item makes a pair stronger. The strongest pairs are made first, and each logged receipt pairs only once. A scan that fits two logged receipts equally well is left for you to pick, unless the two are identical, in which case either is right. Pairing runs again whenever the log or the scans change, so a receipt logged after its scan was read gets paired then.

Pairing is strict, so Review's **This is** also lists, below the fits, every other logged receipt with no scan yet from the receipt's month or either side, or within a year of it at the receipt's total (`reviewOptions`), each flagged with what differs. That's how a receipt in another currency finds the entry logged for it in CAD, how a mistyped amount or a scan uploaded under another category finds its entry, and how one logged under the wrong month does. A scan not paired with anything, when something is logged at its total, starts with nothing picked: it's most likely logged already. Confirming onto one logs the receipt's total, or for a foreign receipt the cost in CAD.

A scan that's waiting on nothing (`isStuck`: uploaded but its read was refused, over the day's 300 say, or the app closed before asking; or a read or batch cut off, 10 minutes or 25 hours on) is listed in Review as **not read yet**, with **Read it now** and **Delete scan**.

**Confirm** copies the fields, as you left them, onto the log entry (`receipt`, `scanId`), along with the receipt's total and month. Reading the scan again later, for example with Sonnet, only updates the scan. **What you confirmed is never overwritten.** "Confirm N with nothing to check" confirms every clean pair at once, with Undo.

The log counts CAD. A receipt in another currency asks for what it cost in CAD (the card's charge), filled in with what you logged for it, and the log entry takes that; the receipt keeps its own amounts in its currency.

### Photos that need a look

Each reading also says what's wrong with the photo itself, if anything (`photoProblem`): `not_a_receipt` (no receipt, invoice or payment slip in it at all: what it shows instead goes in `confidenceNote`), `blurry`, `cut_off`, `too_dark` or `glare`. A faded or crumpled receipt in a good photo is `none`.

- **Server:** a photo that isn't a receipt gets one flag, `not_a_receipt`, and nothing else, and Auto never reads it again with Sonnet (a stronger model reads a dog no better). Any other problem adds a `photo_problem` flag; Auto still reads again when the reading itself looks wrong (low confidence and so on).
- **Upload:** the file's line says so (`This photo is blurry`…), with **Replace with a new photo** and **Delete** right there, and a line under the list says how many need a look.
- **Review:** these come first in the queue (red), and nothing pairs them with the log until you say what to do. Not a receipt: **Delete it**, **It is a receipt: read it again** (Sonnet), or **Keep it and type it in**. A bad photo: **Replace with a new photo** (picks one, uploads it filed as the old one was, deletes the old one and reads the new one now), **Read again with Sonnet**, **Keep it and check what was read**, or **Delete**.
- **Keep** sets `kept` on the scan (the app may write it; `firestore.rules`): from then on it's paired and confirmed like any other, its flag still shown as a reminder. One kept that wasn't read as a receipt (or read with no total or date) is offered what's logged as one that couldn't be read is: near what you type and the month it was filed under, with none picked for you, so it isn't added to the log a second time.

### Receipts of several files

A big purchase can come as an invoice of several pages, several A4 invoices, and one small slip from the card terminal that paid for them all. Scan each as a file of its own; the app puts them together (`src/lib/receipt-bundle.ts`), and Review shows them as one receipt with a tab per file.

- **What's read.** Each file is also read for what it is (`documentType`: receipt, invoice, or `payment_slip` for a terminal's slip that shows only the payment) and its page (`page`, `pageCount`: `Page 2 of 3`, 0 when not printed). A PDF of several pages is a whole document (read whole, or cut to its first page), never one page of these: its page is stored as 0, and it's checked as a whole.
- **Pages** go together by the invoice's number (`INV-1043` and `INV 1043` match), or with none, by `Page 1 of 2` and `Page 2 of 2` of the same vendor and day. The same number twice with a total on each and no page printed is the same receipt scanned twice, not pages. The amounts come from the page that prints the total; everything else from the first page that has it.
- **A card slip** goes with the invoices or receipts it paid for when exactly one set of them comes to its amount (or to its amount less the tip it prints: a restaurant bill and its slip). They have to be from the same vendor (the slip's short name will do: `LAKESHORE BLDG SUPPLY`), dated up to 60 days before it, and uploaded under the same category if any. If two sets fit, the one dated the slip's own day is taken when it's the only such; otherwise the slip waits for you to link it.
- **Together**, the invoices' subtotals, GST/HST and totals add up; the receipt is dated the slip's day; the card comes off the slip; the invoice numbers are listed together. A slip for more than the invoices (it paid for others too) is noted and the invoices' total is logged; a slip for less is flagged.
- **Pairing.** If you logged what was paid (the slip's total), the whole receipt pairs with that. If you logged each invoice on its own, each pairs with its own and the slip goes on every one of them. If nothing is logged, confirming adds one receipt at what was paid.
- **Confirming** saves the receipt on one log entry: its lead scan in `scanId`, the others in `linkedScanIds` (up to 20). A card slip can be on several entries; any other scan is on one. **Unpair** takes the whole receipt off its entry, every file with it (a card slip it shares stays on the others), whichever file is shown. **Unlink** in Review takes the file shown off; **Link another file of this purchase** adds one the app didn't put with it. Linking or unlinking starts the form over from the files' readings.
- **Another photo of the same paper** (a second, clearer shot) is one of its files, counted once: same vendor, date, total, page and kind of paper, and then the same number or transaction ID (zeros miscounted in a long one don't count): that settles it whatever times or cards are read, as a weigh ticket prints its time in and out and its card slip its own. Otherwise the same time printed (`time`, read as `HH:MM`; for scans read before it was asked, the time in `dateText`), whatever cards are read (a digit of the mask misread), or with no time or number to say otherwise, the same card on a total of $1,000 or more (SiteOne's `$4,423.22`; one taken after the receipt was confirmed is still shown as **Maybe**, never added in bulk): below that, two coffees at one price the same day share the owner's card too, so the card tells nothing. Different times or numbers are two sales; two transaction IDs are only when no time printed on both says it's one paper (a faded digit of a long ID, or one cut short at the photo's edge, reads one paper's ID as two). A photo is compared with what was confirmed on the receipt, too, not only with its first photo's reading: a total put right on confirming still matches. What one photo couldn't read is taken from the other, and the surer reading leads. One taken after the receipt was confirmed shows first in Review as **another photo of a logged receipt**: **Add to that receipt** links it there (or **Add N photos to their receipts** for all), with Undo. If nothing printed tells it apart (no time or number on both, a time on one only, or two numbers read: a ticket prints several), and it isn't paid with another card, it's offered so only when nothing else logged fits it, as **Maybe another photo**, with a note to compare the photos; the bulk button leaves those out. The vendor may be misread on one (`Sittone` for `SiteOne`) as long as the names share a word that isn't a common one. When the app doesn't see it, **This is** lists **Another photo of: …** for confirmed receipts at its total near its date. Adding a photo either way fills in what the confirmed receipt lacks from it (GST/HST number, receipt number, address, card…), never changing what it has.
- **Paid together, logged one by one, slip not recognized.** When nothing logged is at a scan's total but 2–4 logged receipts of its kind add up to it (in its month or either side, none another vendor's or already holding a card slip), **This is** offers **Paid together: Vehicles · $231.03 + Vehicles · $127.69** (`paidTogether`). That covers a slip read as something else (a slip photographed on top of an invoice page) and invoices confirmed before their slip turned up. Confirming puts the scan on each of them as a linked file, and each keeps its own amount. One with no receipt yet keeps the slip when its own invoice is confirmed later. It's picked for you only when it's the only such set and they're all the scan's vendor (by their receipts, or the scans paired with them); otherwise you pick. Undo takes it back off them all.
- **Checks** on the server stop flagging what belongs to such a receipt: a page before the last with no total, a page after the first with no date, a card slip's GST/HST number, and an invoice and its slip as duplicates.
- **Ledger.** The PDF has a page per file, numbered; the CSV lists every file.

### A logged amount that isn't the total

If what you logged isn't the receipt's total, it won't pair. Two places help:

- **Ledger.** A logged receipt with no receipt on file lists, under it, up to 3 receipts waiting in Review that it could be, each with why: the amount is its subtotal, its total before the tip or before tax, the total of one of its invoices (or a few together), its digits in another order, a decimal place or one digit off, or close to it. They have to be the same kind (a refund for a refund), in CAD, and dated in the logged month or either side. Tapping one opens it in Review with that logged receipt picked; confirming logs the receipt's total.
- **Review.** **This is** lists the logged receipts near the receipt's date with such an amount first, and says what the amount is.

### Refunds

A refund is a log entry with a **negative** amount: log one with **Refund** next to the amount (or the − key), or let confirming its scan add it. The totals everywhere (log, summary, year-end, ledger) are then net of it.

- **Pairing:** a refund scan pairs only with a refund logged as one, never with the sale it refunds (a full refund has the sale's amount).
- **Linking to the sale** (`refundOptions`, `refundLink` in `src/lib/receipt-scan.ts`): Review lists the logged sales it could be for: the same vendor, not after the refund, for at least its amount. It scores them by what the refund prints: the sale's date (+50), the sale's receipt or invoice numbers found in the sale's own number (+40 each, up to 80), the sale's transaction ID (Canadian Tire's `ORIG TRN ID`, the number under the sale's barcode; zeros miscounted don't matter: +100), the same card (+10), and the items both name (+5 a word, up to 15: of two sales that day, the one with the oil filters returned). One sale at 50 or more, clear of the next, is picked; otherwise you pick (or "A sale not in the log"). A sale paired with a scan but not yet confirmed counts, by its scan's reading.
- **Confirming** saves the link (`refundOf`, the sale's entry ID). A refund added to the log takes the sale's category and business.
- **Ledger:** a refund row says "Refund of" its sale (or what it prints about a sale not in the log). The CSV has **Type**, **Receipt number** and **Refund of** columns and a refunds line under the totals; the PDF marks refunds and names their sales.

### Ledger

Ledger filters by year and month, category, business and status:
- **Confirmed:** a scan was confirmed onto the receipt.
- **Needs review:** a scan is paired with it and waiting.
- **No receipt:** neither.

The totals are subtotal, GST/HST and total for the receipts on file (CAD only), net of refunds, with logged receipts that have no receipt on file, and receipts in another currency (at what was logged for them in CAD), shown separately. **CSV** has one row per receipt with the columns CRA asks about. **PDF** opens a printable page with the table, the totals and each receipt's image, which the browser saves as a PDF. PDF receipts are listed by file name, because a page can't embed them.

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
  - A date in the file's name (`IMG_20250314_…`) is when the photo was taken, not the receipt's month, so it never files a receipt. It's kept as the latest date the receipt can have, which settles a date printed either way (`11/03` read as 3 Nov can't be right in a photo taken in March).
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
| Receipts of several files, amount suggestions | `src/lib/receipt-bundle.ts` |
| Ledger, CSV, PDF | `src/lib/receipt-ledger.ts` |
| Screens | `src/components/receipt-scan.tsx`, `src/app/(app)/receipts.tsx` |
| Rules | `firestore.rules` (`receiptScans`, `scanBatches`, `receiptLog`), `storage.rules` |

Tests: `npm test` (checks, pairing, ledger, preparation, response handling, folders), `npm run test:rules`, and `npm run test:functions` (who may scan). No test calls the live API.
