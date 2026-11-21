import type { ReceiptLogCategory } from './receipt-log';

/**
 * Core domain types. Money is always stored as integer cents to avoid
 * floating-point drift. Dates are ISO calendar dates ("YYYY-MM-DD") so they
 * sort and range-query as plain strings.
 */

import type { CsvMapping } from './csv';

export type Currency = 'CAD' | 'USD';

/** The 50/30/20 buckets, plus income and transfers which sit outside them, and a business's own categories. */
export type CategoryGroup = 'income' | 'needs' | 'wants' | 'savings' | 'transfer' | 'business';

export const SPENDING_GROUPS = ['needs', 'wants', 'savings'] as const;
export type SpendingGroup = (typeof SPENDING_GROUPS)[number];

export type AccountType =
  | 'chequing'
  | 'savings'
  | 'credit'
  | 'cash'
  | 'tfsa'
  | 'rrsp'
  | 'fhsa'
  | 'investment'
  | 'loan'
  | 'other';

export interface Account {
  id: string;
  name: string;
  institution: string;
  type: AccountType;
  currency: Currency;
  /** Balance the user last entered (or synced). Liabilities are stored as positive owed amounts. */
  balanceCents: number;
  balanceUpdatedAt: number | null;
  /** Column settings of the last CSV imported into this account. */
  importProfile?: ImportProfile;
  /** Last 4 digits of the account or card number, from a bank file, to pick the account for the next one. */
  accountNumberLast4?: string;
  /** The business this account belongs to; unset or null for a personal account. */
  businessId?: string | null;
  /** The latest balance a statement file stated, stored like balanceCents. */
  balanceAnchor?: BalanceAnchor;
  /**
   * Transfers from this account whose other side is added to another account by itself (auto-transfers.ts): a
   * monthly TFSA deposit from chequing, so the TFSA needs no statement of its own. Kept on the account the money
   * leaves or lands in, so it's in that account's space and moves with it. At most MAX_AUTO_TRANSFERS.
   */
  autoTransfers?: AutoTransfer[];
  createdAt: number;
}

/**
 * "Every time": a transfer on its account whose description contains `pattern` (normalized, as a rule's), going
 * the same way, gets its other side added to `toAccountId` and linked, as "Add the other side" does by hand.
 */
export interface AutoTransfer {
  pattern: string;
  toAccountId: string;
  /** 'out': money leaving this account (a negative row); 'in': money coming in. */
  direction: 'out' | 'in';
  createdAt: number;
}

/**
 * firestore.rules rejects more auto-transfers on one account: it checks each by its index, as rules can't loop, and
 * more would take an account's check past the 1,000 expressions a rule may evaluate.
 */
export const MAX_AUTO_TRANSFERS = 5;

/**
 * firestore.rules rejects a longer CSV layout signature or more description columns in an import profile. A file
 * whose header runs longer isn't remembered (see importProfileFits).
 */
export const MAX_IMPORT_SIGNATURE_LENGTH = 2000;
export const MAX_DESCRIPTION_COLUMNS = 50;

/** Whether firestore.rules takes this import profile; a longer one is left unsaved, and the next file is guessed again. */
export function importProfileFits(profile: ImportProfile): boolean {
  return profile.signature.length <= MAX_IMPORT_SIGNATURE_LENGTH && profile.mapping.descriptionColumns.length <= MAX_DESCRIPTION_COLUMNS;
}

export interface BalanceAnchor {
  cents: number;
  /** The day the balance is as of, "YYYY-MM-DD". */
  date: string;
  source: Exclude<ImportFormat, 'csv'>;
}

export interface ImportProfile {
  /** importSignature() of that file: the same signature means the same export layout. */
  signature: string;
  mapping: CsvMapping;
}

export type ImportFormat = 'csv' | 'ofx' | 'pdf';

