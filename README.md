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
# 4. Deploy the function and the Storage rules (CI deploys hosting and Firestore only). The first deploy of
#    storage.rules asks to let Storage rules read Firestore (they check receiptReaders): say yes.
npm ci --prefix functions
firebase deploy --only functions,storage
```

The function runs in `northamerica-northeast2`, next to the database. In demo mode, receipts can't be read.

Sign-up is open and every read is a paid call on your API key, so only users with a `receiptReaders/{uid}` document can read receipts: the app shows "Read a receipt" only to them, Storage rules let only them upload, and the function reads only for them (anyone else gets "Reading receipts isn't turned on for this account"). The app can't write those documents; changing the list needs no deploy. On top of that, each receipt is read once (the function claims it, `pending` to `reading`, before calling Claude; it links a transaction's first receipt at the claim, and a replacement only in the same write that saves it as `read`, so a refused or failed replacement leaves the earlier receipt linked, and an earlier receipt that finishes reading after its replacement doesn't take the transaction back), each user gets at most 30 reads per UTC day (counted in `users/{uid}/meta/receiptReads`, which the app can't write), and at most 3 instances run at once.

### Invoice sync (for the invoicing platform)

Your invoicing platform pushes each business's invoices, and the payments you record on them, to an HTTPS Cloud Function, `invoiceWebhook` (`functions/src/index.ts`; the checks are in `functions/src/invoice-webhook.ts`). The app stores them under `users/{uid}/invoices` and `users/{uid}/invoicePayments` (only the function writes those), one document per business and ID (`<businessId>:<id>`, with the platform's ID in the document's `id`), and matches them to bank deposits on the Invoices screen (Business tab → Open invoices). Revenue is still counted from deposits for now.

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
- A payment is stored once, by its ID within the business. Sending it again is acknowledged and changes nothing. There's no way yet to change or delete a payment once it's sent, so get it right on the platform first.
- IDs only need to be unique within a business: two businesses can use the same invoice or payment ID.

**Responses and retries:**

| Status | Meaning | Platform should |
|---|---|---|
| 200 `{"result":"stored"}` | Saved | Stop |
| 200 `{"result":"stale"}` / `{"result":"duplicate"}` | Already had it, or a newer version | Stop |
| 400 / 413 | Bad URL, body or field (`error` names it), or too big | Stop and fix. Retrying won't help |
| 401 | Bad or old signature, unknown secret or business. Deliberately not more specific, and nothing about it is logged beyond the reason | Check the secret and clock, then resend with a fresh timestamp |
| 405 | Not POST | Use POST |
| 5xx, timeout | Storing failed | Retry with backoff (e.g. 1 min, 5 min, 30 min, 2 h, then daily), with a **new timestamp and signature** each try |

At most 2 instances run at once, each taking 10 requests at a time (a limit on what a flood of requests to the public URL can cost), so send the backfill one event at a time, retrying any 429 or 5xx with backoff.

**One-time backfill:** after setting up the secret, send `invoice.upserted` for every invoice of the current year (and last year's still unpaid), then `payment.recorded` for each of their payments. A payment that arrives before its invoice is still stored. Run it again any time: it's idempotent.

Deploy the function with `firebase deploy --only functions:invoiceWebhook,firestore:rules` (the rules add the new collections). It needs no secret of its own.

### Shared businesses

A business can be a space of its own, so its owner can let a bookkeeper or an accountant into it from their own account (see Members and roles below). The pieces:

- **Data model.** `businesses/{b}` holds the business's settings (`name`, `revenueBasis`, `revenueBasisFrom`, `webhookSecretAt`), whose it is (`ownerUid`, `ownerName`, `ownerNames`), who can open it (`members: {uid: {role, email, name, since, addedBy}}` and `memberUids`), the owner's GST/HST registration copied on (`hst`, `registrationCovers`), its `dismissedPaymentChecks`, and `status` (`migrating`, `active`, `rolledBack`). Under it are the same collections a user has: `accounts`, `transactions`, `imports`, `categories`, `rules`, `receipts`, `invoices`, `invoicePayments`, and `secrets/webhook` (invoice sync, write-only). Roles: `owner` (everything), `editor` ("Bookkeeper": its money, accounts, imports and rules) and `viewer` ("Accountant": reads only); [firestore.rules](firestore.rules) and [storage.rules](storage.rules) enforce them, and only the Cloud Functions change members, owners, status or which space an account is in. The profile says where the user's businesses live: `layout: 2` (spaces), or unset with businesses in `profile.businesses` (**legacy mode**, exactly as before). New users start on layout 2.
- **In the app** nothing above the store changes: `src/data/merged-store.ts` merges the user's space (`users/{uid}`) with every business space they can open into one `FinanceStore`, stamping each business account with its business's ID, and sends each write to the space the thing is in. A business's copy of a row wins over a personal one with the same ID (the migration's old copies, until cleanup). A transfer linked between spaces says on each side whose the other side is (`transferOwner`), so a member who sees only one side still tells a draw from a move between the business's own accounts. Changing an account's owner moves it, with its transactions, imports and receipts, through the `moveAccount` function.
- **Functions** (`functions/src/sharing.ts`, `spaces.ts`, `migration-plan.ts`): `createBusiness`, `deleteBusiness` (moves its accounts back to the owner, then deletes the space), `moveAccount`, `migrateToSharedBusinesses`, `rollbackSharedBusinesses`, `cleanupLegacyBusinessData`. `invoiceWebhook` sends a business that's `active` in its own space there (`?b=` alone; an old `?u=&b=` URL keeps working, and `u` is ignored), and any other business to its owner's profile as before. `readReceipt` takes a `businessId` for a receipt in a business's space (owner or bookkeeper; the reader list and daily count are still the caller's own).

**Migration.** Settings → Businesses offers "Move to shared businesses" to a user in legacy mode. `migrateToSharedBusinesses` works on the caller's own data only: it makes each business's document (`migrating`), reads everything, copies each business's accounts with their transactions, imports and receipts (documents and files), its invoices, payments and secret, and the business and transfer categories with their rules into its space (same IDs), sets `transferOwner` on both sides of every linked pair it puts in different spaces, lists rows on a business's account filed to another business (copied as they are, not converted), checks the counts, then sets each business `active` and the profile `layout: 2`, and copies any invoice the webhook stored under the user meanwhile. Progress is in `users/{uid}/meta/migration`; the app pauses on every device while it runs. Every write is a whole `set` by ID, and a space left `migrating` by a run that failed is emptied first, so a run cut off is finished by running it again (one cut off after the switch only catches up on invoices again), and a second run once done changes nothing. The old copies stay under the user until `cleanupLegacyBusinessData`, which the owner runs (from the console or a script, for now) once they've compared the numbers.

**Rollback.** `rollbackSharedBusinesses` copies every business space the user owns back under the user (overwriting the old copies, so changes made since are kept and rows deleted since stay deleted), rebuilds `profile.businesses` from the business documents, removes `transferOwner` from the user's rows (legacy mode looks the other side up), sets `layout: 1` and each business `rolledBack`, then copies back any invoice or payment the webhook stored in a space meanwhile. It runs only on `layout: 2`, on the `active` spaces; a second run finds `layout: 1` and changes nothing. Migrating again later starts those spaces afresh, after copying back any invoice or payment still only there.

**Deploy order** (the migration is per user and only runs when they ask):

1. Deploy the Firestore rules and the index override (additive: nothing reads `businesses/*` yet), then the functions and the Storage rules from this branch: `firebase deploy --only firestore,functions,storage`.
2. Merge (CI publishes the web app).
3. Back up first: `gcloud firestore export gs://<bucket>/pre-sharing`.
4. Note each business's totals on the Business tab and the GST/HST returns for 2025 and 2026, then Settings → Businesses → Move to shared businesses.
5. Compare the numbers. If they're off, run `rollbackSharedBusinesses` and report it.
6. Days later, once they match: run `cleanupLegacyBusinessData`.

#### Members and roles

The owner lets people in from Settings → Businesses → **People**; a member sees the same row as "Shared by Pavlo · Bookkeeper" and can look at who's in it, or leave.

- **Roles.** *Owner*: everything, including members, invoice sync, revenue basis, category definitions, GST/HST, deleting the business and handing it on. *Bookkeeper* (`editor`): imports, categorizes, splits, links transfers inside the business, adds and edits its accounts, undoes imports, matches invoices, reads receipts if on the reader list. *Accountant* (`viewer`): reads everything in the business and downloads the year-end pack; their transaction editor is read-only, and the Business tab gives them no tax set-aside, Re-file, Categorize or Open Settings ("Only the owner or a bookkeeper can change this").
- **Inviting.** The owner types an email and a role; `inviteMember` stores `businesses/{b}/invites/{i}` (`email` lowercased, `role`, `status: pending`, `expiresAt` 14 days on) and returns a link, `https://mekhov-budget.web.app/join?b=…&i=…`, which the owner copies or shares themselves: **no email is sent**. Inviting the same address again renews the waiting invitation. Waiting ones are listed in the sheet with **Revoke** (`revokeInvite`). A business has at most 10 members and 20 waiting invitations.
- **Accepting.** The link opens `/join` (signed in or out). The person signs in or creates an account with the address invited; a password account then confirms it (the app sends Firebase's verification email, then "I've confirmed it" reloads the user and gets a fresh ID token). `acceptInvite` checks, in one transaction, that the token's `email_verified` is true, its email lowercased is the invitation's, and the invitation is pending and not expired, then adds the member (`members.{uid}`, `memberUids`) and marks it accepted. Exact matches only: a Gmail dot or `+tag` variant is another address. Invitations to a confirmed address also show on Settings ("Invitations for you", with Accept), read through a collection-group query the rules allow only for that address. A user whose own businesses are still in their profile (legacy mode) must move them first.
- **Changing members.** `setMemberRole`, `removeMember` (access ends at once: the rules read the business document on every request), `leaveBusiness` (not the owner), and `transferOwnership` ("Make owner…", to an existing member: they become the owner with their names on it for e-Transfers, the old owner stays as a bookkeeper, and the business's GST/HST copy is cleared until the new owner saves theirs). All are callables in `functions/src/sharing.ts`; `ENFORCE_APP_CHECK=true` (a functions param, off by default) makes them require App Check.
- **Invitations wait for mirrors.** Until the owner's business expenses paid from personal cards are copied into the business, a member would see different totals from the owner's, so `inviteMember` refuses until the business document has `mirrorsSyncedAt` (set by the `syncMirrors` function).
- **Whose money is whose.** A member's household budget, net worth and cash-flow forecast count only their own accounts: personal ones and those of businesses they own (`ownAccounts`). A shared business is on their Business tab, labelled with its owner, with its owner's GST/HST registration; a return covers that owner's businesses the member can open, and says so when the owner's registration covers more ("Covers only the businesses shared with you"). The "Belongs to" pickers offer only businesses the user owns or keeps the books of. Someone with no accounts of their own and a business opens on the Business tab.
- **Demo.** The sample business has a pretend accountant whose role can be changed or who can be removed; inviting, accepting, leaving and handing on say "Not available in the demo".

The rules and functions are tested on the emulators: `npm run test:rules` (rules, `tests/rules`, including who reads invitations), `npm run test:functions` (builds the functions and runs `tests/functions` on the Auth, Firestore and Functions emulators: invite, confirm, accept, roles, remove, revoke, hand on), and the migration, rollback, cleanup and webhook routing were run end to end against the Functions, Firestore and Storage emulators (`demo-budget`). In demo mode the sample data has one business in a space of its own (stored under `budget-demo-v2` in the browser; the migration isn't available there).

### Deploys

Merging a PR into `main` deploys automatically ([.github/workflows/deploy.yml](.github/workflows/deploy.yml)). The workflow builds the web app, publishes it to <https://mekhov-budget.web.app>, and deploys the Firestore rules and indexes. Every PR runs lint, typecheck, tests and a web build first.

The workflow reads the `EXPO_PUBLIC_FIREBASE_*` values from GitHub repository variables (`gh variable set -f .env`). It deploys with the `github-deploy` service account, whose JSON key is stored in the `FIREBASE_SERVICE_ACCOUNT` secret.

To deploy by hand:

```bash
npm run deploy:rules     # after editing firestore.rules or firestore.indexes.json
npm run deploy:web       # build to dist/ and publish to https://mekhov-budget.web.app
```

### Installable web app (PWA)

The site installs to a phone's home screen (Settings → Install app; on iPhone, Share → Add to Home Screen). The pieces live in `public/`, which the export copies into `dist/`:

- `public/index.html` is the HTML template (`web.output: "single"`): it links `manifest.webmanifest`, the iOS icon and the theme colours.
- `public/sw.js` is the service worker. The app registers it in production builds only (`src/data/pwa.ts`). Pages are network-first, with the last `index.html` whose build files are all cached kept for offline; hashed files under `/_expo/static/` and `/assets/` are cache-first; Firestore, Auth and anything on another origin are never touched. Bump `VERSION` in it when its caching changes.
- After a deploy, the next load gets the new app. An open app checks for a newer build when it comes back to the foreground and offers **Reload**.
- **Share to Budget (Android):** the manifest's `share_target` lets other apps share files to the installed app. Statements (CSV, OFX, QFX, QBO) open on the Import screen. A receipt photo waits until you open its transaction and tap “Read the shared receipt”. For a PDF, you pick whether it's a Neo statement or a receipt. iOS doesn't support sharing to web apps.
- To retire the worker, deploy a `sw.js` that calls `self.registration.unregister()`. Deleting the file isn't enough, because installed copies keep running.
- The icons in `public/icons/` were made from `assets/images/icon.png`. Remake them if the app icon changes.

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
- **OFX/QFX/QBO files need no column mapping** (`src/lib/ofx.ts` reads both the SGML 1.x and XML 2.x versions). Row IDs hash the bank's FITID. The file's account number picks the account (only its last 4 digits are stored), and the statement's LEDGERBAL is saved as `account.balanceAnchor`. It also becomes the account's balance when it's from a later day than the balance last entered.
- **Neo PDF statements are read in the browser, with no AI.** pdf.js loads only when a PDF is picked, in its own chunk, and runs on the main thread (no separate worker file to keep in step with the library). `src/lib/neo-pdf.ts` groups the text into lines and reads the period, the balances and totals, and the rows. It checks every row (balance before + amount = balance), and the closing balance and the totals; any mismatch blocks the import and names the row. IDs hash the account, date, amount, description and running balance, so two identical rows on one day stay apart. The test fixture is synthetic (`src/lib/__tests__/fixtures/make-neo-statement.mjs`); never commit a real statement.
- **Switching an account between CSV and OFX doesn't duplicate the overlap.** Each format hashes different things into its IDs, so an incoming row that pairs one-for-one with a stored row of another format (same account, date and amount) is skipped and reported.
- **Transfers between your own accounts aren't spending or income.** `src/lib/transfers.ts` suggests pairs: equal and opposite amounts in two accounts, up to 4 days apart, matched one-to-one with the closest dates first. The Transactions tab lists them for you to link or dismiss. Dismissing a pair stops only that pair being suggested; each side can still pair with another. Linked sides go to a transfer category ("Credit card payment" when the money goes into a card), except that the side outside a savings account (savings, TFSA, RRSP, FHSA, investment) keeps a savings category in either direction: money going to savings still counts as saved, and money coming back counts as taken out, so a round trip nets to zero. The side in the savings account always goes to a transfer category. An e-Transfer to or from your own name (your display name, or the other names in Settings) is filed as a transfer on import. Other transfers to or from savings aren't guessed: they get what the keywords or your rules give them ("Transfer from TFSA" is TFSA, which takes it out of the month's savings), or stay for you to categorize. A transfer whose other side is in an account with no statement (Neo Savings) can get that side added, or be marked as a transfer on its own; a statement imported for that account later skips it instead of adding it twice. Unlinking frees both sides and deletes neither, and deleting one side keeps the other, since an added side may by then be the only copy of that statement's row.
- **Personal money and a sole proprietor's businesses stay apart.** Businesses are added in Settings, and each account belongs to one, or is personal; a transaction can say otherwise (a business expense on the personal card). The household budget only counts personal money. Business money goes on business categories, each on its line of the CRA's T2125 (`BUSINESS_CATEGORIES` in `src/lib/defaults.ts`; check the line numbers against the current form with an accountant). A business account's imports are moved onto them (dining → meals, line 8523, 50% deductible), and a personal account's imports are kept off them (a rule learned from a business's row could put them there). Personal money left on a business category (its business deleted, its account made personal) shows as needing a category, and the editor clears a category the new owner can't use. A transfer linked between your money and a business's is filed on the personal side as "Pay from your business" (income, so the household budget sees what you pay yourself) or "Money put into your business" (still your money, lent to it, so neither spending nor saving), and as a transfer on the business's side. Businesses go under Businesses in Settings, not in the other names your bank shows for you.
- **The Business tab** (shown once you add a business) sums a business's year on its revenue basis (`src/lib/business-summary.ts`): cash by default, or, once invoice sync has brought its invoices in, from the invoices on their dates (accrual: set in Settings under Invoice sync, from a fiscal year on, earlier years staying on the cash basis; `src/lib/revenue-basis.ts`), with the deposits matched to them not counted again and GST/HST collected taken from each invoice's tax. It shows revenue, expenses by T2125 line (meals at 50%), net income, capital purchases kept apart for CCA, and the owner's contributions and draws. Transfers between the business's own accounts aren't counted. It lists what isn't counted yet, and re-files rows still on personal categories in one tap.
- **Balances are worked out, and statements reconciled** (`src/lib/reconcile.ts`). An account's balance now is its last known one (entered, or a statement's) plus the transactions dated after that day; net worth sums these. Each OFX/PDF import keeps its statement balance, and consecutive statements are checked: a PDF's opening balance should be the closing balance of the PDF before it; otherwise the earlier balance plus the transactions dated between should be the later one. A PDF's balance is as of its period's end, or its latest transaction date if later; this assumes Neo puts rows on a statement by transaction date (the synthetic fixture does), so the rows after a statement are the ones dated after it. Check that against real statements. A gap shows on the Accounts tab as "Off by $X between …": a row is missing or doubled.
- **A transaction can be split** into parts (`src/lib/splits.ts`), each with its own category and owner: a Costco run that's groceries and household, or a receipt that's partly supplies for the business. The parts add up to the row's amount; the budget and the Business tab count the parts (`expandSplits`). A linked transfer isn't split.
- **Receipts** are read by Claude in a Cloud Function: merchant, date, totals, tax and lines. The app checks the answer again (`src/lib/receipts.ts`) and can split the transaction by the receipt: lines are grouped by category, and tax and rounding are spread in proportion so the parts add up exactly. Photos are converted to JPEG in the browser first (HEIC from phones included).
- **The receipt log** (Receipts; `src/lib/receipt-log.ts`, brought over from Tracktable) tallies paper receipts by year and category (Gas, Food, Materials and Personal to start; rename, re-key or add up to 9 under Categories) for the totals at tax time. It's open to every user, the demo included, and needs no bank account: unlike reading a receipt with Claude, nothing in it costs a paid call. On a keyboard it's Tracktable's flow: a category's key, the amount, Enter; ↑/↓ step back through recent entries to edit them, Esc cancels, Shift+Del deletes (with Undo). On a phone: tap a category, type, Save. Summary shows totals by year and category and downloads a CSV. Entries live in `users/{uid}/receiptLog` and the categories in the profile's `receiptCategories`, both checked by the rules. **Moving from Tracktable:** in Tracktable, Export → CSV (all years, all categories), then Receipts → Import here. Identical rows get IDs from their year, category, amount and place among their twins, so importing the same file again changes nothing and a newer export adds only the new receipts; categories match by name and unknown ones are added. The CSV downloaded from Summary imports back too: its entries carry an ID column, so receipts already in the log are known by it rather than added again. On phones Receipts is in the tab bar (Settings moved to the gear on the Overview to make room), and long-pressing the installed app's icon opens it (a manifest shortcut). The year-end pack lists the year's logged receipts by category, beside the T2125 rather than added to it, since one paid by a card whose statement is imported is already counted there.
- **Imports can be undone.** Each import is recorded under `users/{uid}/imports` and stamps the rows it added with its `importId`. Undo (Import history on the Import screen) deletes those rows, edited or not. An OFX import also keeps the account fields it changed (balance, statement balance, last 4 digits), and undo puts back the ones nobody has changed since.
- **Column settings are remembered per account.** After an import, the account keeps the mapping with the file's layout signature (column count plus the header row, or what each column holds when there's no header, as in CIBC and TD exports). The next file with that signature starts from those settings; another account's are borrowed with "Flip signs" guessed again.

### Safe to spend

`(expected income × (needs% + wants%)) − needs/wants spent so far − recurring bills still due this month`

Expected income is your planned take-home pay if you set it on the Budget tab. Otherwise it's the higher of income received so far and your average from the last three months, because biweekly pay means mid-month income alone is misleading. Savings are never counted as spendable.

## Known limits

- No live bank connection yet: transactions come from CSV, OFX or Neo PDF files. Balances start from one typed in or a statement's, plus the transactions since.
- USD accounts are tracked but excluded from the CAD budget (no FX conversion).
- Insights are rule-based (duplicates, limits, trends, subscriptions, savings streaks). No AI yet.
- CSV layouts are auto-detected from headers and contents. Formats vary by bank, so check the preview the first time you import from a new bank.

## Roadmap

1. AI explanations of your month (server-side via Cloud Functions; numbers stay computed in code).
2. Share a read-only view with a financial advisor and book a session.
3. TFSA / RRSP / FHSA contribution-room tracking.
4. Pay-schedule-aware safe-to-spend ("until payday").
5. Bank linking through an aggregator (Flinks / Plaid), then open banking.
