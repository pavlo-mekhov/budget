/**
 * What a model is asked to read off a scanned receipt, the JSON schema its answer must follow (structured outputs,
 * so it's always JSON of this shape), and the check that cleans the answer before anything stores it. Amounts are
 * integer cents, as everywhere in the app.
 */

export const SCAN_PROMPT = `Read this receipt and report what it shows, for a Canadian sole proprietor's GST/HST records.

Amounts are integer cents: $12.34 is 1234. Use null for anything not printed on the receipt. Don't guess or work out a value that isn't printed.

- date: the purchase date, YYYY-MM-DD.
- vendorName: the business's name as printed (the trade name at the top, not the card processor).
- vendorAddress: the vendor's street address, city and province, if printed.
- description: what was bought, in a few words (e.g. "2x4 lumber, screws", "unleaded gas 42.1 L", "lunch for 2").
- subtotalCents: the amount before tax, if printed.
- taxCents: the GST or HST charged, all of it together. Not PST or QST.
- otherTaxCents: any other sales tax (PST, QST), if printed.
- tipCents: a tip or gratuity, if printed.
- totalCents: the amount actually paid in the end, after tax and tip.
- gstNumber: the vendor's GST/HST registration number, usually 9 digits then RT and 4 digits (e.g. 123456789 RT0001), if printed.
- recipientName: the buyer's name or business name, if the receipt or invoice names the customer.
- paymentMethod: how it was paid: card (credit card), debit, cash, e_transfer, cheque or other. Null if it doesn't say.
- cardType: the card brand if printed (Visa, Mastercard, Amex, Interac).
- cardLast4: the card's last 4 digits, if printed.
- currency: the ISO code (CAD, USD...). Null if nothing on the receipt says.
- confidence: high if every amount and the date are clear; medium if something was hard to read but you're fairly sure; low if an amount or the date is unreadable, cut off or ambiguous, or this isn't a receipt.
- confidenceNote: one short sentence on what was hard to read, or null.`;

const nullable = (type: 'string' | 'integer') => ({ anyOf: [{ type }, { type: 'null' }] });

export const SCAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'date',
    'vendorName',
    'vendorAddress',
    'description',
    'subtotalCents',
    'taxCents',
    'otherTaxCents',
    'tipCents',
    'totalCents',
    'gstNumber',
    'recipientName',
    'paymentMethod',
    'cardType',
    'cardLast4',
    'currency',
    'confidence',
    'confidenceNote',
  ],
  properties: {
    date: nullable('string'),
    vendorName: nullable('string'),
    vendorAddress: nullable('string'),
    description: nullable('string'),
    subtotalCents: nullable('integer'),
    taxCents: nullable('integer'),
    otherTaxCents: nullable('integer'),
    tipCents: nullable('integer'),
    totalCents: nullable('integer'),
    gstNumber: nullable('string'),
    recipientName: nullable('string'),
    paymentMethod: { anyOf: [{ type: 'string', enum: ['card', 'debit', 'cash', 'e_transfer', 'cheque', 'other'] }, { type: 'null' }] },
    cardType: nullable('string'),
    cardLast4: nullable('string'),
    currency: nullable('string'),
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    confidenceNote: nullable('string'),
  },
};

export const PAYMENT_METHODS = ['card', 'debit', 'cash', 'e_transfer', 'cheque', 'other'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export type Confidence = 'high' | 'medium' | 'low';

/** A scan's reading, cleaned (parseExtraction). Currency is CAD unless the receipt says otherwise. */
export interface Extraction {
  date: string | null;
  vendorName: string | null;
  vendorAddress: string | null;
  description: string | null;
  subtotalCents: number | null;
  taxCents: number | null;
  otherTaxCents: number | null;
  tipCents: number | null;
  totalCents: number | null;
  gstNumber: string | null;
  recipientName: string | null;
  paymentMethod: PaymentMethod | null;
  cardType: string | null;
  cardLast4: string | null;
  currency: string;
  confidence: Confidence;
  confidenceNote: string | null;
}

const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().replace(/\s+/g, ' ').slice(0, max) : null);
const cents = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && Math.abs(v) < 1e11 ? v : null);

/** "YYYY-MM-DD" when it's a real day, else null. */
export function isoDate(v: unknown): string | null {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : null;
}

/** A GST/HST number as 123456789 RT0001 when it has that shape; otherwise as printed (validate flags it). */
export function normalizeGstNumber(v: string | null): string | null {
  if (!v) return null;
  const m = /^(\d{9})\s*-?\s*RT\s*-?\s*(\d{4})$/i.exec(v.replace(/\s+/g, ' ').trim());
  return m ? `${m[1]} RT${m[2]}` : v;
}

/** The model's answer cleaned up, or null when it isn't the expected shape at all. */
export function parseExtraction(value: unknown): Extraction | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  const confidence = r.confidence === 'high' || r.confidence === 'medium' || r.confidence === 'low' ? r.confidence : null;
  if (!confidence) return null;
  const currency = text(r.currency, 3)?.toUpperCase();
  const last4 = text(r.cardLast4, 4);
  return {
    date: isoDate(r.date),
    vendorName: text(r.vendorName, 120),
    vendorAddress: text(r.vendorAddress, 200),
    description: text(r.description, 200),
    subtotalCents: cents(r.subtotalCents),
    taxCents: cents(r.taxCents),
    otherTaxCents: cents(r.otherTaxCents),
    tipCents: cents(r.tipCents),
    totalCents: cents(r.totalCents),
    gstNumber: normalizeGstNumber(text(r.gstNumber, 40)),
    recipientName: text(r.recipientName, 120),
    paymentMethod: (PAYMENT_METHODS as readonly unknown[]).includes(r.paymentMethod) ? (r.paymentMethod as PaymentMethod) : null,
    cardType: text(r.cardType, 30),
    cardLast4: last4 && /^\d{4}$/.test(last4) ? last4 : null,
    currency: currency && /^[A-Z]{3}$/.test(currency) ? currency : 'CAD',
    confidence,
    confidenceNote: text(r.confidenceNote, 300),
  };
}