/** One file imported into an account. Undoing it deletes the transactions it added. */
export interface ImportBatch {
  id: string;
  accountId: string;
  format: ImportFormat;
  fileName: string;
  /** Transactions this import added. Rows that were already there belong to the import that added them. */
  count: number;
  /** Dates of the first and last transaction it added, "YYYY-MM-DD". */
  from: string;
  to: string;
  createdAt: number;
  /** The account fields this import changed, so undoing it can put them back. Absent when it changed none, and on older records. */
  accountChange?: AccountChange;
  /**
   * The balance the statement stated (OFX LEDGERBAL, a PDF's closing balance), stored like balanceCents.
   * A PDF's opening balance too, stored the same way, to check it against the statement before.
   */
  statementBalance?: { cents: number; date: string; openingCents?: number };
  /**
   * The added transfer sides (source 'transfer') this import skipped a row for, each with the statementRowId
   * it saved on the side, so undoing it clears those marks again. Absent when it marked none, and on older records.
   */
  statementRows?: Record<string, string>;
}

export type ImportedAccountField = 'balanceCents' | 'balanceUpdatedAt' | 'balanceAnchor' | 'accountNumberLast4';

/** Only the fields the import changed; null where one was unset (Firestore can't store undefined). */
export interface AccountChange {
  before: { [K in ImportedAccountField]?: Account[K] | null };
  after: { [K in ImportedAccountField]?: Account[K] | null };
}

export type NewImportBatch = Pick<ImportBatch, 'accountId' | 'format' | 'fileName' | 'accountChange' | 'statementBalance' | 'statementRows'>;

/** firestore.rules rejects a longer file name. */
export const MAX_FILE_NAME_LENGTH = 120;

export interface Category {
  id: string;
  name: string;
  group: CategoryGroup;
  /** Optional per-category monthly spending limit. */
  monthlyLimitCents: number | null;
  order: number;
  /** For a business category: where it goes on the CRA's T2125 (Statement of Business or Professional Activities). */
  t2125?: T2125Line;
  /** For a business category: whether GST/HST is charged or paid on its money. Unset: its line's default (see hstTreatment). */
  hst?: HstTreatment;
}

/**
 * GST/HST on a business category's money. Taxable: 13% HST charged or paid (Ontario). Zero-rated: a taxable
 * supply at 0% (exports, basic groceries): no HST, but sales count toward the $30,000 small-supplier
 * threshold. Exempt: no HST and no ITC, and sales don't count (interest, insurance, wages).
 */
export type HstTreatment = 'taxable' | 'zero-rated' | 'exempt';

export interface T2125Line {
  /** The form's line number, e.g. "8810". */
  line: string;
  /** Income, an expense deducted that year, or a capital purchase (claimed over years as CCA, not deducted). */
  kind: 'income' | 'expense' | 'capital';
  /** Share that's deductible, if not all of it: meals and entertainment are 50. */
  deductiblePercent?: number;
}

/** A business the user runs, as a sole proprietor. Its accounts and transactions stay out of the personal budget. */
export interface Business {
  id: string;
  name: string;
  /** When invoice sync's secret was last made (ms). The secret itself can't be read back. Unset: never set up. */
  webhookSecretAt?: number;
  /** How its revenue is counted: from deposits on the day they land, or from its synced invoices on their dates (see revenue-basis.ts). Unset: cash. */
  revenueBasis?: RevenueBasis;
  /**
   * On the 'invoices' basis: the first fiscal year on it, as its first day ("YYYY-01-01"). Earlier years stay
   * on the cash basis, as they were filed. Unset (or null) on 'invoices': this year (see invoiceBasisFrom).
   */
  revenueBasisFrom?: string | null;
  /**
   * The owner's money put into the business, and taken out of it, before the app's records start (whole cents, 0
   * to MAX_BEFORE_APP_CENTS), as the owner typed them: added to the all-time totals the transfers in the app make
   * (ownerMoney in owner-money.ts). Unset: none. Only the owner changes them.
   */
  putInBeforeCents?: number;
  takenOutBeforeCents?: number;
}

/** The most putInBeforeCents or takenOutBeforeCents may be: $100,000,000.00 (firestore.rules checks the same). */
export const MAX_BEFORE_APP_CENTS = 10_000_000_000;

/** A business's money before the app, in the profile (legacy mode: Profile.moneyBeforeApp). */
export type MoneyBeforeApp = { id: string } & Pick<Business, 'putInBeforeCents' | 'takenOutBeforeCents'>;

/**
 * firestore.rules rejects a longer list of businesses: it checks each one by its index, as rules can't loop, and
 * more would take the check past the 1,000 expressions a rule may evaluate.
 */
export const MAX_BUSINESSES = 10;

