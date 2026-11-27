/**
 * What a model is asked to read off a scanned receipt, the JSON schema its answer must follow (structured outputs,
 * so it's always JSON of this shape), and the check that cleans the answer before anything stores it. Amounts are
 * integer cents, as everywhere in the app; a refund's are negative.
 */

export const SCAN_PROMPT = `Read this receipt and report what it shows, for a Canadian sole proprietor's GST/HST records.

The photo may be sideways or upside down, and a long receipt may come as several overlapping parts of one photo. Read it as one receipt. Ignore anything handwritten when reading amounts and dates (report it in handwriting).

Amounts are integer cents: $12.34 is 1234. Use null for anything not printed (an empty string for a text field that can't be null). Don't guess or work out a value that isn't printed.

- kind: purchase, or refund for a return, refund or credit (the receipt says REFUND, RETURN or CREDIT, or its amounts are negative or in parentheses).
- For a refund, give every amount as a negative number, however it's printed: -24.92, (24.92) and "24.92 CR" are all -2492.
- date: the date of this receipt, YYYY-MM-DD. A refund prints two dates: its own (with the time, or at the top or bottom like any receipt) and the original sale's (next to ORIG, Orig Str, Original receipt or the original invoice). date is the refund's own; the sale's goes in originalDate.
- dateText: that date exactly as printed (e.g. "06/11/26", "11/03/2026 18:55", "2026-11-10").
- time: the time of this sale (or refund) as printed with its date, in 24-hour HH:MM ("6:55 PM" is "18:55"). Empty if no time is printed.
- otherDates: every other date printed for a transaction (the original sale's, a refund's, a transaction line's like "387 82641 3 03 11/03/26 18:55"), exactly as printed, separated by "; ". Include the same date printed again in another form (under a barcode, "17/08/2026" for "17/08/26"). Leave out survey deadlines, return-by and expiry dates. Empty if none.
- dateOrder: how this receipt writes dates: ymd, dmy or mdy, judged from this receipt only (another date on it whose day is over 12, a month written as a word), or unclear when nothing on it settles whether 06/11 is the 6th of November or June 11. Never from the country, the store or what's usual: Canadian receipts print both orders.
- vendorName: the business's name (the trade name at the top, or in the logo if that's the only place it is, or the legal name in the footer when the top is cut off; not the card processor).
- vendorAddress: the vendor's street address, city and province, if printed.
- description: what was bought or returned, in a few words (e.g. "2x4 lumber, screws", "regular gas 119.1 L", "return: 2 bags concrete mix").
- subtotalCents: the amount before tax, if printed: the items plus any delivery, freight, shipping, fuel surcharge or other fee charged before tax. When such a fee is printed after the subtotal line, add it to that subtotal.
- taxCents: the GST or HST charged, all of it together, including when it's printed as "included" in the price or split into federal and provincial parts (FHST + PHST, or GST + the provincial part of HST: add them up). Not PST or QST.
- otherTaxCents: any other sales tax (PST, QST), if printed.
- tipCents: a tip or gratuity, if printed.
- totalCents: the amount actually paid (or refunded) in the end, after tax and tip, and after anything in redeemedCents: TOTAL 47.86, CTM REDEEMED 2.50, VISA TEND 45.36 is 4536.
- redeemedCents: store money, a gift card, loyalty points or a coupon used to pay after the total and tax (Canadian Tire Money "CTM REDEEMED", "GIFT CARD", "POINTS REDEEMED"), as a positive amount: 250 in that example. Not a discount or coupon on an item taken off before the subtotal, nor store money or points earned on this purchase or a balance left on a card ("CTM EARNED", "e-CTM", "POINTS EARNED", "BALANCE"). Null if none. When it pays the whole total, give the till's total as totalCents and null here.
- Read every amount digit by digit as printed, even where the subtotal, tax and total don't add up: never change one to make them agree, and never leave a printed subtotal or tax out. Faded print can make an 8 look like a 3 or a 6 like a 5; the app checks the arithmetic and puts a misread digit right itself.
- gstNumber: the vendor's GST/HST registration number as printed (e.g. "123456789 RT0001", "R123456789", "123456789"), if printed.
- recipientName: the buyer's name or business name, if the receipt or invoice names the customer (Sold to, Customer, Bill to).
- documentNumber: this receipt's own number: invoice, transaction, refund or receipt number, as printed (with the store and register numbers if they're printed with it).
- transactionId: a long transaction ID printed on a line of its own, most often just under or over the barcode (e.g. "0042526083142337000000010053" under a Canadian Tire receipt's barcode), digits only, every digit. This receipt's own, never the original sale's a refund names. Empty if none.
- originalReference: for a refund, what it says about the original sale: its receipt, transaction or invoice number, store and register, as printed (e.g. "ORIG REC 7033 001 31532", "Orig Str 82641 Trx 28", "Invoice 2384208", "ORIG TRN ID:0042526083142337000000010053"). Null for a purchase.
- originalDate: for a refund, the original sale's date if printed (often on the same line as originalReference), YYYY-MM-DD.
- paymentMethod: how it was paid (or refunded): card (credit card), debit, cash, e_transfer, cheque or other. Null if it doesn't say.
- cardType: the card brand if printed (Visa, Mastercard, Amex, Interac).
- cardLast4: the card's last 4 digits, if printed.
- currency: the ISO code (CAD, USD...). Null if nothing on the receipt says.
- rotation: how far the photo must be turned clockwise for the text to be upright: 0, 90, 180 or 270.
- handwriting: marks made by hand in pen or pencil (circles, ticks, notes), transcribed in a few words; not printed text, even in an italic or script font. Empty if none.
- documentType: receipt for a store or restaurant receipt (usually a narrow paper slip with the items); invoice for a full-page (A4 or letter) invoice, bill or statement of a sale; payment_slip for a card terminal's slip that only shows a payment (the amount, card, approval or auth code, "APPROVED") and no items. A receipt that lists items and also prints the card payment at the bottom is a receipt.
- page, pageCount: the page this is and how many pages there are, when printed ("Page 2 of 3": 2 and 3; "Page 2": 2 and 0). 0 for what isn't printed. A file of several pages is one document: give the page and count printed on its first page.
- For one page of an invoice of several pages, read what this page shows: the total is usually only on the last page, so a page without it has null totals; that's not a reason for low confidence.
- confidence: high if every amount and the date are clear; medium if something was hard to read but you're fairly sure; low if an amount or the date is unreadable or cut off, or this isn't a receipt. A date printed clearly whose day and month could be either way round (11/06/2026) is not a reason for medium or low: give it, with dateOrder unclear, which is checked separately.
- confidenceNote: one short sentence on what was hard to read, or null. For a photo that isn't a receipt, say what it shows instead ("A photo of a dog", "A shopping list").
- photoProblem: what's wrong with the photo itself, that taking it again would fix: not_a_receipt (no receipt, invoice, bill or payment slip in it at all: a person, a screen, a list, a page of something else; use nulls for what can't be read); blurry (out of focus or shaken, so text is hard to read); cut_off (part of the receipt, such as the total or the top, is outside the photo); too_dark; glare (a reflection hides text). none when the photo is fine, even if the receipt itself is faded or crumpled. Pick the one that matters most.`;

