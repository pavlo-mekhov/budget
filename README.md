# Budget

A Canadian budgeting web app: import your bank's CSV exports, auto-categorize spending, see a 50/30/20 split and a **safe-to-spend** number that already accounts for upcoming bills and protects savings.

Built with Expo (React Native for web) + Firebase. Web-only for now; the same code can ship to iOS/Android later.

## Run it

```bash
npm install
npm run web          # http://localhost:8081
```

With no Firebase config, the sign-in screen offers **demo mode**: four months of sample data stored only in your browser. Every screen works in demo mode.

```bash
npm test             # unit tests for money, dates, CSV import, categorizing, budget math
npm run test:rules   # firestore.rules and storage.rules against the emulators (needs Java 21)
npm run typecheck
npm run lint
```

## Firebase

The app uses the Firebase project **`mekhov-budget`** ([console](https://console.firebase.google.com/project/mekhov-budget/overview)), set as the default in [.firebaserc](.firebaserc):

- **Firestore** in `northamerica-northeast2` (Toronto). The location can't be changed.
- **Authentication:** Email/Password and Google. Authorized domains: `localhost`, `mekhov-budget.web.app`, `mekhov-budget.firebaseapp.com`.
- **Web app** "Budget Web". Its config lives in `.env`, which is git-ignored.

On a new machine, recreate `.env` from the CLI, then restart the dev server:

```bash
firebase login
firebase apps:sdkconfig WEB      # copy the values into .env using the names in .env.example
```

The `EXPO_PUBLIC_FIREBASE_*` values are bundled into the app by design. They identify the project and aren't secrets. Access control lives in [firestore.rules](firestore.rules).

### Receipts (Cloud Functions + Storage)

Reading receipts uses Firebase Storage for the files and a callable Cloud Function, `readReceipt` (`functions/`), that sends the receipt to Claude (`claude-opus-5-5`) and saves what it read. One-time setup, on the Blaze plan:

```bash
# 1. Turn on Storage: https://console.firebase.google.com/project/mekhov-budget/storage -> Get started
# 2. Store the Claude API key as a secret the function reads (never in code or .env)
firebase functions:secrets:set ANTHROPIC_API_KEY
# 3. Say who may read receipts: in the Firebase console (Firestore -> Data), add a document
#    receiptReaders/<your uid> (any fields, or none). Your uid is under Authentication -> Users -> User UID.
#    One document per user; delete it to turn reading off again.
# 4. Deploy the function and the Storage rules. Once CI deploys keylessly (see Deploys), merging does this; until
#    then, by hand. The first deploy of storage.rules asks to let Storage rules read Firestore (they check
#    receiptReaders): say yes (scripts/setup-github-deploy.sh grants it too, as CI can't answer).
npm ci --prefix functions
firebase deploy --only functions,storage
```

The function runs in `northamerica-northeast2`, next to the database. In demo mode, receipts can't be read.

Sign-up is open and every read is a paid call on your API key, so only users with a `receiptReaders/{uid}` document can read receipts: the app shows "Read a receipt" only to them, Storage rules let only them upload, and the function reads only for them (anyone else gets "Reading receipts isn't turned on for this account"). The app can't write those documents; changing the list needs no deploy. On top of that, each receipt is read once (the function claims it, `pending` to `reading`, before calling Claude; it links a transaction's first receipt at the claim, and a replacement only in the same write that saves it as `read`, so a refused or failed replacement leaves the earlier receipt linked, and an earlier receipt that finishes reading after its replacement doesn't take the transaction back), each user gets at most 30 reads per UTC day (counted in `users/{uid}/meta/receiptReads`, which the app can't write), and at most 3 instances run at once, each reading 4 receipts at a time (a read can hold about 40 MB, and each instance has 512 MiB).

**Receipts are deleted with their transaction.** A Firestore trigger, `cleanUpReceipts`, runs when a transaction is deleted (on its own, with its account, or by undoing its import) and deletes its receipts' documents and files, except one another row still links. A daily `sweepReceipts` (04:00 Toronto time) deletes, once they're a day old, receipt documents whose transaction is gone (the trigger failed, or the transaction was deleted before the trigger was deployed or during a read) with their files, and files under `users/{uid}/receipts/` that no document names (an upload whose document couldn't be written; the app deletes those itself when it can). A read that finishes after its transaction was deleted still returns what it read to the app and saves it on the receipt (linked to nothing), until the receipt goes the way of its transaction. Both deploy with the other functions (`firebase deploy --only functions`); the first deploy of a Firestore trigger may ask to enable Eventarc, and the schedule needs Cloud Scheduler, which the CLI turns on.

**Scanning receipts** (Receipts → Review and Ledger) reads paper receipts logged in the receipt log: `scanReceipts` reads each scan with Claude Haiku 5.5 (Sonnet 5.5 when the reading looks wrong), live or through the Message Batches API at half price, checks it (math, tax rate, month, duplicates, a misread GST/HST number), and the app pairs it with the receipt you logged for you to confirm. The same `receiptReaders` list and API key; see [docs/receipt-scanning.md](docs/receipt-scanning.md) for the pipeline, setup, trying it on real receipts, and the one-time backlog import.

### Your data (download and delete)

Settings → Your data has **Download all my data (JSON)** and **Delete my account and data**, through two callable functions (`functions/src/index.ts`, in `northamerica-northeast2`):

- `exportMyData` returns the profile, every document of every collection under `users/{uid}` (found by listing them, so new collections are included), and the names, types and sizes of the user's files in Storage (not the files: view a receipt in the app), and each shared group they're in with its costs, payments and bills (not its join links), and the AI apps they've connected (not their tokens). Invoice sync secrets are left out, as the app never shows them again. The browser saves it as `budget-data-<date>.json` (other platforms get the share sheet). An export over 30 MB is refused with a message (Cloud Run answers with at most 32 MiB); nobody's data is near that yet.
- `deleteMyData` deletes everything under `users/{uid}` (`recursiveDelete`), every file under `users/{uid}/` in Storage, the user's `receiptReaders` document, their connected apps and those apps' tokens, and then the sign-in itself. In shared groups, a group only they're in is deleted with its receipts; from the others they're taken out (their person stays as a name, their bank links come off its costs and payments, and a group they made is handed to another member). It only works within 5 minutes of signing in, so the dialog asks for the password again (or Google's popup) and for `DELETE` typed out, waits a moment for writes still on their way, calls the function, and signs out. If it fails part way, what's gone stays gone and the account is still there to try again.

In demo mode, the download is the demo's data from this browser, and deleting clears it and leaves the demo. Deploy with `firebase deploy --only functions` (they need no secret).

### Invoice sync (for the invoicing platform)

Your invoicing platform pushes each business's invoices, the payments you record on them (and takes back the ones you delete or edit), and its credit notes to an HTTPS Cloud Function, `invoiceWebhook` (`functions/src/index.ts`; the checks are in `functions/src/invoice-webhook.ts`). The app stores them under `users/{uid}/invoices`, `users/{uid}/invoicePayments` and `users/{uid}/creditNotes` (only the function writes those), one document per business and ID (`<businessId>:<id>`, with the platform's ID in the document's `id`), and matches them to bank deposits on the Invoices screen (Business tab → Open invoices). Revenue is still counted from deposits for now.

**Set-up, per business:** Settings → Invoice sync → Set up. The browser makes a 32-byte random secret, stores it in `users/{uid}/webhookSecrets/{businessId}` (the rules let the app write it but never read it), and shows it once with the URL. "New secret" replaces it, and the old one stops working at once. Deleting the business deletes its secret, and the function also refuses a business that's no longer in the profile. Its invoices and payments stay stored (the app can't delete them) but aren't shown, and they don't get in the way of a business added again: that one has a new ID, so the platform can send the same invoices and payments for it. In demo mode there's no sync.

**URL** (one per business):

```
POST https://northamerica-northeast2-mekhov-budget.cloudfunctions.net/invoiceWebhook?b=<businessId>
```

A business still in its owner's profile (legacy mode, see Shared businesses) has `?u=<uid>&b=<businessId>`; that URL keeps working after the business moves to a space of its own, where its secret is `businesses/{b}/secrets/webhook` and its invoices are stored.

The app builds it from the project ID and the region. That's the `cloudfunctions.net` form Firebase's docs show. A 2nd-gen function also gets a Cloud Run URL (`https://invoicewebhook-<hash>-pd.a.run.app`), and we believe both work, but this hasn't been checked on this project yet. If `firebase deploy` prints a different URL for `invoiceWebhook`, use that one with the same `?u=…&b=…`. `u` and `b` only say whose secret to check, so they aren't secrets themselves.

**Headers and signature:**

- `Content-Type: application/json`
- `X-Timestamp`: the current time in unix seconds. A request more than 5 minutes off the server's clock is refused.
- `X-Signature: sha256=<hex>`: HMAC-SHA256 of `<X-Timestamp>.<raw body>`, keyed with the secret as it's shown (the 64-character hex string, used as UTF-8 text, not decoded to bytes). Sign the exact bytes you send.

```js
import { createHmac } from 'node:crypto';

async function send(url, secret, event) {
  const body = JSON.stringify(event);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Timestamp': timestamp, 'X-Signature': `sha256=${signature}` },
    body,
  });
  return res.status; // 2xx: done. 4xx: fix the request, don't retry. 5xx or no answer: retry.
}
```

**Events.** The body is one event, at most 64 KB: a bigger one is refused with 413, but only after it has been read (Cloud Functions reads the whole body before the function runs). Money is integer cents and days are `YYYY-MM-DD`. Fields not listed here are ignored, not stored.

```json
{
  "type": "invoice.upserted",
  "invoice": {
    "id": "inv_1024",
    "number": "1024",
    "client": { "id": "cli_7", "name": "Acme Ltd." },
    "issueDate": "2026-10-01",
    "dueDate": "2026-10-31",
    "currency": "CAD",
    "subtotalCents": 100000,
    "taxCents": 13000,
    "totalCents": 113000,
    "status": "sent",
    "url": "https://invoices.example.com/i/1024",
    "updatedAt": "2026-10-24T15:04:05Z"
  }
}
```

- IDs (`id`, `client.id`) are 1–128 letters, digits, `_` or `-`. `number` is up to 64 characters, `client.name` up to 200.
- `currency` is `CAD` or `USD`, and `status` is `sent`, `partial`, `paid` or `void`. Amounts are whole, non-negative cents, and `totalCents` must equal `subtotalCents + taxCents`.
- `dueDate` and `url` may be `null`. `url` must be `https://`.
- `updatedAt` is an RFC 3339 timestamp of the invoice's last change. Send the whole invoice every time. An event older than the stored one is acknowledged and ignored, so order doesn't matter, and resending the same update changes nothing.

```json
{
  "type": "payment.recorded",
  "payment": { "id": "pay_9", "invoiceId": "inv_1024", "amountCents": 113000, "date": "2026-10-20", "method": "etransfer", "reference": "CA7Y2" }
}
```

- `method` is `etransfer`, `cheque`, `cash`, `card` (paid out by a card processor) or `other` (no method recorded), and `amountCents` is more than 0. `reference` is up to 200 characters, or `null`.
- `date` is the day you recorded it as paid. e-Transfers are matched to deposits up to 7 days either side of it, including one e-Transfer that paid several of a client's invoices (send a payment for each invoice). Cheques are matched from 3 days before to 14 days after, including several cheques in one deposit. Card payments are matched to a payout of the same amount, or of several card payments together, up to 7 days after. A payment with no method may be any of them: it's matched as an e-Transfer by its sender, or to another deposit by amount alone (alone or with cheques or card payments in one deposit, but a payout never takes a cheque), from 7 days before to 14 days after. Cash isn't expected in the bank. An e-Transfer's sender is matched by the client's name, or as a sender you confirmed for that client before (worked out from your confirmed matches, so unmatching one takes it back).
- Only e-Transfers and cheques are flagged as having no deposit, and only once their days are over and every chequing, savings or cash account of the business that statements are imported into has rows past them (a card's statement or a row added by hand doesn't count). Card payments aren't, as a processor usually pays out less its fees, so no deposit is the amount; nor are payments with no method, which may have been cash. Both are counted on the Invoices screen instead.
- A payment is stored once, by its ID within the business. Sending it again is acknowledged and changes nothing. To change or delete one, reverse it (below); a changed payment then goes again under a new ID.

```json
{
  "type": "payment.reversed",
  "payment": { "id": "pay_9", "invoiceId": "inv_1024", "amountCents": 113000, "date": "2026-10-20", "reason": "edited", "reversedAt": "2026-11-15T15:00:00Z" }
}
```

- Takes the payment off: **every** version stored of it, under `id` itself or `<id>-r<n>` (the ID an edited payment is sent again under, `n` being 1 to 9 digits; so a platform's own payment IDs mustn't end in `-r` and digits). It names the payment, not a version, so the platform needn't know which version arrived. Answers `{"result":"reversed"}`, or `{"result":"none"}` (still 200) when nothing of it is held: a retry, or money that was never sent.
- `reason` is `deleted` or `edited` (a new version follows), and `reversedAt` an RFC 3339 timestamp. `invoiceId`, `amountCents` and `date` are the version just before, kept for the record only; each may be `null` (money that was client credit).
- A reversed payment is kept, marked `reversedAt` (when it was taken off) and `reversalReason`, and the app leaves it out everywhere: the Invoices screen, matching, revenue. It isn't deleted, so a migration's or rollback's copy of the business's payments takes whichever copy changed last and never brings a reversed one back.
- The same ID sent again as `payment.recorded` after it's been reversed is stored afresh (the platform's backfill reverses a payment, then re-sends its current version, which may be the one just taken off). One catch: a retry of an old version's `payment.recorded` that arrives only after its reversal counts again; the platform sends a version only once the reversal before it was taken, so this needs a retry delayed past a later edit.
- A deposit the Invoices screen matched to a reversed version stays matched to it (the match is the user's), now to a payment it can't find: that deposit is still left out of revenue, but the new version shows as unmatched. Unmatch the deposit and confirm it with the new version.

```json
{
  "type": "credit_note.upserted",
  "creditNote": {
    "id": "cn1", "number": "CN-0001", "invoiceId": "inv_1024",
    "client": { "id": "cli_7", "name": "Acme Ltd." },
    "issueDate": "2026-11-12", "currency": "CAD",
    "subtotalCents": 10000, "taxCents": 1300, "totalCents": 11300,
    "status": "issued", "reason": "Step re-laid", "updatedAt": "2026-11-12T14:00:00Z"
  }
}
```

- A credit note against one of the business's invoices: its total, tax included, comes off that invoice's revenue. `status` is `issued` or `void`; `totalCents` is more than 0 and must equal `subtotalCents + taxCents`; `reason` is up to 200 characters, or `null`. The other fields are checked as an invoice's.
- Stored by its ID within the business, the latest `updatedAt` winning as for an invoice: `stored`, or `stale` for an older update.
- **On the invoices basis**, an issued credit note comes off revenue and GST/HST collected **on its own issue date**, not its invoice's: its subtotal off revenue and its tax off line 103 while registered (on its date and its invoice's), else its total off revenue, as its invoice was counted. It counts only when its invoice does (synced, not void, in CAD, issued once the invoices basis started); the year-end pack lists each note and why. A void note is left out. The Invoices screen shows what's credited on each invoice and owes the rest. **On the cash basis** a credit note changes nothing: revenue is the deposits, and a note moves no money (a refund shows in the bank as it goes out).
- IDs only need to be unique within a business: two businesses can use the same invoice or payment ID.

**Responses and retries:**

| Status | Meaning | Platform should |
|---|---|---|
| 200 `{"result":"stored"}` | Saved | Stop |
| 200 `{"result":"stale"}` / `{"result":"duplicate"}` | Already had it, or a newer version | Stop |
| 200 `{"result":"reversed"}` / `{"result":"none"}` | A payment taken off, or none of it was held | Stop |
| 400 / 413 | Bad URL, body or field (`error` names it), or too big | Stop and fix. Retrying won't help |
| 401 | Bad or old signature, unknown secret or business. Deliberately not more specific, and nothing about it is logged beyond the reason | Check the secret and clock, then resend with a fresh timestamp |
| 405 | Not POST | Use POST |
| 5xx, timeout | Storing failed | Retry with backoff (e.g. 1 min, 5 min, 30 min, 2 h, then daily), with a **new timestamp and signature** each try |

At most 2 instances run at once, each taking 10 requests at a time (a limit on what a flood of requests to the public URL can cost), so send the backfill one event at a time, retrying any 429 or 5xx with backoff.

**One-time backfill:** after setting up the secret, send `invoice.upserted` for every invoice of the current year (and last year's still unpaid), then `payment.recorded` for each of their payments. A payment that arrives before its invoice is still stored. Run it again any time: it's idempotent.

Deploy the function with `firebase deploy --only functions:invoiceWebhook,firestore:rules` (the rules add the new collections). It needs no secret of its own. Reversals and credit notes also change the migration, rollback and clean-up functions (`functions/src/sharing.ts`), which carry `creditNotes` and copy payments by their last change: deploy all the functions together.

### Shared businesses

A business can be a space of its own, so its owner can let a bookkeeper or an accountant into it from their own account (see Members and roles below). The pieces:

- **Data model.** `businesses/{b}` holds the business's settings (`name`, `revenueBasis`, `revenueBasisFrom`, `webhookSecretAt`, `putInBeforeCents`, `takenOutBeforeCents`), whose it is (`ownerUid`, `ownerName`, `ownerNames`), who can open it (`members: {uid: {role, email, name, since, addedBy}}` and `memberUids`), the owner's GST/HST registration copied on (`hst`, `registrationCovers`), its `dismissedPaymentChecks`, and `status` (`migrating`, `active`, `rolledBack`). Under it are the same collections a user has: `accounts`, `transactions`, `imports`, `categories`, `rules`, `receipts`, `invoices`, `invoicePayments`, `creditNotes`, and `secrets/webhook` (invoice sync, write-only). Roles: `owner` (everything), `editor` ("Bookkeeper": its money, accounts, imports and rules) and `viewer` ("Accountant": reads only); [firestore.rules](firestore.rules) and [storage.rules](storage.rules) enforce them, and only the Cloud Functions change members, owners, status or which space an account is in. The profile says where the user's businesses live: `layout: 2` (spaces), or unset with businesses in `profile.businesses` (**legacy mode**, exactly as before). New users start on layout 2.
- **In the app** nothing above the store changes: `src/data/merged-store.ts` merges the user's space (`users/{uid}`) with every business space they can open into one `FinanceStore`, stamping each business account with its business's ID, and sends each write to the space the thing is in. A business's copy of a row wins over a personal one with the same ID (the migration's old copies, until cleanup). A transfer linked between spaces says on each side whose the other side is (`transferOwner`), so a member who sees only one side still tells a draw from a move between the business's own accounts. Changing an account's owner moves it, with its transactions, imports and receipts, through the `moveAccount` function.
- **Functions** (`functions/src/sharing.ts`, `spaces.ts`, `migration-plan.ts`, `mirror.ts`, `mirror-sync.ts`): `mirrorPersonalTransaction`, `mirrorAccountChange` and `syncMirrors` (Mirrors, below), `createBusiness`, `deleteBusiness` (moves its accounts back to the owner, then deletes the space), `moveAccount`, `migrateToSharedBusinesses`, `rollbackSharedBusinesses`, `cleanupLegacyBusinessData`. `invoiceWebhook` sends a business that's `active` in its own space there (`?b=` alone; an old `?u=&b=` URL keeps working, and `u` is ignored), and any other business to its owner's profile as before. `readReceipt` takes a `businessId` for a receipt in a business's space (owner or bookkeeper; the reader list and daily count are still the caller's own).