/** 'cash': revenue is the business's deposits. 'invoices': its synced invoices, by issue date (accrual), with the deposits that pay them left out. */
export type RevenueBasis = 'cash' | 'invoices';

export type InvoiceStatus = 'sent' | 'paid' | 'partial' | 'void';
/** 'card': paid out by a card processor. 'other': no method recorded, so it may be any of them. */
export type PaymentMethod = 'etransfer' | 'cheque' | 'cash' | 'card' | 'other';

/**
 * An invoice from the user's invoicing platform, written only by the invoiceWebhook function
 * (functions/src/invoice-webhook.ts checks it; keep the two in step). users/{uid}/invoices/{businessId}:{id}:
 * keyed per business, so two businesses can have the same ID. Join to it on businessId and id.
 */
export interface Invoice {
  /** The platform's ID, stored in the document (its document ID is storedId's). */
  id: string;
  businessId: string;
  number: string;
  client: { id: string; name: string };
  /** "YYYY-MM-DD" */
  issueDate: string;
  dueDate: string | null;
  currency: Currency;
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
  status: InvoiceStatus;
  url: string | null;
  /** The platform's last change (ms): an older update than this one is ignored. */
  updatedAt: number;
  /** When the function stored it (ms). */
  receivedAt: number;
}

/**
 * A payment recorded on an invoice in the platform, written by the function. users/{uid}/invoicePayments/{businessId}:{id}.
 * One the platform reversed since (deleted, or replaced by an edit under `<id>-r<n>`) stays stored with `reversedAt`,
 * and the app never sees it: the store leaves it out (firestore-store.ts).
 */
export interface InvoicePayment {
  /** The platform's ID, as for Invoice. */
  id: string;
  businessId: string;
  /** The platform's ID of the business's invoice it's on. */
  invoiceId: string;
  /** Positive: money received. In the invoice's currency. */
  amountCents: number;
  /** "YYYY-MM-DD" */
  date: string;
  method: PaymentMethod;
  reference: string | null;
  receivedAt: number;
  /** When the platform reversed it (ms): it no longer counts. */
  reversedAt?: number;
  reversalReason?: 'deleted' | 'edited';
}

/**
 * A credit note from the platform against one of the business's invoices: its total, tax included, comes off that
 * invoice's revenue. Written only by the invoiceWebhook function, latest update winning as for an Invoice.
 * users/{uid}/creditNotes/{businessId}:{id} (or the business's space). On the 'invoices' basis an issued one comes off
 * revenue and GST/HST collected on its own issue date, not its invoice's (creditNotesIn, revenue-basis.ts). A void one
 * is left out by the store (firestore-store.ts), so the app never sees it.
 */
export interface CreditNote {
  /** The platform's ID, as for Invoice. */
  id: string;
  businessId: string;
  number: string;
  /** The platform's ID of the business's invoice it's against. */
  invoiceId: string;
  client: { id: string; name: string };
  /** "YYYY-MM-DD" */
  issueDate: string;
  currency: Currency;
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
  status: 'issued' | 'void';
  reason: string | null;
  /** The platform's last change (ms): an older update than this one is ignored. */
  updatedAt: number;
  /** When the function stored it (ms). */
  receivedAt: number;
}

/**
 * The user's GST/HST registration. It's the person's, not a business's: a sole proprietor's businesses share
 * one registration (one business number) and file one return covering all of them.
 */
export interface HstRegistration {
  registered: boolean;
  /** How net tax is worked out: from HST collected less ITCs, or the Quick Method's flat rate. Unset: regular. */
  method?: 'regular' | 'quick';
  /** The Quick Method's rate: services, or goods bought for resale. One for all the businesses. Unset: services. */
  quickRate?: 'services' | 'goods';
  /** How often a return is filed. Unset: annual. */
  period?: 'annual' | 'quarterly';
  /** The day registration took effect, "YYYY-MM-DD": HST is charged on sales from then. Unset or null: all along. */
  registeredFrom?: string | null;
  /**
   * Where the ITCs claimed come from: 'estimate', 13/113 of a taxable purchase with no receipt read (unset:
   * this, as before); 'receipts', only purchases with a receipt read, so every ITC claimed has one behind it.
   */
  itcSource?: 'estimate' | 'receipts';
}