const nullable = (type: 'string' | 'integer') => ({ anyOf: [{ type }, { type: 'null' }] });
/**
 * Text that may be missing, as "" rather than null: structured outputs take at most 16 fields of a union type
 * (nullable included) across a request, so only the fields that matter most can be null. parseExtraction reads ""
 * as null.
 */
const text_ = { type: 'string' } as const;

export const SCAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'kind',
    'date',
    'dateText',
    'time',
    'otherDates',
    'dateOrder',
    'vendorName',
    'vendorAddress',
    'description',
    'subtotalCents',
    'taxCents',
    'otherTaxCents',
    'tipCents',
    'totalCents',
    'redeemedCents',
    'gstNumber',
    'recipientName',
    'documentNumber',
    'transactionId',
    'originalReference',
    'originalDate',
    'paymentMethod',
    'cardType',
    'cardLast4',
    'currency',
    'rotation',
    'handwriting',
    'confidence',
    'confidenceNote',
    'documentType',
    'page',
    'pageCount',
    'photoProblem',
  ],
  properties: {
    kind: { type: 'string', enum: ['purchase', 'refund'] },
    date: nullable('string'),
    dateText: text_,
    time: text_,
    otherDates: text_,
    dateOrder: { type: 'string', enum: ['ymd', 'dmy', 'mdy', 'unclear'] },
    vendorName: nullable('string'),
    vendorAddress: text_,
    description: nullable('string'),
    subtotalCents: nullable('integer'),
    taxCents: nullable('integer'),
    otherTaxCents: nullable('integer'),
    tipCents: nullable('integer'),
    totalCents: nullable('integer'),
    redeemedCents: nullable('integer'),
    gstNumber: nullable('string'),
    recipientName: nullable('string'),
    documentNumber: text_,
    transactionId: text_,
    originalReference: text_,
    originalDate: text_,
    paymentMethod: { anyOf: [{ type: 'string', enum: ['card', 'debit', 'cash', 'e_transfer', 'cheque', 'other'] }, { type: 'null' }] },
    cardType: text_,
    cardLast4: text_,
    currency: text_,
    rotation: { type: 'integer', enum: [0, 90, 180, 270] },
    handwriting: text_,
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    confidenceNote: text_,
    documentType: { type: 'string', enum: ['receipt', 'invoice', 'payment_slip'] },
    page: { type: 'integer' },
    pageCount: { type: 'integer' },
    photoProblem: { type: 'string', enum: ['none', 'not_a_receipt', 'blurry', 'cut_off', 'too_dark', 'glare'] },
  },
};