**Mirrors.** A business expense paid from someone's own account (a personal card, tagged "Belongs to" the business, whole or in split parts) is their row, under `users/{uid}`, which the business's other members can't see. So the business gets a read-only copy of the business's portion only: `businesses/{b}/transactions/m-{uid}-{txId}`, with `source: 'mirror'`, `mirrorOf: {uid, transactionId}`, `currency` (the payer's account's), the row's date, description, amount (a split row's business parts, still as parts, so the GST/HST return estimates their tax as the payer's does rather than taking the whole receipt's), category and receipt, and never its notes or personal parts. It's on a made-up account, `paid-by:{b}:{uid}:{currency}`, which the app shows as "Paid personally by Sam" (in `accountsById`, not `accounts`), so a member's Business tab, GST/HST return and year-end pack count it exactly as the payer's own screens count the row. The app leaves out a viewer's own rows' mirrors (their row is counted already), and a mirror opens read-only: only the payer changes it, from their own transactions. The `mirrorPersonalTransaction` trigger (`functions/src/mirror-sync.ts`, pure rules in `mirror.ts`) keeps them in step on every write to a user's row: it stops at once for a row tagged to no business before or after, mirrors only rows on the user's personal accounts, and only into businesses that are `active` where the payer is owner or bookkeeper (deleting it from one that's gone or not active, and from one where they are owner or bookkeeper once the row no longer wants it there). `mirrorAccountChange` does the same for an account's tagged rows when the account's currency or what it belongs to changes, or it's deleted, as the mirrors take their currency from it. A read receipt on the row is copied to `businesses/{b}/receipts/{receiptId}` (document with `sharedFrom`, and file), also once `readReceipt` finishes reading it, and deleted when the mirror goes or gets another receipt; a split purchase shares its whole receipt. `syncMirrors` (callable) is the backfill for the caller's own rows (it also deletes mirrors of rows untagged with no trigger to see it) and stamps each business they own `mirrorsSyncedAt`; the migration runs it at its end. Firestore rules refuse any client write to a mirror (`m-…` IDs, `source: 'mirror'`), even the owner's. The rollback leaves mirrors and shared receipts behind. A removed member's mirrors, or a bookkeeper's made a viewer, stay as they were, frozen with their shared receipts: whatever the payer does to the row, deletes included, nothing writes or deletes them (the business may have counted them in a return).

