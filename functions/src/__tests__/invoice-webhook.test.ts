import { createHmac } from 'node:crypto';

import { authenticateWebhook, invoiceWrite, MAX_BODY_BYTES, parseWebhookEvent, signatureFor, signatureMatches, storedId, timestampFresh } from '../invoice-webhook';

const secret = 'a'.repeat(64);
const now = Date.UTC(2026, 9, 24, 15, 0, 0);
const ts = String(now / 1000);

const invoice = {
  id: 'inv_1024',
  number: '1024',
  client: { id: 'cli_7', name: 'Acme Ltd.' },
  issueDate: '2026-10-01',
  dueDate: '2026-10-31',
  currency: 'CAD',
  subtotalCents: 100000,
  taxCents: 13000,
  totalCents: 113000,
  status: 'sent',
  url: 'https://invoices.example.com/i/1024',
  updatedAt: '2026-10-24T15:04:05Z',
};
const payment = { id: 'pay_9', invoiceId: 'inv_1024', amountCents: 113000, date: '2026-10-20', method: 'etransfer', reference: 'CA1234' };

describe('timestampFresh', () => {
  it('takes unix seconds within 5 minutes either way', () => {
    expect(timestampFresh(ts, now)).toBe(true);
    expect(timestampFresh(String(now / 1000 - 300), now)).toBe(true);
    expect(timestampFresh(String(now / 1000 + 300), now)).toBe(true);
  });

  it('refuses older, later, missing and malformed ones', () => {
    expect(timestampFresh(String(now / 1000 - 301), now)).toBe(false);
    expect(timestampFresh(String(now / 1000 + 301), now)).toBe(false);
    expect(timestampFresh(undefined, now)).toBe(false);
    expect(timestampFresh('', now)).toBe(false);
    // Milliseconds aren't seconds, and nothing but digits.
    expect(timestampFresh(String(now), now)).toBe(false);
    expect(timestampFresh(`${ts}.5`, now)).toBe(false);
    expect(timestampFresh(` ${ts}`, now)).toBe(false);
  });
});

describe('signatureMatches', () => {
  const body = Buffer.from(JSON.stringify({ type: 'payment.recorded', payment }));

  it('is the hex HMAC-SHA256 of "<timestamp>.<raw body>" with the secret as the key', () => {
    const hex = createHmac('sha256', secret).update(`${ts}.${body.toString('utf8')}`).digest('hex');
    expect(signatureFor(secret, ts, body)).toBe(`sha256=${hex}`);
    expect(signatureMatches(secret, ts, body, `sha256=${hex}`)).toBe(true);
    // Uppercase hex is the same bytes.
    expect(signatureMatches(secret, ts, body, `sha256=${hex.toUpperCase()}`)).toBe(true);
  });

  it('fails for another secret, timestamp or body, or a changed byte', () => {
    const header = signatureFor(secret, ts, body);
    expect(signatureMatches('b'.repeat(64), ts, body, header)).toBe(false);
    expect(signatureMatches(secret, String(Number(ts) + 1), body, header)).toBe(false);
    expect(signatureMatches(secret, ts, Buffer.concat([body, Buffer.from(' ')]), header)).toBe(false);
    const flipped = header.slice(0, -1) + (header.endsWith('0') ? '1' : '0');
    expect(signatureMatches(secret, ts, body, flipped)).toBe(false);
  });

  it('fails, without throwing, on a missing or malformed header', () => {
    const hex = signatureFor(secret, ts, body).slice('sha256='.length);
    for (const header of [undefined, '', hex, `sha1=${hex}`, `sha256=${hex.slice(2)}`, `sha256=${hex}00`, `sha256=${'z'.repeat(64)}`]) {
      expect(signatureMatches(secret, ts, body, header)).toBe(false);
    }
  });

  it('signs the raw bytes, so re-serialized JSON doesn’t match', () => {
    const spaced = Buffer.from(JSON.stringify({ type: 'payment.recorded', payment }, null, 2));
    expect(signatureMatches(secret, ts, spaced, signatureFor(secret, ts, body))).toBe(false);
  });
});