export interface Transaction {
  id: string;
  accountId: string;
  /** "YYYY-MM-DD" */
  date: string;
  /** Negative = money out, positive = money in. */
  amountCents: number;
  description: string;
  categoryId: string | null;
  notes: string;
  /**
   * 'transfer': created as the other side of a transfer, in an account with no statement for it. 'mirror': a
   * business's read-only copy of a member's personal-card business expense (see mirrorOf).
   */
  source: 'manual' | 'demo' | 'transfer' | 'mirror' | ImportFormat;
  /** User confirmed this is not a duplicate charge. */
  notDuplicate?: boolean;
  /** The ImportBatch that added it. Unset for rows added by hand, or imported before batches existed. */
  importId?: string;
  /** The other side of this transfer between the user's own accounts. */
  transferId?: string | null;
  /**
   * Whose money the other side of this linked transfer is: a business's ID, or null for personal. Written by every
   * link (and the shared-business migration, for pairs whose sides it put in different spaces), so someone who can
   * see only one side still tells a draw from a move between the business's own accounts. Unset: look the other side up.
   */
  transferOwner?: string | null;
  /**
   * Its category before linking filed it as a transfer (null: uncategorized), put back on unlinking.
   * Written by every link; unset on links made before it existed.
   */
  categoryBeforeTransfer?: string | null;
  /** Whose money this is, when not the account's: a business's ID, or null for personal. Unset: the account's. */
  businessId?: string | null;
  /** The row in parts, each with its own category (and owner). Their amounts add up to amountCents. */
  splits?: Split[];
  /** The receipt attached to it (users/{uid}/receipts/{id}). */
  receiptId?: string;
  /** User said this isn't a transfer, so it's never suggested as one. */
  notTransfer?: boolean;
  /** Transactions the user said aren't this one's other side, so they're never suggested as a pair with it. */
  notTransferWith?: string[];
  /** User marked this a transfer whose other side isn't tracked here, so it isn't listed for review again. */
  noOtherSide?: boolean;
  /**
   * On a 'transfer' row: the ID of the statement row an import found it to be, and so skipped. It then pairs
   * with no other statement row (findCrossFormatRows). Unset until a statement pairs it, on rows paired
   * before it existed, and again once that import is undone (ImportBatch.statementRows).
   */
  statementRowId?: string;
  /** For a deposit: the invoice payments (InvoicePayment IDs, of the deposit's business) the user confirmed it's the money for. */
  invoicePaymentIds?: string[];
  /** For a deposit: invoices the user said it pays, before the invoicing platform recorded the payment. */
  invoiceIds?: string[];
  /** User said this deposit isn't an invoice payment, so it isn't listed on the Invoices screen. */
  notInvoicePayment?: boolean;
  /** Payments ("payment:<id>") and invoices ("invoice:<id>") the user said this deposit isn't for. */
  notInvoiceMatch?: string[];
  /**
   * Mirrors only (source 'mirror', businesses/{b}/transactions/m-{uid}-{transactionId}): the business's portion of
   * member `uid`'s own row `transactionId`, which only they can see and change. Written by the Cloud Functions
   * (functions/src/mirror.ts) on the made-up account paidByAccountId(b, uid, currency); the app leaves out the
   * viewer's own, as it counts their row itself.
   */
  mirrorOf?: { uid: string; transactionId: string };
  /** Mirrors only: the currency of the account the member paid from. */
  currency?: Currency;
  /**
   * The project (projects.ts) it's a cost of, its tagger's own: tagged on money out (a refund already tagged takes off
   * the cost); unset or null for none. Only the Projects screen reads it.
   */
  projectId?: string | null;
  createdAt: number;
}

export interface Split {
  amountCents: number;
  categoryId: string | null;
  /** Whose money this part is, when not the row's. */
  businessId?: string | null;
}

export type NewTransaction = Omit<Transaction, 'createdAt'>;

/** firestore.rules rejects a longer transaction description. */
export const MAX_DESCRIPTION_LENGTH = 500;

/** firestore.rules rejects longer notes on a transaction. */
export const MAX_NOTES_LENGTH = 2000;

/** firestore.rules rejects a longer list of transactions said not to be a transaction's other side; the oldest are dropped first. */
export const MAX_NOT_TRANSFER_WITH = 100;