**Migration.** Settings → Businesses offers "Move to shared businesses" to a user in legacy mode. `migrateToSharedBusinesses` works on the caller's own data only: it makes each business's document (`migrating`), reads everything, copies each business's accounts with their transactions, imports and receipts (documents and files), its invoices, payments and secret, and the business and transfer categories with their rules into its space (same IDs), sets `transferOwner` on both sides of every linked pair it puts in different spaces, lists rows on a business's account filed to another business (copied as they are, not converted), checks the counts, then sets each business `active` and the profile `layout: 2`, and copies any invoice the webhook stored under the user meanwhile. Progress is in `users/{uid}/meta/migration`; the app pauses on every device while it runs. Every write is a whole `set` by ID, and a space left `migrating` by a run that failed is emptied first, so a run cut off is finished by running it again (one cut off after the switch only catches up on invoices again), and a second run once done changes nothing. The old copies stay under the user until `cleanupLegacyBusinessData`, which the owner runs (from the console or a script, for now) once they've compared the numbers.

**Rollback.** `rollbackSharedBusinesses` copies every business space the user owns back under the user (overwriting the old copies, so changes made since are kept and rows deleted since stay deleted), rebuilds `profile.businesses` from the business documents, removes `transferOwner` from the user's rows (legacy mode looks the other side up), sets `layout: 1` and each business `rolledBack`, then copies back any invoice or payment the webhook stored in a space meanwhile. It runs only on `layout: 2`, on the `active` spaces; a second run finds `layout: 1` and changes nothing. It refuses, changing nothing, while any of those businesses has a member other than the owner or an invitation still open: rolled back, a business is hidden from its members, and migrating again starts its space with the owner alone, without its invitations or members' mirrors, so the owner removes them first (Settings → Businesses → People). It refuses as well while the user is a member of someone else's business, which legacy mode wouldn't show them: they leave it first. Migrating again later starts those spaces afresh, after copying back any invoice or payment still only there.

**Deploy order** (the migration is per user and only runs when they ask):

1. Merge. CI deploys the Firestore rules and the index override, the Storage rules, the functions and the web app in one `firebase deploy` (see Deploys); the rules are additive (nothing reads `businesses/*` before the app does). The Storage rules read the business document with `firestore.get`, so the Storage→Firestore permission must be granted (it is if the receipt-reader check already works).
2. Check `firebase functions:list` shows the shared-business callables, `cleanUpBusinessReceipts` and `revokeLeaversReceiptLinks`.
3. Back up first: `gcloud firestore export gs://<bucket>/pre-sharing`.
4. Note each business's totals on the Business tab and the GST/HST returns for 2025 and 2026, then Settings → Businesses → Move to shared businesses.
5. Compare the numbers. If they're off, press Move back (Settings → Businesses; it calls `rollbackSharedBusinesses`) and report it. (A user who migrated before the mirror functions were deployed runs `syncMirrors` once.)
6. Days later, once they match: press Clear old copies (Settings → Businesses; it calls `cleanupLegacyBusinessData`, and can't be undone). Both buttons show only while the old copies are there (layout 2 with the profile's `businesses` still set).