export const PAYMENT_METHODS = ['card', 'debit', 'cash', 'e_transfer', 'cheque', 'other'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export type Confidence = 'high' | 'medium' | 'low';
export type ReceiptKind = 'purchase' | 'refund';
export type DateOrder = 'ymd' | 'dmy' | 'mdy' | 'unclear';
export type Rotation = 0 | 90 | 180 | 270;
/** A store's receipt, a full-page invoice, or a card terminal's slip that shows only the payment. */
export const DOCUMENT_TYPES = ['receipt', 'invoice', 'payment_slip'] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];
/** What's wrong with the photo itself, if anything: what the person can fix by taking it again (or deleting it). */
export const PHOTO_PROBLEMS = ['none', 'not_a_receipt', 'blurry', 'cut_off', 'too_dark', 'glare'] as const;
export type PhotoProblem = (typeof PHOTO_PROBLEMS)[number];

/** A scan's reading, cleaned (parseExtraction). Currency is CAD unless the receipt says otherwise. A refund's amounts are negative. */
export interface Extraction {
  kind: ReceiptKind;
  date: string | null;
  dateText: string | null;
  /** The time of the sale as printed, "HH:MM" (24-hour); null when none is. Tells two photos of one receipt from two sales. */
  time: string | null;
  /** Other transaction dates printed, as printed, "; " between them: what settles a refund's own date. */
  otherDates: string | null;
  dateOrder: DateOrder;
  vendorName: string | null;
  vendorAddress: string | null;
  description: string | null;
  subtotalCents: number | null;
  taxCents: number | null;
  otherTaxCents: number | null;
  tipCents: number | null;
  totalCents: number | null;
  /** Store money, a gift card or points used to pay after the total and tax: the total is what's left, paid the usual way. */
  redeemedCents: number | null;
  gstNumber: string | null;
  recipientName: string | null;
  documentNumber: string | null;
  /** A long transaction ID printed on its own (under the barcode), digits only: what a refund's "ORIG TRN ID" names. */
  transactionId: string | null;
  originalReference: string | null;
  originalDate: string | null;
  paymentMethod: PaymentMethod | null;
  cardType: string | null;
  cardLast4: string | null;
  currency: string;
  /** Degrees clockwise the image needs to be upright, as the model saw it. */
  rotation: Rotation;
  handwriting: string | null;
  confidence: Confidence;
  confidenceNote: string | null;
  documentType: DocumentType;
  /** The page this is and how many there are, as printed; 0 when not printed. */
  page: number;
  pageCount: number;
  photoProblem: PhotoProblem;
}

const text =(v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().replace(/\s+/g, ' ').slice(0, max) : null);
const cents = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && Math.abs(v) < 1e11 ? v : null);

/** "YYYY-MM-DD" when it's a real day, else null. */
export function isoDate(v: unknown): string | null {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : null;
}

/**
 * A GST/HST number cleaned up: "123456789 RT0001" for a full registration number, "123456789" for the business
 * number alone (receipts often print just that, or the older "R123456789"). Anything else is left as printed, and
 * validate flags it.
 */
export function normalizeGstNumber(v: string | null): string | null {
  if (!v) return null;
  const compact = v.toUpperCase().replace(/[\s.-]+/g, '');
  const m = /^R?(\d{9})(?:RT(\d{4}))?$/.exec(compact);
  if (!m) return v;
  return m[2] ? `${m[1]} RT${m[2]}` : m[1];
}

/** "HH:MM" from a time as the model gave it ("18:55", "6:55 PM", "18:55:07"), or null when it isn't one. */
export function clockTime(v: unknown): string | null {
  const m = typeof v === 'string' ? /^\s*(\d{1,2})[:h.](\d{2})(?::\d{2})?\s*([ap]\.?m\.?)?\s*$/i.exec(v) : null;
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  const half = m[3]?.[0].toLowerCase();
  if (half && (h < 1 || h > 12)) return null;
  if (half === 'p' && h < 12) h += 12;
  if (half === 'a' && h === 12) h = 0;
  return h <= 23 && min <= 59 ? `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}` : null;
}

/** A printed page number, or 0 for none (or nonsense). */
const pageNumber = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 999 ? v : 0);