/** firestore.rules rejects a longer name: the user's own, an account's or its institution's, a category's or a business's. */
export const MAX_NAME_LENGTH = 100;

/** A learned "merchant text → category" rule. */
export interface Rule {
  id: string;
  /** Normalized merchant text to look for (see normalizeDescription). */
  pattern: string;
  categoryId: string;
  createdAt: number;
}

/** Whose money a rule files: a business's (it has a business category) or personal (any other). */
export type RuleSide = 'business' | 'personal';

export interface BudgetTargets {
  needs: number;
  wants: number;
  savings: number;
}

export interface Profile {
  displayName: string;
  /** Expected monthly take-home pay. Null = use actual income for the month. */
  monthlyIncomeCents: number | null;
  targets: BudgetTargets;
  /** Other names the user's bank shows for them (a legal name), beside displayName. Businesses are in `businesses`. */
  ownNames?: string[];
  /** The businesses the user runs. */
  businesses?: Business[];
  /**
   * Legacy mode: the money put into and taken out of each of `businesses` before the app (Business.putInBeforeCents
   * and takenOutBeforeCents), by business ID, at most one entry each. Kept apart from `businesses`, whose checks in
   * firestore.rules are at the cap of what a rule may evaluate. On layout 2 they're on the business's document.
   */
  moneyBeforeApp?: MoneyBeforeApp[];
  /** The user's GST/HST registration, which covers all of their businesses. Unset: not registered. */
  hst?: HstRegistration;
  /** The share of net business income to keep aside for income tax and CPP, 0 to 100. Unset: DEFAULT_TAX_SET_ASIDE_PERCENT. */
  taxSetAsidePercent?: number | null;
  /** The account the user keeps their tax money in, compared with what to set aside. Unset or null: none. */
  taxSavingsAccountId?: string | null;
  /** Merchant keys (merchantKey) the user said aren't recurring charges or deposits: the Plan tab leaves them out. */
  dismissedRecurring?: string[];
  /** Invoice payments the user said need no deposit found (paid into an account not tracked here), as `<businessId>:<id>` (paymentCheckKey): the Invoices screen stops flagging them. */
  dismissedPaymentChecks?: string[];
  /** Business expenses the user said are expenses, not capital (the Business tab's "Capital or expense?"), by stored row ID. */
  dismissedCapitalChecks?: string[];
  /** The receipt log's categories (receipt-log.ts), in order. Unset: DEFAULT_RECEIPT_CATEGORIES. */
  receiptCategories?: ReceiptLogCategory[];
  /**
   * Where the user's businesses live. 2: each in its own space, businesses/{id} (shared businesses; `businesses`
   * above is then the old copy, until cleanupLegacyBusinessData removes it). Unset or 1: in the profile and under
   * users/{uid}, as before shared businesses (legacy), when `businesses` has any; with none, the same as 2.
   */
  layout?: 1 | 2;
  /**
   * When links to deleted transactions were last freed (freeDanglingTransferLinks): once per account, as deletes
   * have freed the other side since. Unset: not yet.
   */
  transferLinksCheckedAt?: number;
  createdAt: number;
}

/** firestore.rules rejects a longer list of dismissed recurring merchants. */
export const MAX_DISMISSED_RECURRING = 200;

/** firestore.rules rejects a longer list of dismissed payment checks; the oldest are dropped first. */
export const MAX_DISMISSED_PAYMENT_CHECKS = 500;

/** firestore.rules rejects a longer list of rows the user said are expenses, not capital; the oldest are dropped first. */
export const MAX_DISMISSED_CAPITAL_CHECKS = 500;

/** firestore.rules rejects more of the user's other names (Profile.ownNames), each at most MAX_NAME_LENGTH. */
export const MAX_OWN_NAMES = 10;

/** Why firestore.rules would refuse these as the user's other names (Profile.ownNames), or null when it takes them. */
export function ownNamesProblem(names: string[]): string | null {
  if (names.length > MAX_OWN_NAMES) return `Give at most ${MAX_OWN_NAMES} names.`;
  if (names.some((n) => n.length > MAX_NAME_LENGTH)) return `Keep each name to ${MAX_NAME_LENGTH} characters.`;
  return null;
}