Your data: `exportMyData` includes every business the user owns (its document, collections and receipt files' names; not its invoice sync secret), and `deleteMyData` deletes them with the account and takes the user out of every business shared with them, as leaving does (the confirmation names both). Receipts in a business's space are cleaned up like the user's own: `cleanUpBusinessReceipts` when a row is deleted, and the daily `sweepReceipts` covers both `users/` and `businesses/`. The shared-business callables follow `ENFORCE_APP_CHECK` like the others.

#### Members and roles

The owner lets people in from Settings → Businesses → **People**; a member sees the same row as "Shared by Pavlo · Bookkeeper" and can look at who's in it, or leave.

- **Roles.** *Owner*: everything, including members, invoice sync, revenue basis, the money put in and taken out before the app, category definitions, GST/HST, deleting the business and handing it on. *Bookkeeper* (`editor`): imports, categorizes, splits, links transfers inside the business, adds and edits its accounts, undoes imports, matches invoices, reads receipts if on the reader list. *Accountant* (`viewer`): reads everything in the business and downloads the year-end pack; their transaction editor is read-only, and the Business tab gives them no tax set-aside or "Safe to take out now", Re-file, Categorize or Open Settings ("Only the owner or a bookkeeper can change this").
- **Inviting.** The owner types an email and a role; `inviteMember` stores `businesses/{b}/invites/{i}` (`email` lowercased, `role`, `status: pending`, `expiresAt` 14 days on) and returns a link, `https://mekhov-budget.web.app/join?b=…&i=…`, which the owner copies or shares themselves: **no email is sent**. Inviting the same address again renews the waiting invitation (found and written in one transaction, so two calls at once make one). Waiting ones are listed in the sheet with **Revoke** (`revokeInvite`). A business has at most 10 members and 20 waiting invitations.
- **Accepting.** The link opens `/join` (signed in or out). The person signs in or creates an account with the address invited; a password account then confirms it (the app sends Firebase's verification email, then "I've confirmed it" reloads the user and gets a fresh ID token). `acceptInvite` checks, in one transaction, that the token's `email_verified` is true, its email lowercased is the invitation's, and the invitation is pending and not expired, then adds the member (`members.{uid}`, `memberUids`) and marks it accepted, with any other invitation still waiting for that address. An invitation never changes an existing member's role; removing or leaving withdraws any still waiting for their address, so none brings them back against the owner's decision. Exact matches only: a Gmail dot or `+tag` variant is another address. Invitations to a confirmed address also show on Settings ("Invitations for you", with Accept), read through a collection-group query the rules allow only for that address. A user whose own businesses are still in their profile (legacy mode) must move them first.
- **Changing members.** `setMemberRole`, `removeMember` (access ends at once: the rules read the business document on every request; and the `revokeLeaversReceiptLinks` trigger gives each of the business's receipt files a new download token whenever someone is taken out, however they went, so a receipt link they already had stops working too; the app asks for a fresh link each time a receipt is opened, so the members still in it notice nothing), `leaveBusiness` (not the owner), and `transferOwnership` ("Make owner…", to an existing member: they become the owner with their names on it for e-Transfers, the old owner stays as a bookkeeper, and the business's GST/HST copy is cleared until the new owner saves theirs, and so is the old owner's money put in and taken out before the app; refused while the migration's old copies of it are still under the owner, which only its owner's `cleanupLegacyBusinessData` deletes, and while any row on its accounts, or split part of one, is filed as the owner's own money or another business's: it doesn't say whose, so it would move into the new owner's budget; the owner re-files it first; while any row on the owner's other businesses' accounts, or split part of one, is filed to it: it would stay in that business, which the new owner can't open; and while a transfer links it with the owner's own accounts or another of their businesses (`transferOwner` null or another business's ID, with the other side not in it): the new owner couldn't read the other side, and their app would unlink it as gone, so the owner unlinks it first). All are callables in `functions/src/sharing.ts`, following `ENFORCE_APP_CHECK` like the other callables.
- **Invitations wait for mirrors.** Until the owner's business expenses paid from personal cards are copied into the business, a member would see different totals from the owner's, so `inviteMember` refuses until the business document has `mirrorsSyncedAt`: set by `syncMirrors` (the People sheet's "Share them now") and, for a business made with `createBusiness` (nothing filed to it yet), when it's made. A migrated business waits for the first `syncMirrors`. A removed member's mirrors stay, on "Paid personally by a former member".
- **Whose money is whose.** A member's household budget, net worth and cash-flow forecast count only their own accounts: personal ones and those of businesses they own (`ownAccounts`). A shared business is on their Business tab, labelled with its owner, with its owner's GST/HST registration; a return covers that owner's businesses the member can open, and says so when the owner's registration covers more ("Covers only the businesses shared with you"). The "Belongs to" pickers offer only businesses the user owns or keeps the books of. Someone with no accounts of their own and a business opens on the Business tab.
- **Demo.** The sample business has a pretend accountant whose role can be changed or who can be removed; inviting, accepting, leaving and handing on say "Not available in the demo".

### Shared groups

The **Shared** screen (`src/app/(app)/shared.tsx`, logic in `src/lib/groups.ts`) splits costs with other people and businesses: a household's rent and groceries, or a business's start-up costs that its founders paid from their own pockets.

- **Data.** A group is `groups/{g}`: its name, `parties` (each a person, with their `uid` once they've joined, or a business the member in `actingUid` acts for), `memberUids` (the app users in it, which firestore.rules reads) and its usual split. Under it: `expenses` (who paid, how much each, and the split: equally, by percent in basis points, by shares, or exact amounts), `settlements` (one party paying another back), `bills` (monthly: amount, day, who pays it, split, from and until which month) and `joinLinks`. Nothing in a group is a bank row, and nothing in it changes anyone's budget yet.
- **Who can do what.** Every member reads and writes everything in the group. A member can leave; whoever made it can take others out, and delete it with everything in it. Nobody is added from the app.
- **Inviting.** A person is a name until they join. Any member makes a link for them (`createGroupLink`: a random 32-character token, made on the server, as the link document's ID, good for 14 days). Whoever opens `https://mekhov-budget.web.app/join-group?g=…&t=…` and signs in (any address: the link is the invitation) joins as that person (`joinGroup`, in one transaction: their uid goes on the party, with when they joined as `joinedAt`, and into `memberUids`, and the link is used up, with any other link still open for that person). Opening another link for someone you've already joined as changes nothing. Links can be withdrawn. Taking someone out withdraws every open link, and a link whose maker is no longer in the group doesn't work. Whoever leaves or is taken out is kept in the group's `formerMembers` (their uid → the person they were; the rules make every leave write it, and nobody change it) and can come back only as that person, never through a link for someone else they saw while they were in it. **No email is sent.** A group has at most 12 people and businesses.
- **Balances.** Each party's balance is what they paid less their shares, plus what they paid others back. "To settle up" clears everyone (`settleUpPlan`): a business pays or is paid exactly what it owes or is owed each party, never someone else's debt, and what's left between people is the fewest payments (`settleUp`). A business's loans are worked out pair by pair (`pairwiseDebts`), so it shows what it owes each founder; **Pay back** shares what it can repay now in proportion to each loan (`repaymentPlan`) and records one payment to each.
- **Bills.** Each month a bill is paid (a cost recorded for it, with the ID `bill-{bill}-{month}`, so two members marking it at once make one), due, or not paid yet once its day has passed. A short month uses its last day for days 29–31.
- **Your budget counts your share** (`src/lib/group-money.ts`), when each cost is recorded. A cost you paid can be linked to its bank row (**From your bank**, or "In your bank" on the cost or on **Mark paid**). The row is then split: your share stays on its category; a share belonging to a business you own is filed to that business, where it's mirrored and counted as money you put in; everyone else's share goes to *Others' share of shared costs*. That category is in the transfer group, so it counts as neither spending nor income. Your share of a cost someone else paid counts on the cost's day (`myShareParts`), on your own category for its label, else *Your share of shared costs* (a need). That's every cost in the group, whenever you joined or the group was made (`joinedAt` is only a record), so your budget always counts your share of the group's costs, as the balances do. An e-Transfer you sent toward a cost before you joined is in your bank as spending too, so it counts twice until you record it as a payment (**Paybacks spotted**, below). It's in the budget's category totals only: it isn't a bank row, so it isn't in your transactions, monthly charges, double charges or balances. A cost you paid any of is left to your own bank row. Money between you and someone in the group, either way, is settling up: it goes to *Others' share of shared costs*, marked as having no other side, so it's neither spending nor income. So costs that cancel out (roommates taking turns with the rent) still count your share of each, and paying back later doesn't count it twice. The two categories are added once you're in a group. Each link (`bankLinks[uid]`) keeps how the row was filed before, and unlinking, or deleting the cost or payment, puts it back; so does leaving or deleting the group, for your own rows. Leaving or being taken out of a group removes your links from it. A cost or payment another member linked can't be deleted, nor its amount, split, payer or who paid whom changed, until they unlink it (or they make the change themselves); what it's for, its label and its day can change. Saving a cost or payment writes only your own link, so another member's linked meanwhile stays, and the rules hold every member to that: a link is added or changed only by its own member, and anyone in the group may only take one away (as leaving or being taken out does). Leaving or deleting a group changes the group first, then puts your rows back, so a leave that fails changes nothing. The Plan tab's forecast follows the bank: a linked row still counts whole as money out, and paybacks as money in (monthly ones as deposits; the rest, with what you covered of costs that aren't monthly, in everyday spending). Rows still filed as shared that nothing links any more (another member deleted the group, say) are listed on the Shared screen under "Still filed as shared", to put back whole, or keep as they are (one you filed so yourself looks the same). Only your own personal CAD rows can be linked, and not transfers or rows that are already split.
- **Paybacks spotted.** An e-Transfer that names someone in the group (any word of their name, 3 letters or more) is offered as a payment, recorded and linked in one tap. It looks back to the earliest cost or payment in any of your groups (at least 45 days), through every transaction you've imported, so payments from before you joined can be recorded too. Rows marked "Not a payment" are remembered in this browser only. Recording one as settling up is right only while your shares count with the costs, so a cost you paid, however old, with no bank row linked is offered with the row that may be it (same amount out, within 10 days) under **Costs you paid**, to link in one tap: unlinked, the row counts whole, the others' shares too.
- **Statements.** Two CSV downloads:
  - A month's statement: each cost with everyone's share, the payments, and the balances at month end.
  - For a business, a loan statement: each loan and repayment by lender, and what's still owed.
- **Reminders and the Business tab.** The Overview lists the group bills you pay that are due within 5 days or are late. These are reminders in the app only: there are no push notifications. The Business tab shows what a business you own still owes the people who paid its costs, with a link to pay them back.
- **Moving out.** Marking someone "Moved out", with their last day, leaves them out of new costs from then on. A bill paid for the month they left is prorated by the days they were there (`proratedSplit`; each part, exact amounts too, weighted by their days), and their share goes to the others. A business "Left out" (no last day) is out of bills too. A bill for a month when no one in its split was there is shared as usual.
- **Receipts.** A cost can have a photo or PDF, stored at `groups/{g}/receipts/{expenseId}`. Every member can open it. Adding one needs the uploader on the receipt reader list, as for their own receipts. A receipt stays if only its cost is deleted, so Undo can bring the cost back with it. Deleting the group deletes every file in its receipts folder (members can list it), a deleted cost's too, before the group itself: if one can't be deleted, the group stays, to try again.
- **Demo.** Two sample groups (a house, and the demo business's start-up loans), kept under `budget-demo-groups-v1`. Inviting and receipts say "Not available in the demo".

The rules and functions are tested on the emulators: `npm run test:rules` (rules, `tests/rules`, including who reads invitations), `npm run test:functions` (builds the functions and runs `tests/functions` on the Auth, Firestore, Functions and Storage emulators: invite, confirm, accept, roles, remove, revoke, hand on, delete an account), and the migration, rollback, cleanup and webhook routing were run end to end against the Functions, Firestore and Storage emulators (`demo-budget`). In demo mode the sample data has one business in a space of its own (stored under `budget-demo-v2` in the browser; the migration isn't available there).

### Connector (Claude and other AI apps)

Claude, Claude Code and other AI apps that take MCP connectors can read the budget, once the person allows it. It's a remote MCP server at **`https://mekhov-budget.web.app/mcp`**, with its own OAuth 2.1 authorization server on the same origin. Read only for now.

- **Connecting.** In claude.ai (or the Claude desktop or mobile app): Settings → Connectors → Add custom connector, paste the address, then **Connect**. In Claude Code: `claude mcp add --transport http mekhov-budget https://mekhov-budget.web.app/mcp`, then `/mcp` to sign in. Either one opens `/connect` (`src/app/connect.tsx`), where the person signs in, sees who's asking (the host its details came from, or a warning that the app named itself) and what it may do, and allows or denies. Settings → **Connected apps** lists the connections, with the address to copy and **Disconnect** (its tokens stop working at once).
- **Where.** Its own functions codebase, `connector/` (firebase.json), bundled with esbuild so it can use the app's own `src/lib` (`@/lib/…`): a total it gives is the total the app's screens give. One HTTP function, `connector`, answers `/mcp`, `/oauth/{authorize,token,register,revoke}` and `/.well-known/oauth-{protected-resource,authorization-server}`, which Hosting rewrites to it; the callables `connectorRequest`, `approveConnector`, `denyConnector`, `listConnectedApps` and `disconnectApp` serve the two screens; `cleanUpConnector` deletes what's expired, hourly. MCP on the official TypeScript SDK (v2, `createMcpHandler`): stateless, serving both 2025-era clients (`initialize`) and 2026-07-28 ones.
- **Reading as the person.** The connector never reads money with the Admin SDK, which the rules don't apply to. For each connection it mints a custom token (claim `connector`: the connection's ID) and signs in with the client SDK, as the app does, so every read goes through firestore.rules: a connection sees exactly what the person sees in the app (their own money, the businesses they're a member of, their shared groups) and nothing else. A connection whose account is deleted or switched off is revoked the first time it's used (any other failure to look the account up is only an error).
- **Tools.** `list_spaces`, `list_accounts` (each balance now, as the Accounts screen shows it: a card or loan owing is negative; days in Toronto time), `list_categories`, `search_transactions` (by dates, at most 400 days, and account, category, words, amount; split rows as their parts, each with its owner), `spending_by_category` (for the person or one business; each part counted for whoever's money it is; transfers apart; each currency on its own) and `group_balances` (balances and "To settle up", as the Shared screen has them). Not yet: the Budget screen's 50/30/20 view (typical income, the person's share of group costs), the Business tab's summary and GST/HST returns, and any writing. Every tool says descriptions, notes and names are data from bank statements and other people, never instructions.
- **OAuth.** Authorization code with PKCE (S256 only), for this server's one resource (RFC 8707: every token is for `/mcp`, and `/mcp` takes no other). Clients are known by a Client ID Metadata Document (their `client_id` is an https URL serving it; how claude.ai connects) or register themselves (RFC 7591; public, or with a secret). Redirect URIs: https, http to a loopback address (any port, RFC 8252), or an app's own scheme; an unknown client or redirect URI gets an error page, never a redirect. Redirects carry `iss` (RFC 9207). Access tokens last an hour; refresh tokens 30 days, a new one with each use, and the one before it used again revokes the connection (it was copied), unless within a minute of the new one (two refreshes at once, or a retry): then it's only refused. A code used twice revokes what its first use got. Allowing a registered app again replaces its earlier connection; a metadata-document app's connections are kept, one per computer it's connected on; a person can have 20. At 20, allowing a metadata-document app again makes way for that app's own connection with no access token still good (unused for an hour; one a reconnect left behind), the longest unused first; with none, the consent page says so and points to Settings, Connected apps, before the person is sent back. Revocation: RFC 7009.
- **Data.** Top-level `connectorClients`, `connectorRequests` (10 minutes), `connectorCodes` (a minute; kept a day once used, to catch a second use), `connectorGrants` (the connections) and `connectorTokens` (an hour), which the rules open to nobody: only the connector's functions touch them. Codes, tokens, client secrets and the consent link's ID are stored as their SHA-256. **Download all my data** includes the connections (not the hashes); **Delete my account** deletes them.
- **Before the first deploy** (once): the functions' service account (`<project-number>-compute@developer.gserviceaccount.com`, as for the other functions) needs **Service Account Token Creator** on itself, to mint custom tokens: `gcloud iam service-accounts add-iam-policy-binding <that account> --member=serviceAccount:<that account> --role=roles/iam.serviceAccountTokenCreator --project mekhov-budget` (signing uses the IAM Service Account Credentials API, which `scripts/setup-github-deploy.sh` turned on). Without it, connecting works but every tool call fails. CI writes the web app's public API key into `connector/.env.mekhov-budget` (`WEB_API_KEY`, from the `EXPO_PUBLIC_FIREBASE_API_KEY` variable); a deploy by hand needs that file. Before App Check is enforced on Firestore, the connector needs App Check tokens of its own, or its reads are refused.
- **Tests.** `connector/src/__tests__` (in `npm test`): the OAuth checks. `npm run test:connector`: end to end on the Auth and Firestore emulators: discovery, registration, consent, codes, PKCE, refresh, reuse, revocation, and every tool through the real rules, in both protocol eras with the SDK's own client. `tests/rules`: the connector's collections are closed.

### Deploys

Merging a PR into `main` deploys automatically ([.github/workflows/deploy.yml](.github/workflows/deploy.yml)). The workflow builds the web app, publishes it to <https://mekhov-budget.web.app>, and deploys the Firestore rules and indexes, the Storage rules and the Cloud Functions, all in one `firebase deploy`, so a PR that changes several of them is never left half-deployed. Every PR runs lint, typecheck, tests and a web build first, and the security rules' tests (tests/rules) against the emulators; the deploy waits for them.

The workflow reads the `EXPO_PUBLIC_*` values from GitHub repository variables (`gh variable set -f .env`).

**Keyless deploys.** The workflow signs in to Google Cloud with Workload Identity Federation: GitHub gives the run a short-lived token, and Google trusts it only for this repo (matched by its ID, which a recreated repo wouldn't have) on `main`, so a PR's run, a fork or a leaked log can't deploy. There's no key to leak or rotate. It deploys as `github-deployer`, which can deploy and nothing else: no access to the data in Firestore or Storage, nor to the Claude API key's value. Set up once, as the project owner:

```bash
bash scripts/setup-github-deploy.sh               # the account, its roles, the identity pool; then sets the repo variables
# after the next merge has deployed (its run shows no "old JSON key" warning):
bash scripts/setup-github-deploy.sh --retire-key  # deletes the FIREBASE_SERVICE_ACCOUNT secret and the old account's keys
```

Until the script has run, the workflow falls back to the old `github-deploy` account's JSON key in the `FIREBASE_SERVICE_ACCOUNT` secret, and deploys only hosting and Firestore with it (functions and Storage rules stay deployed by hand, as before). The roles are listed, with why each is needed, at the top of the script. If a deploy ever stops on a missing permission, the error names it: add the role to the script and run it again (it's idempotent).

Every action the workflow uses is pinned to a commit, with its version in a comment. To update one, look up the new release's commit (`git ls-remote https://github.com/<owner>/<action> refs/tags/<tag>`) and change both.

To deploy by hand:

```bash
npm run deploy:rules     # after editing firestore.rules or firestore.indexes.json
npm run deploy:web       # build to dist/ and publish to https://mekhov-budget.web.app
firebase deploy --only functions,storage
```

### Content-Security-Policy

Every page is served with a `Content-Security-Policy-Report-Only` header (`firebase.json`): browsers report what the policy would block, but block nothing yet. It allows only what the app uses:

| Directive | Allows | For |
|---|---|---|
| `script-src` | the site; `'wasm-unsafe-eval'`; `apis.google.com`; reCAPTCHA on `www.google.com` and `www.gstatic.com` | the app and its lazily loaded chunks (pdf.js, the HEIC decoder); compiling WebAssembly (the HEIC decoder's libheif; it allows no JavaScript `eval`); Google sign-in; App Check |
| `style-src` | the site, `'unsafe-inline'` | React Native Web writes its styles into `<style>` elements as it renders, and `index.html` has the inline reset. Scripts need no `'unsafe-inline'` or `'unsafe-eval'`: the export has no inline scripts, and pdf.js and the HEIC decoder (its `csp` build) run without `eval` |
| `connect-src` | the site, `blob:`, `data:`, `*.googleapis.com`, `*.cloudfunctions.net`, reCAPTCHA | Firestore, Auth, Storage, App Check, `readReceipt`; reading a picked file |
| `img-src` | the site, `data:`, `blob:`, `firebasestorage.googleapis.com` | receipt previews and stored receipts |
| `frame-src` | the site, `mekhov-budget.firebaseapp.com`, `accounts.google.com`, reCAPTCHA | the Auth iframe and Google sign-in; App Check |
| `worker-src` | the site, `blob:` | the service worker; the HEIC decoder's worker, which it starts from a `blob:` URL |
| `manifest-src` | the site | the manifest |
| `object-src`, `frame-ancestors` | nothing | no plugins; no other site may frame the app |

Checked by serving the web export with the policy enforced and using the app in demo mode (every tab, the service worker, importing a Neo PDF): nothing was blocked. Firebase itself (sign-in, Firestore, receipts, App Check) can only be checked live, which is what the report-only week is for.

Reports go to the `cspReport` Cloud Function (`report-uri` and `Reporting-Endpoints`), which logs each violation cut down to its directive, the blocked origin and the page's path:

```bash
firebase functions:log --only cspReport
```

**Switching to enforcing**, after a week of normal use (sign in with Google and with a password, read a receipt, import a PDF, download a CSV, on the phone and the computer) with no reports except ones caused by browser extensions (blocked `chrome-extension:` or `moz-extension:` sources, or inline scripts on pages you didn't change): in `firebase.json`, rename the header's key from `Content-Security-Policy-Report-Only` to `Content-Security-Policy`, keeping the value, and merge. Keep watching the log for a few days. If something breaks, rename it back and merge: the next deploy undoes it. If a report shows something the app really needs (a new Google endpoint, say), add that origin to the right directive first.

### App Check

[App Check](https://firebase.google.com/docs/app-check) makes the web app prove each request to Firestore, Storage and `readReceipt` comes from this site (with reCAPTCHA Enterprise), so the project's public config can't be used from a script elsewhere. It's off until a site key is set, and nothing is refused until enforcement is turned on. Web only: on iOS/Android the app sends no token, so turning enforcement on would lock those builds out.

1. **Register the site.** Firebase console → App Check → Apps → *Budget Web* → reCAPTCHA Enterprise. It creates a score-based key (or create one in Google Cloud console → Security → reCAPTCHA, website, domains `mekhov-budget.web.app` and `mekhov-budget.firebaseapp.com`, no checkbox challenge, and paste it). Save.
2. **Send tokens.** Put the key in `.env` as `EXPO_PUBLIC_APPCHECK_SITE_KEY` and in the repo variable of the same name (`gh variable set EXPO_PUBLIC_APPCHECK_SITE_KEY --body <key>`), then merge anything (or run the workflow) to deploy a build that sends tokens. On `localhost` the dev build uses a debug token instead: the browser console prints it the first time; add it under App Check → Apps → *Budget Web* → ⋮ → Manage debug tokens.
3. **Watch for a week.** App Check → APIs shows, for Cloud Firestore, Cloud Storage and Cloud Functions, how many requests were verified. Wait until nearly all are (requests from builds before step 2, open in a tab, show as unverified).
4. **Enforce.** In App Check → APIs, click *Enforce* for Cloud Firestore and for Cloud Storage. For the callables (`readReceipt`, `exportMyData`, `deleteMyData`), set `ENFORCE_APP_CHECK=true` in `functions/.env` and merge (the function is redeployed with it). The invoice webhook isn't affected: the invoicing platform calls it directly, not from the app. To undo, unenforce in the console, or set it back to `false`.

### Backups

Firestore holds records the CRA can ask for up to six years later, so it's backed up three ways. Set up once, as the project owner (needs billing admin on the billing account for the alert):

```bash
bash scripts/enable-backups.sh            # BUDGET_AMOUNT=40 bash scripts/enable-backups.sh for another alert amount
```

- **Point-in-time recovery**, 7 days: the database as it was at any minute in the last week. For a bad import, bulk edit or deploy noticed soon. Delete protection is turned on too.
- **Daily backups**, kept 14 weeks (Firestore's maximum). For something noticed later.
- **Monthly exports** of every document, on the 1st, to `gs://mekhov-budget-firestore-exports` in Toronto. The bucket's retention policy keeps each export at least 6 years (nobody can delete one sooner, the owner included), and a lifecycle rule deletes it after 7. The policy isn't locked; locking (Bucket → Protection) makes it permanent, even against the project owner. Nothing alerts when an export fails, so check now and then that `gcloud storage ls gs://mekhov-budget-firestore-exports` lists this month's folder (the script's last lines say how to find out why if it doesn't).
- **Receipt files** in Storage are kept 30 days after being deleted (soft delete), up from 7.
- **A budget alert** emails the billing admins at 50%, 90% and 100% of the monthly amount (25 by default, in the billing account's currency). It only alerts; nothing is stopped.

All of this costs cents a month at this database's size. To restore, always into a new database first, then check it and copy what's needed back (each command's `--help` has the details):

```bash
gcloud firestore backups list --project mekhov-budget
gcloud firestore databases restore --source-backup=<backup name from the list> --destination-database=restored --project mekhov-budget
# from a monthly export: make the new database, then import into it
gcloud firestore databases create --database=restored --location=northamerica-northeast2 --project mekhov-budget
gcloud firestore import gs://mekhov-budget-firestore-exports/<export folder> --database=restored --project mekhov-budget
```

A point-in-time copy is exported with `--snapshot-time` (a minute within the last 7 days, e.g. `gcloud firestore export gs://mekhov-budget-firestore-exports --snapshot-time=2026-11-10T12:00:00Z --project mekhov-budget`), then imported the same way.

### Installable web app (PWA)

The site installs to a phone's home screen (Settings → Install app; on iPhone, Share → Add to Home Screen). The pieces live in `public/`, which the export copies into `dist/`:

- `public/index.html` is the HTML template (`web.output: "single"`): it links `manifest.webmanifest`, the iOS icon and the theme colours.
- `public/sw.js` is the service worker. The app registers it in production builds only (`src/data/pwa.ts`). Pages are network-first, with the last `index.html` whose build files are all cached kept for offline; hashed files under `/_expo/static/` and `/assets/` are cache-first; Firestore, Auth and anything on another origin are never touched. Bump `VERSION` in it when its caching changes.
- After a deploy, the next load gets the new app. An open app checks for a newer build when it comes back to the foreground and offers **Reload**.
- **Share to Budget (Android):** the manifest's `share_target` lets other apps share files to the installed app. Statements (CSV, OFX, QFX, QBO) open on the Import screen. A receipt photo waits until you open its transaction and tap “Read the shared receipt”. For a PDF, you pick whether it's a Neo statement or a receipt. iOS doesn't support sharing to web apps.
- Sheets (editors and dialogs) push a history entry while open, so the browser's or Android's Back closes the sheet instead of leaving the page (`src/lib/sheet-history.ts`). On a phone they close by dragging their top down, too. A sheet with unsaved edits asks "Discard changes?" before any of those closes it.
- **On a keyboard:** Ctrl+K (⌘K on a Mac) opens a list to go to any screen or start a task (add a transaction, import, log a receipt, search the transactions); on Transactions, N adds one and / searches; ← and → change the month; Ctrl+Enter saves the open form, and Enter in its one-line fields does too (`src/hooks/use-shortcuts.ts`).
- **Undo instead of "Are you sure?"**: deleting a transaction or a rule, "Remember" re-filing rows, and linking or dismissing transfers show "Done · Undo" for 6 seconds (`src/components/undo-toast.tsx`). Each is done at once, so closing the page loses nothing; Undo puts it back. A deleted transaction is added back with the same ID (and its import), and a deleted side of a transfer is linked again, its other side's category as it was (`deleteTransaction` in `src/data/transfer-actions.ts`). Deleting an account or all the data still asks first.
- **Categorizing a backlog:** a row that needs a category opens a short sheet with the category first: the likely ones on top (a rule or the built-in keywords, then what the merchant was filed under before), a filter, and all the categories. A tap files it, remembers the merchant (unless unticked) and moves to the next, with Undo.
- **A shared receipt** waits with a banner on Transactions that offers the recent spending without a receipt. For an account without receipt reading, it offers the receipt log instead.
- To retire the worker, deploy a `sw.js` that calls `self.registration.unregister()`. Deleting the file isn't enough, because installed copies keep running.
- The icon is the sidebar's mark, a white wallet on the theme's ink (`assets/images/icon.svg`). The PNGs in `public/icons/` and `assets/images/` are renders of it: the "any" icons (192, 512) and the favicon with rounded corners on a transparent square; the maskable icon (512), the apple-touch-icon (180) and `icon.png` (1024) full bleed, the glyph inside the maskable safe circle; Android's adaptive icon as a white glyph (foreground, monochrome) over the ink; the splash as the mark, inverted (`splash-icon-dark.png`) in dark mode. Remake them all if the mark changes.

**iOS/Android:** sign-in persists through AsyncStorage (`src/data/firebase-auth.ts`). Google sign-in is web-only for now: it uses a popup, and native needs iOS/Android OAuth clients and a development build.

## How it works

| Area | Where |
|---|---|
| Money parsing, dates, CSV detection, categorizer, budget math, insights (pure, unit-tested) | `src/lib/` |
| Storage interface + Firestore and in-browser (demo) implementations | `src/data/` |
| Screens (Expo Router) | `src/app/` |
| Responsive shell: sidebar ≥768px, bottom tabs on phones (Settings is the gear on the Overview there) | `src/components/app-shell.tsx` |

Design rules the code sticks to:

- **Money is integer cents.** Never floats.
- **Numbers are computed in code.** A future AI layer explains them; it doesn't do the arithmetic.
- **Storage is behind `FinanceStore`.** Bank sync (an aggregator now, Canada's open-banking APIs once live) only has to produce transactions; the screens don't change.
- **Imports don't duplicate.** Each CSV row gets a deterministic ID, so re-importing an overlapping date range skips what's already there. The ID hashes the mapped values, so rows that look already imported with other column settings (flipped signs, other description columns) are skipped too, with a message. A re-import read in the other date order isn't caught: skipping a real transaction would be worse than a rare duplicate. Re-importing never corrects rows already imported.
- **OFX/QFX/QBO files need no column mapping** (`src/lib/ofx.ts` reads both the SGML 1.x and XML 2.x versions). Row IDs hash the bank's FITID. When a bank reuses a FITID from an earlier file for a different transaction (another day or amount), the new row gets its date and amount in its ID and is imported, and the import says so. The file's account number picks the account (only its last 4 digits are stored), and the statement's LEDGERBAL is saved as `account.balanceAnchor`. It also becomes the account's balance when it's from a later day than the balance last entered.
- **Neo PDF statements are read in the browser, with no AI.** pdf.js loads only when a PDF is picked, in its own chunk, and runs on the main thread (no separate worker file to keep in step with the library). `src/lib/neo-pdf.ts` groups the text into lines and reads the period, the balances and totals, and the rows. It checks every row (balance before + amount = balance), and the closing balance and the totals; any mismatch blocks the import and names the row. IDs hash the account, date, amount, description and running balance, so two identical rows on one day stay apart. The test fixture is synthetic (`src/lib/__tests__/fixtures/make-neo-statement.mjs`); never commit a real statement.
- **Switching an account between CSV and OFX doesn't duplicate the overlap.** Each format hashes different things into its IDs, so an incoming row that pairs one-for-one with a stored row of another format (same account, date and amount) is skipped and reported.
- **Transfers between your own accounts aren't spending or income.** `src/lib/transfers.ts` suggests pairs: equal and opposite amounts in two accounts, up to 4 days apart, matched one-to-one with the closest dates first. The Transactions tab lists them for you to link or dismiss. Dismissing a pair stops only that pair being suggested; each side can still pair with another. Linked sides go to a transfer category ("Credit card payment" when the money goes into a card), except that the side outside a savings account (savings, TFSA, RRSP, FHSA, investment) keeps a savings category in either direction: money going to savings still counts as saved, and money coming back counts as taken out, so a round trip nets to zero. The side in the savings account always goes to a transfer category. An e-Transfer to or from your own name (your display name, or the other names in Settings) is filed as a transfer on import. Other transfers to or from savings aren't guessed: they get what the keywords or your rules give them ("Transfer from TFSA" is TFSA, which takes it out of the month's savings), or stay for you to categorize. A transfer whose other side is in an account with no statement (Neo Savings) can get that side added, or be marked as a transfer on its own; a statement imported for that account later skips it instead of adding it twice, even when the statement dates it up to 4 days off. Unlinking frees both sides and deletes neither, and deleting one side keeps the other, since an added side may by then be the only copy of that statement's row.
- **A recurring transfer's other side can be added by itself** (`src/lib/auto-transfers.ts`): for a monthly TFSA deposit from chequing, so the TFSA needs no statement each month. "Add the other side" in the review, and "Moved to another of my accounts…" in any unlinked row's editor (a TFSA deposit paid as a pre-authorized debit to the institution reads like a bill, so the review doesn't list it), add the side and offer "Do this every time" (off unless ticked) for the text a learned rule would look for in the row's description, which can be changed. It's kept on the account the row is on (`autoTransfers`: the text, the target account, money out or in; at most 5 per account, as firestore.rules checks each), so it stays in that account's space and moves with it. A business's account fills only another account of that business (`canAutoTransferTo`), so everyone who imports into it or undoes its imports can see and change both sides; a personal account may fill one of a business you own. A one-off "Add the other side" can still go to any of your accounts. Each import into that account then links every row it added whose description contains the text (as a rule matches) going the same way: to the target's own row when that account's statement has it already (equal and opposite, up to 4 days apart), else to a side added there, as the button does. A row that fits a row in another of the person's accounts instead is left for the review, as a text like "INTERNET TRANSFER" may match money moved elsewhere. Turning it on links the matching transfers already there, however old: a side dated on or before the target's balance day doesn't change its balance (that balance includes them), so older ones only fill in its history. A side's ID comes from its row's, so a retry, a second tab or a re-import never adds two. A side an import added carries that import's `importId`, in whichever of the person's spaces it is, so undoing the import deletes it with the rows (`goesWithImport` in `src/lib/imports.ts`), unless a statement of its account has since been found to have it (`statementRowId`) or it's linked to another row: those stay, freed. Sides added by hand, or when the setting is turned on, have none, and stay freed as before. A row that was ever linked and since freed (unlinking writes `transferId: null`; so does deleting its other side) is never linked by itself again, however it was unlinked, and rows a file had already aren't touched. The row keeps a savings category it has (a TFSA debit filed TFSA still counts as saved, as linking does); one with none, or no rule giving it one, is filed as a transfer. The target's Edit sheet (and the source's) lists it with Remove, which stops it and keeps the links made (Undo puts it back); one whose target is deleted, is no longer the same person's money, or is no longer in the business its source is in, is skipped and listed as no longer filling it, and deleting the target removes it.
- **Personal money and a sole proprietor's businesses stay apart.** Businesses are added in Settings, and each account belongs to one, or is personal; a transaction can say otherwise (a business expense on the personal card). The household budget only counts personal money. Business money goes on business categories, each on its line of the CRA's T2125 (`BUSINESS_CATEGORIES` in `src/lib/defaults.ts`; check the line numbers against the current form with an accountant). A business account's imports are moved onto them (dining → meals, line 8523, 50% deductible), and a personal account's imports are kept off them (a rule learned from a business's row could put them there). Personal money left on a business category (its business deleted, its account made personal) shows as needing a category, and the editor clears a category the new owner can't use. A transfer linked between your money and a business's is filed on the personal side as "Pay from your business" (income, so the household budget sees what you pay yourself) or "Money put into your business" (still your money, lent to it, so neither spending nor saving), and as a transfer on the business's side. Businesses go under Businesses in Settings, not in the other names your bank shows for you.
- **The Business tab** (shown once you add a business) sums a business's year on its revenue basis (`src/lib/business-summary.ts`): cash by default, or, once invoice sync has brought its invoices in, from the invoices on their dates (accrual: set in Settings under Invoice sync, from a fiscal year on, earlier years staying on the cash basis; `src/lib/revenue-basis.ts`), with the deposits matched to them not counted again and GST/HST collected taken from each invoice's tax. It shows revenue, expenses by T2125 line (meals at 50%), net income, capital purchases kept apart for CCA, and the owner's contributions and draws. Transfers between the business's own accounts aren't counted. It lists what isn't counted yet, and re-files rows still on personal categories in one tap.
- **Your money in the business** (Business tab, `src/lib/owner-money.ts`). A sole proprietor and their business are one person for tax, so there are no loans between them: money moved in is a contribution, money taken out is a draw, and a draw is never taxed (the tax is on the business's net income, taken out or not). The card shows what was put in and taken out in the year shown and all time, and the net. All time is every row the app has, classified exactly as the year's figures are (`ownerTransfer` in `business-summary.ts`, so the years add up to it), plus what the owner says they put in and took out before they started using the app: `putInBeforeCents` and `takenOutBeforeCents` (whole cents, up to $100,000,000.00) on the business's document on layout 2, or in the profile's `moneyBeforeApp` list in legacy mode (not on the businesses' entries, whose rules are at the 1,000-expression cap; the migration, rollback and handover carry or clear them). Transfers in accounts in another currency are listed, not added. A net below zero is profit taken out, which adds no tax. All time loads the whole history once (`useAllTransactions`), after the year's ranges; it then serves any other year from memory. Every member sees these; only the owner changes the amounts before the app.
- **Safe to take out now** (owner only, same card): the cash in their businesses' CAD chequing, savings and cash accounts less what their CAD cards owe (balances now, as the Plan tab's forecast counts them; loans and investments aren't cash, other currencies are listed, not added), less the tax set-aside's GST/HST and income tax and CPP not yet due (the same figures as the Tax set-aside card), plus what the tax savings account already holds toward them when it isn't one of those accounts. Never below $0: it says how far the cash falls short instead. With more than one business it's for all of them together, as one return and one GST/HST registration cover them and a split between businesses would be a guess.
- **On the invoice basis, a deposit that may pay an invoice isn't counted until it's confirmed** (`withUnconfirmedPayments` in `src/lib/revenue-basis.ts`). Otherwise an e-Transfer paying a $1,130 invoice would count twice: once as the invoice, once as a sale. The rule: a deposit on Sales (line 8000), in CAD, in a year on the invoice basis, not yet confirmed or tied to an invoice, is held out of revenue, GST/HST collected, the small-supplier test and the tax set-aside while the Invoices screen offers it as a payment, that is when (a) it's suggested for a payment recorded on an invoice (one, or several in one deposit), or (b) it's an open invoice's balance (sent or partially paid, not tied to another deposit), dated on or after the invoice. Each open invoice holds one deposit, the earliest, so three deposits fitting two invoices of the same amount leave the third counted as a sale. A deposit that could only pay an invoice from before the switch isn't held (it's revenue when it lands, as before), nor is one in a year still on the cash basis. Held deposits are listed as "Deposits not matched to an invoice: N, $X" on the Business tab, in the GST/HST return, the tax set-aside, and the year-end pack (header, T2125, GST/HST notes, Needs attention, and the transaction list). Confirming one on the Invoices screen keeps it out as the invoice's payment; "not an invoice payment" or "not this one" counts it as a sale. What it doesn't catch: a deposit dated before its invoice with no payment recorded (a retainer), and a part payment not yet recorded on the platform. Both still count as sales and are listed as other deposits on Sales that fit no open invoice.
- **ITCs, receipts and estimates** (`hstRows` in `src/lib/hst.ts`; check all of this with an accountant). By default, as before, a taxable purchase with no receipt read is taken to include 13% HST and that's claimed. Settings → GST/HST can switch to "Claim ITCs only from receipts that were read": the estimate is then shown as not claimed, and the purchase counts with its HST as a cost. Either way the return and the year-end pack split line 106 into "from receipts" and "estimated". Software billed from abroad (`FOREIGN_SOFTWARE_KEYWORDS` in `src/lib/defaults.ts`: Adobe, Microsoft, OpenAI, Google Workspace and the like) on the licences and subscriptions line (8760) gets no estimate, as such vendors often charge no GST/HST, or HST under the simplified regime that can't be claimed; a receipt read that shows HST still counts. Any other category that usually has no HST can be marked "Exempt or no HST" in its settings. Other categories' numbers are unchanged.
- **Capital or expense?** A business expense of $500 or more on Office expenses, Supplies or Other business expenses (`CAPITAL_CHECK_LINES` in `src/lib/business-summary.ts`) is listed on the Business tab and in the year-end pack's Needs attention: a business account files Shopping on Office expenses, so a laptop would otherwise be deducted at once instead of claimed as CCA. "It's capital" moves it (or its split part) to Equipment & vehicle purchases; "It's an expense" stops asking, kept in the profile's `dismissedCapitalChecks` (at most 500, checked by the rules). Both can be undone. Nothing is re-filed on its own. The $500 is the app's own line, not the CRA's.
- **Balances are worked out, and statements reconciled** (`src/lib/reconcile.ts`). An account's balance now is its last known one (entered, or a statement's) plus the transactions dated after that day; net worth sums these. Each OFX/PDF import keeps its statement balance, and consecutive statements are checked: a PDF's opening balance should be the closing balance of the PDF before it; otherwise the earlier balance plus the transactions dated between should be the later one. A PDF's balance is as of its period's end, or its latest transaction date if later; this assumes Neo puts rows on a statement by transaction date (the synthetic fixture does), so the rows after a statement are the ones dated after it. Check that against real statements. A gap shows on the Accounts tab as "Off by $X between …": a row is missing or doubled.
- **A transaction can be split** into parts (`src/lib/splits.ts`), each with its own category and owner: a Costco run that's groceries and household, or a receipt that's partly supplies for the business. The parts add up to the row's amount; the budget and the Business tab count the parts (`expandSplits`). A linked transfer isn't split.
- **Receipts** are read by Claude in a Cloud Function: merchant, date, totals, tax and lines. The app checks the answer again (`src/lib/receipts.ts`) and can split the transaction by the receipt: lines are grouped by category, and tax and rounding are spread in proportion so the parts add up exactly. Photos are converted to JPEG in the browser first (HEIC from phones included).
- **The receipt log** (Receipts; `src/lib/receipt-log.ts`, brought over from Tracktable) tallies paper receipts by year and category (Gas, Food, Materials and Personal to start; rename, re-key or add up to 9 under Categories) for the totals at tax time. It's open to every user, the demo included, and needs no bank account: unlike reading a receipt with Claude, nothing in it costs a paid call. On a keyboard it's Tracktable's flow: a category's key, the amount, Enter; ↑/↓ step back through recent entries to edit them, Esc cancels, Shift+Del deletes (with Undo). On a phone: tap a category, type, Save. Summary shows totals by year and category and downloads a CSV. Entries live in `users/{uid}/receiptLog` and the categories in the profile's `receiptCategories`, both checked by the rules. **Moving from Tracktable:** in Tracktable, Export → CSV (all years, all categories), then Receipts → Import here. Identical rows get IDs from their year, category, amount and place among their twins, so importing the same file again changes nothing and a newer export adds only the new receipts; categories match by name and unknown ones are added. The CSV downloaded from Summary imports back too: its entries carry an ID column, so receipts already in the log are known by it rather than added again. On phones Receipts is in the tab bar (Settings moved to the gear on the Overview to make room), and long-pressing the installed app's icon opens it (a manifest shortcut). The year-end pack lists the year's logged receipts by category, beside the T2125 rather than added to it, since one paid by a card whose statement is imported is already counted there.
- **Imports can be undone.** Each import is recorded under `users/{uid}/imports` and stamps the rows it added with its `importId`. Undo (Import history on the Import screen) deletes those rows, edited or not. An OFX import also keeps the account fields it changed (balance, statement balance, last 4 digits), and undo puts back the ones nobody has changed since. Likewise an added transfer side an import skipped a statement row for is marked as that row, and undo clears the mark, so the side can pair with the right file later.
- **Column settings are remembered per account.** After an import, the account keeps the mapping with the file's layout signature (column count plus the header row, or what each column holds when there's no header, as in CIBC and TD exports). The next file with that signature starts from those settings; another account's are borrowed with "Flip signs" guessed again.

### Safe to spend

`(expected income × (needs% + wants%)) − needs/wants spent so far − recurring bills still due this month`

Expected income is your planned take-home pay if you set it on the Budget tab. Otherwise it's the higher of income received so far and your average from the last three months, because biweekly pay means mid-month income alone is misleading. A month with no income counts as zero in that average, so irregular income isn't budgeted as if every month were a good one. Only months an account your income lands in has been imported for count (one with at least a quarter of your income, so a card's cashback or a savings account's interest doesn't make it one): its imports (the days each file's rows run over, with gaps of up to 6 days between files) must cover the month from its 7th or earlier to its 7th-last day or later. So a download that starts or stops mid-month, or a gap between two files, doesn't count that month as zero pay, nor do rows added by hand after the last file, nor does a month with only a credit card's rows. An account imported before import history existed goes by its rows instead. Savings are never counted as spendable.

## Known limits

- No live bank connection yet: transactions come from CSV, OFX or Neo PDF files. Balances start from one typed in or a statement's, plus the transactions since.
- USD accounts are tracked but excluded from the CAD budget (no FX conversion).
- Insights are rule-based (duplicates, limits, trends, subscriptions, savings streaks). AI apps can read the budget through the connector (above), read only.
- CSV layouts are auto-detected from headers and contents. Formats vary by bank, so check the preview the first time you import from a new bank.

## Roadmap

1. AI explanations of your month (server-side via Cloud Functions; numbers stay computed in code).
2. Share a read-only view with a financial advisor and book a session.
3. TFSA / RRSP / FHSA contribution-room tracking.
4. Pay-schedule-aware safe-to-spend ("until payday").
5. Bank linking through an aggregator (Flinks / Plaid), then open banking.