const AMOUNTS = ['subtotalCents', 'taxCents', 'otherTaxCents', 'tipCents', 'totalCents', 'redeemedCents'] as const;

/** The model's answer cleaned up, or null when it isn't the expected shape at all. */
export function parseExtraction(value: unknown): Extraction | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  const confidence = r.confidence === 'high' || r.confidence === 'medium' || r.confidence === 'low' ? r.confidence : null;
  if (!confidence) return null;
  const currency = text(r.currency, 3)?.toUpperCase();
  const last4 = text(r.cardLast4, 4);
  const amounts = Object.fromEntries(AMOUNTS.map((k) => [k, cents(r[k])])) as Record<(typeof AMOUNTS)[number], number | null>;
  // A refund's amounts are negative, and negative amounts are a refund, whichever the model got right.
  const kind: ReceiptKind = r.kind === 'refund' || (amounts.totalCents ?? 0) < 0 ? 'refund' : 'purchase';
  if (kind === 'refund') for (const k of AMOUNTS) if (amounts[k] != null && amounts[k]! > 0) amounts[k] = -amounts[k]!;
  // Store money has the purchase's sign too, however the till printed it ("CTM REDEEMED -2.62").
  if (kind === 'purchase' && amounts.redeemedCents != null) amounts.redeemedCents = Math.abs(amounts.redeemedCents);
  const { subtotalCents: sub, taxCents: tax, otherTaxCents: other, tipCents: tip } = amounts;
  const parts = sub == null ? null : sub + (tax ?? 0) + (other ?? 0) + (tip ?? 0);
  // Store money that paid for it all: read at the till's total, as before store money was read, so it pairs and confirms.
  // So is a total read as that same amount, when the subtotal and taxes add up to it (or none are printed to say it's half).
  const [paid, used] = [amounts.totalCents, amounts.redeemedCents];
  if (used && (!paid || (Math.abs(used - paid) <= 2 && (parts == null || Math.abs(parts - paid) <= 2)))) [amounts.totalCents, amounts.redeemedCents] = [paid || used, null];
  if (amounts.redeemedCents === 0) amounts.redeemedCents = null;
  // The total is what was paid the usual way, after store money: a total read as printed above it (the subtotal and
  // taxes add up to it) is that less the store money.
  const { totalCents: total, redeemedCents: redeemed } = amounts;
  if (redeemed && parts != null && total != null && Math.abs(redeemed) < Math.abs(total) && Math.abs(parts - total) <= 2) {
    amounts.totalCents = total - redeemed;
  }
  const rotation = [0, 90, 180, 270].includes(r.rotation as number) ? (r.rotation as Rotation) : 0;
  // Too few digits to say which sale it is: a register or lane number, not a transaction ID.
  const transactionDigits = typeof r.transactionId === 'string' ? r.transactionId.replace(/\D/g, '').slice(0, 40) : '';
  const dateOrder = ['ymd', 'dmy', 'mdy'].includes(r.dateOrder as string) ? (r.dateOrder as DateOrder) : 'unclear';
  return {
    kind,
    date: isoDate(r.date),
    dateText: text(r.dateText, 40),
    time: clockTime(r.time),
    otherDates: text(r.otherDates, 200),
    dateOrder,
    vendorName: text(r.vendorName, 120),
    vendorAddress: text(r.vendorAddress, 200),
    description: text(r.description, 200),
    ...amounts,
    gstNumber: normalizeGstNumber(text(r.gstNumber, 40)),
    recipientName: text(r.recipientName, 120),
    documentNumber: text(r.documentNumber, 80),
    transactionId: transactionDigits.length >= 8 ? transactionDigits : null,
    originalReference: kind === 'refund' ? text(r.originalReference, 120) : null,
    originalDate: kind === 'refund' ? isoDate(r.originalDate) : null,
    paymentMethod: (PAYMENT_METHODS as readonly unknown[]).includes(r.paymentMethod) ? (r.paymentMethod as PaymentMethod) : null,
    cardType: text(r.cardType, 30),
    cardLast4: last4 && /^\d{4}$/.test(last4) ? last4 : null,
    currency: currency && /^[A-Z]{3}$/.test(currency) ? currency : 'CAD',
    rotation,
    handwriting: text(r.handwriting, 200),
    confidence,
    confidenceNote: text(r.confidenceNote, 300),
    documentType: (DOCUMENT_TYPES as readonly unknown[]).includes(r.documentType) ? (r.documentType as DocumentType) : 'receipt',
    page: pageNumber(r.page),
    pageCount: pageNumber(r.pageCount),
    photoProblem: (PHOTO_PROBLEMS as readonly unknown[]).includes(r.photoProblem) ? (r.photoProblem as PhotoProblem) : 'none',
  };
}