describe('parseWebhookEvent', () => {
  it('reads an invoice, with updatedAt as milliseconds', () => {
    expect(parseWebhookEvent({ type: 'invoice.upserted', invoice })).toEqual({
      ok: true,
      event: { type: 'invoice.upserted', invoice: { ...invoice, updatedAt: Date.UTC(2026, 9, 24, 15, 4, 5) } },
    });
  });

  it('takes a null or missing due date and URL, and an offset timestamp', () => {
    const { dueDate: _d, url: _u, ...rest } = invoice;
    const parsed = parseWebhookEvent({ type: 'invoice.upserted', invoice: { ...rest, updatedAt: '2026-10-24T11:04:05.250-04:00' } });
    expect(parsed.ok && parsed.event.type === 'invoice.upserted' && parsed.event.invoice).toMatchObject({ dueDate: null, url: null, updatedAt: Date.UTC(2026, 9, 24, 15, 4, 5, 250) });
    expect(parseWebhookEvent({ type: 'invoice.upserted', invoice: { ...invoice, dueDate: null, url: null } }).ok).toBe(true);
  });

  it('keeps only the known fields', () => {
    const parsed = parseWebhookEvent({ type: 'invoice.upserted', extra: 1, invoice: { ...invoice, notes: 'secret notes', client: { ...invoice.client, email: 'a@b.c' } } });
    expect(parsed.ok && parsed.event.type === 'invoice.upserted' && Object.keys(parsed.event.invoice)).not.toContain('notes');
    expect(parsed.ok && parsed.event.type === 'invoice.upserted' && parsed.event.invoice.client).toEqual({ id: 'cli_7', name: 'Acme Ltd.' });
  });

  it('refuses an invoice with any field wrong, naming the field', () => {
    const cases: [string, Record<string, unknown>][] = [
      ['id', { id: 'a/b' }],
      ['id', { id: '' }],
      ['number', { number: '' }],
      ['number', { number: 1024 }],
      ['client', { client: null }],
      ['client.id', { client: { id: 7, name: 'Acme' } }],
      ['client.name', { client: { id: 'c', name: '  ' } }],
      ['issueDate', { issueDate: '2026-02-30' }],
      ['issueDate', { issueDate: '2026-10-01T00:00:00Z' }],
      ['dueDate', { dueDate: '31/10/2026' }],
      ['currency', { currency: 'EUR' }],
      ['subtotalCents', { subtotalCents: 1000.5 }],
      ['subtotalCents', { subtotalCents: -1 }],
      ['taxCents', { taxCents: '13000' }],
      ['totalCents', { totalCents: 2 ** 53 }],
      ['status', { status: 'draft' }],
      ['url', { url: 'http://insecure.example.com' }],
      ['url', { url: 'javascript:alert(1)' }],
      ['updatedAt', { updatedAt: 1729782245000 }],
      ['updatedAt', { updatedAt: '2026-10-24 15:04:05' }],
      ['updatedAt', { updatedAt: '2026-13-24T15:04:05Z' }],
    ];
    for (const [field, patch] of cases) {
      expect(parseWebhookEvent({ type: 'invoice.upserted', invoice: { ...invoice, ...patch } })).toEqual({ ok: false, error: `invoice.${field} is missing or invalid.` });
    }
  });

  it('refuses a total that isn’t the subtotal plus tax', () => {
    expect(parseWebhookEvent({ type: 'invoice.upserted', invoice: { ...invoice, totalCents: 113001 } })).toEqual({ ok: false, error: 'invoice.totalCents must equal subtotalCents + taxCents.' });
  });

  it('reads a payment, trimming the reference and leaving a blank one null', () => {
    expect(parseWebhookEvent({ type: 'payment.recorded', payment: { ...payment, reference: ' CA1234 ' } })).toEqual({ ok: true, event: { type: 'payment.recorded', payment } });
    const blank = parseWebhookEvent({ type: 'payment.recorded', payment: { ...payment, reference: '' } });
    expect(blank.ok && blank.event.type === 'payment.recorded' && blank.event.payment.reference).toBeNull();
    const { reference: _r, ...noReference } = payment;
    expect(parseWebhookEvent({ type: 'payment.recorded', payment: noReference }).ok).toBe(true);
  });

  it('takes every method: e-Transfer, cheque, cash, card, and other when none was recorded', () => {
    for (const method of ['etransfer', 'cheque', 'cash', 'card', 'other']) {
      expect(parseWebhookEvent({ type: 'payment.recorded', payment: { ...payment, method } })).toEqual({ ok: true, event: { type: 'payment.recorded', payment: { ...payment, method } } });
    }
  });

  it('refuses a payment with any field wrong', () => {
    const cases: [string, Record<string, unknown>][] = [
      ['id', { id: null }],
      ['invoiceId', { invoiceId: '../x' }],
      ['amountCents', { amountCents: 0 }],
      ['amountCents', { amountCents: -500 }],
      ['amountCents', { amountCents: 12.5 }],
      ['date', { date: '2026-10-32' }],
      ['method', { method: 'paypal' }],
      ['method', { method: null }],
      ['reference', { reference: 'x'.repeat(201) }],
      ['reference', { reference: 5 }],
    ];
    for (const [field, patch] of cases) {
      expect(parseWebhookEvent({ type: 'payment.recorded', payment: { ...payment, ...patch } })).toEqual({ ok: false, error: `payment.${field} is missing or invalid.` });
    }
  });

  it('refuses an unknown event, or a body that isn’t an object', () => {
    expect(parseWebhookEvent({ type: 'invoice.deleted', invoice })).toEqual({ ok: false, error: 'Unknown event type.' });
    expect(parseWebhookEvent([{ type: 'invoice.upserted', invoice }]).ok).toBe(false);
    expect(parseWebhookEvent(null).ok).toBe(false);
    expect(parseWebhookEvent({ type: 'invoice.upserted' })).toEqual({ ok: false, error: 'invoice is missing or invalid.' });
  });

  it('allows a body the size of a real invoice many times over', () => {
    expect(Buffer.byteLength(JSON.stringify({ type: 'invoice.upserted', invoice }))).toBeLessThan(MAX_BODY_BYTES / 50);
  });
});