/** The names an e-Transfer to or from the user can show: the display name and any others they gave. */
export function ownNamesOf(profile: Pick<Profile, 'displayName' | 'ownNames'> | null): string[] {
  return profile ? [profile.displayName, ...(profile.ownNames ?? [])].filter((n) => n.trim()) : [];
}

/**
 * Shared businesses. A business is a space of its own, businesses/{id}, with the same collections as a user's
 * (accounts, transactions, imports, categories, rules, receipts, invoices, invoicePayments). Its owner, and the
 * people they let in, reach it from their own accounts. Only the Cloud Functions change who's a member.
 */
export type Role = 'owner' | 'editor' | 'viewer';

/** Someone who can open a business, and how far (businesses/{id}.members[uid]). */
export interface Member {
  role: Role;
  email: string | null;
  name: string;
  /** When they got access (ms). */
  since: number;
  /** The uid who let them in (the owner's own, for the owner). */
  addedBy: string;
}

/** An invitation to a business (businesses/{id}/invites/{inviteId}), for the person with that email to accept. */
export interface Invite {
  id: string;
  businessId: string;
  /** Lowercase. Only someone signed in with this verified address can accept it. */
  email: string;
  role: Exclude<Role, 'owner'>;
  businessName: string;
  invitedBy: string;
  invitedByName: string;
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'accepted' | 'revoked';
  acceptedBy?: string;
}

/**
 * A business's document, businesses/{id}: its settings (as Business), whose it is and who else can open it.
 * `members`, `memberUids`, `ownerUid`, `status` and the rest below `hst` are written by the functions only.
 */
export interface BusinessDoc extends Business {
  ownerUid: string;
  ownerName: string;
  /** The owner's display name and other names, so anyone's import of an e-Transfer to or from them sees a transfer. */
  ownerNames: string[];
  members: Record<string, Member>;
  /** The members' uids, for the "my businesses" query (Firestore can't query a map's keys). */
  memberUids: string[];
  /** The owner's GST/HST registration, copied from their profile (it's the person's, not the business's). Null: not registered. */
  hst: HstRegistration | null;
  /** How many businesses the owner's registration covers, so a member who sees fewer knows the return covers more. */
  registrationCovers: number;
  /** As Profile.dismissedPaymentChecks, for this business's payments (moved here from the profile). */
  dismissedPaymentChecks?: string[];
  /**
   * When the owner's personal-card expenses filed to it were last all mirrored into it (syncMirrors, or the migration's
   * end). Unset: never, and invitations wait for it (a member would see the business without them).
   */
  mirrorsSyncedAt?: number;
  /** 'migrating' while migrateToSharedBusinesses copies it, then 'active'; 'rolledBack' once copied back to the profile. */
  status: 'migrating' | 'active' | 'rolledBack';
  createdAt: number;
  /** The uid whose profile it was copied from, when the migration made it. */
  migratedFrom?: string;
  schema: 1;
}

/**
 * A business as the signed-in user sees it: its settings, their role in it, and whose it is. In legacy mode
 * (Profile.layout unset, businesses in the profile) every business is the user's own: role 'owner', not shared.
 */
export type BusinessAccess = Business & {
  role: Role;
  ownerUid: string;
  ownerName: string;
  /**
   * As BusinessDoc.ownerNames (layout 2): the names an e-Transfer to or from the owner shows, so a member's import of
   * the business's statement files the owner's own e-Transfers as transfers, not the member's (namesFor).
   */
  ownerNames?: string[];
  /** The owner's GST/HST registration. Null: not registered. */
  hst: HstRegistration | null;
  /** Someone else's business, shared with this user. */
  shared: boolean;
  /** Payment checks dismissed on the Invoices screen: the business's own on layout 2, the profile's in legacy mode. */
  dismissedPaymentChecks?: string[];
  /** Who can open it, by uid (layout 2; none in legacy mode, where it's the user's alone). */
  members?: Record<string, Member>;
  /** How many businesses the owner's GST/HST registration covers (layout 2): a member who sees fewer sees part of the return. */
  registrationCovers?: number;
  /** As BusinessDoc.mirrorsSyncedAt: unset, invitations wait. */
  mirrorsSyncedAt?: number;
};

export interface DateRange {
  /** inclusive, "YYYY-MM-DD" */
  from: string;
  /** inclusive, "YYYY-MM-DD" */
  to: string;
}
