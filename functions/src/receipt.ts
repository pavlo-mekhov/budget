/**
 * What Claude is asked to read off a receipt, and the shape it must answer in. Amounts are integer cents,
 * as everywhere in the app. The app checks the answer again (src/lib/receipts.ts) before using it.
 */

export const RECEIPT_PROMPT = `Read this receipt or invoice and report what it says.

- Amounts are integer cents: $12.34 is 1234. Discounts and refunds are negative.
- totalCents: the amount paid in the end, including tax and tip.
- subtotalCents: the amount before tax, if printed.
- taxCents: all sales tax together (GST, HST, PST, QST), if printed.
- lines: every item or service line with its own price, before tax, as printed. Leave out subtotal, tax, total, tender and change lines.
- date: the purchase date as YYYY-MM-DD.
- merchant: the business's name as printed.
- currency: the ISO code, e.g. CAD or USD, if you can tell.

Use null for anything that isn't on the receipt. Don't guess.`;

const nullable = (type: 'string' | 'integer') => ({ anyOf: [{ type }, { type: 'null' }] });

export const RECEIPT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['merchant', 'date', 'currency', 'totalCents', 'subtotalCents', 'taxCents', 'lines'],
  properties: {
    merchant: nullable('string'),
    date: nullable('string'),
    currency: nullable('string'),
    totalCents: nullable('integer'),
    subtotalCents: nullable('integer'),
    taxCents: nullable('integer'),
    lines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['description', 'amountCents'],
        properties: {
          description: { type: 'string' },
          amountCents: { type: 'integer' },
        },
      },
    },
  },
};

/** The media types Claude reads, from a receipt's stored content type. */
export function mediaTypeOf(contentType: string): 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf' | null {
  return contentType === 'image/jpeg' || contentType === 'image/png' || contentType === 'image/webp' || contentType === 'application/pdf' ? contentType : null;
}