describe('invoiceWrite', () => {
  it('writes a new invoice, a newer update, and the same update again', () => {
    expect(invoiceWrite(null, 100)).toBe('write');
    expect(invoiceWrite({ updatedAt: 99 }, 100)).toBe('write');
    expect(invoiceWrite({ updatedAt: 100 }, 100)).toBe('write');
    expect(invoiceWrite({ updatedAt: undefined }, 100)).toBe('write');
  });

  it('ignores an older update that arrived late', () => {
    expect(invoiceWrite({ updatedAt: 101 }, 100)).toBe('stale');
  });
});

describe('storedId', () => {
  it('keys a document by business and platform ID, so two businesses’ same IDs don’t collide', () => {
    expect(storedId('biz', 'inv_1024')).toBe('biz:inv_1024');
    expect(storedId('other', 'inv_1024')).not.toBe(storedId('biz', 'inv_1024'));
    // Neither part can hold the separator, so no two pairs give the same ID.
    expect(storedId('a_', '_b')).not.toBe(storedId('a', '__b'));
  });

  it('refuses an ID with the separator or any character outside the set', () => {
    expect(() => storedId('a:b', 'c')).toThrow();
    expect(() => storedId('a', 'b:c')).toThrow();
    expect(() => storedId('a', 'b/c')).toThrow();
    expect(() => storedId('', 'c')).toThrow();
  });
});

describe('authenticateWebhook', () => {
  const body = Buffer.from(JSON.stringify({ type: 'payment.recorded', payment }));
  const check = (overrides: { secret?: unknown; businesses?: unknown; signature?: unknown } = {}) => {
    const reads: string[] = [];
    const result = authenticateWebhook({
      businessId: 'biz',
      timestamp: ts,
      rawBody: body,
      signature: 'signature' in overrides ? overrides.signature : signatureFor(secret, ts, body),
      readSecret: async () => {
        reads.push('secret');
        return 'secret' in overrides ? overrides.secret : secret;
      },
      readBusinesses: async () => {
        reads.push('profile');
        return 'businesses' in overrides ? overrides.businesses : [{ id: 'other' }, { id: 'biz' }];
      },
    });
    return { result, reads };
  };

  it('takes a request signed with the business’s secret, for a business still in the profile', async () => {
    const { result, reads } = check();
    await expect(result).resolves.toEqual({ ok: true });
    expect(reads).toEqual(['secret', 'profile']);
  });

  it('reads only the secret for a request that isn’t signed with it, so an unsigned one costs one read', async () => {
    for (const signature of [undefined, 'sha256=' + '0'.repeat(64), signatureFor('b'.repeat(64), ts, body)]) {
      const { result, reads } = check({ signature });
      await expect(result).resolves.toEqual({ ok: false, reason: 'signature' });
      expect(reads).toEqual(['secret']);
    }
  });

  it('refuses a business with no secret, reading nothing more', async () => {
    for (const stored of [undefined, '', 5]) {
      const { result, reads } = check({ secret: stored });
      await expect(result).resolves.toEqual({ ok: false, reason: 'no secret' });
      expect(reads).toEqual(['secret']);
    }
  });

  it('refuses a business deleted in the app, even with its secret left behind', async () => {
    for (const businesses of [undefined, [], [{ id: 'other' }], 'biz']) {
      await expect(check({ businesses }).result).resolves.toEqual({ ok: false, reason: 'no such business' });
    }
  });

  it('passes a failed read on, for the function to answer 5xx', async () => {
    const failing = authenticateWebhook({
      businessId: 'biz',
      timestamp: ts,
      rawBody: body,
      signature: signatureFor(secret, ts, body),
      readSecret: async () => secret,
      readBusinesses: () => Promise.reject(new Error('unavailable')),
    });
    await expect(failing).rejects.toThrow('unavailable');
  });
});
