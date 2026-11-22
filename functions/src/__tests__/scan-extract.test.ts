import { fromTurned, readingOf, readingOfBatchResult, scanRequest } from '../scan/extract';
import { costMicros } from '../scan/pricing';
import { SCAN_SCHEMA } from '../scan/schema';

/** Canned responses: no test calls the API. */
const usage = { input_tokens: 2400, output_tokens: 600 };
const answer = {
  date: '2026-03-14',
  vendorName: 'Northway Fuels',
  vendorAddress: null,
  description: 'Regular gas 41.2 L',
  subtotalCents: 6000,
  taxCents: 780,
  otherTaxCents: null,
  tipCents: null,
  totalCents: 6780,
  gstNumber: null,
  recipientName: null,
  paymentMethod: 'debit',
  cardType: 'Interac',
  cardLast4: null,
  currency: 'CAD',
  confidence: 'high',
  confidenceNote: null,
};
const message = (text: string, stop_reason = 'end_turn') => ({ model: 'claude-haiku-5-5', stop_reason: stop_reason as 'end_turn', usage, content: [{ type: 'text', text }] });

describe('readingOf', () => {
  it('reads the JSON answer and prices the call', () => {
    const reading = readingOf(message(JSON.stringify(answer)), false);
    expect(reading.ok && reading.extraction.totalCents).toBe(6780);
    expect(reading.call).toMatchObject({ model: 'claude-haiku-5-5', batch: false, inputTokens: 2400, outputTokens: 600, costMicros: 540 });
  });

  it('skips thinking blocks before the answer', () => {
    const reading = readingOf({ ...message(JSON.stringify(answer)), content: [{ type: 'thinking' }, { type: 'text', text: JSON.stringify(answer) }] }, false);
    expect(reading.ok).toBe(true);
  });

  it('fails a refusal, a cut-off answer and broken JSON, keeping what they cost', () => {
    const refused = readingOf(message('', 'refusal'), false);
    expect(refused).toMatchObject({ ok: false, retryable: false });
    expect(refused.call?.costMicros).toBe(540);
    expect(readingOf(message('{"date":', 'max_tokens'), false)).toMatchObject({ ok: false, retryable: true });
    expect(readingOf(message('not json'), false)).toMatchObject({ ok: false, retryable: true });
    expect(readingOf(message('{"vendorName":"x"}'), false)).toMatchObject({ ok: false });
  });

  it('makes the rotation the stored file’s when the photo was sent turned', () => {
    const reading = readingOf(message(JSON.stringify({ ...answer, rotation: 90 })), false);
    const turned = fromTurned(reading, 270);
    expect(turned.ok && turned.extraction.rotation).toBe(0);
    expect(fromTurned(readingOf(message(JSON.stringify({ ...answer, rotation: 0 })), false), 90)).toMatchObject({ extraction: { rotation: 90 } });
  });

  it('prices a batch result at half', () => {
    const reading = readingOfBatchResult({ type: 'succeeded', message: message(JSON.stringify(answer)) } as never);
    expect(reading.call).toMatchObject({ batch: true, costMicros: 270 });
  });

  it('tells a bad request from a passing failure in a batch', () => {
    expect(readingOfBatchResult({ type: 'errored', error: { type: 'error', error: { type: 'invalid_request_error', message: '' } } } as never)).toMatchObject({ ok: false, retryable: false });
    expect(readingOfBatchResult({ type: 'errored', error: { type: 'error', error: { type: 'api_error', message: '' } } } as never)).toMatchObject({ ok: false, retryable: true });
    expect(readingOfBatchResult({ type: 'expired' } as never)).toMatchObject({ ok: false, retryable: true });
  });
});

describe('costMicros', () => {
  it('uses each model’s prices', () => {
    // Sonnet 5.5: $2 / $10 per million tokens.
    expect(costMicros('claude-sonnet-5-5', usage, false)).toBe(2400 * 2 + 600 * 10);
    expect(costMicros('claude-haiku-5-5', usage, true)).toBe(270);
  });

  it('counts an unknown model at Sonnet’s prices, never as free', () => {
    expect(costMicros('claude-future-9', usage, false)).toBe(costMicros('claude-sonnet-5-5', usage, false));
  });
});

describe('SCAN_SCHEMA', () => {
  // Structured outputs refuse (400, "Schema is too complex") a schema with more than 16 union-typed fields (a nullable
  // is one) or 24 optional ones: every read failed at once when it had 21.
  const props = Object.values(SCAN_SCHEMA.properties) as Record<string, unknown>[];
  it('stays inside the structured-output limits', () => {
    expect(props.filter((p) => 'anyOf' in p || Array.isArray(p.type)).length).toBeLessThanOrEqual(16);
    expect(Object.keys(SCAN_SCHEMA.properties).filter((k) => !SCAN_SCHEMA.required.includes(k)).length).toBeLessThanOrEqual(24);
  });

  it('reads an empty string as nothing printed', () => {
    const reading = readingOf(message(JSON.stringify({ ...answer, cardType: '', currency: '', handwriting: '', confidenceNote: '' })), false);
    expect(reading.ok && reading.extraction).toMatchObject({ cardType: null, currency: 'CAD', handwriting: null, confidenceNote: null });
  });
});

describe('scanRequest', () => {
  it('sends an image with the prompt, asking for the schema', () => {
    const part = { mediaType: 'image/jpeg' as const, data: Buffer.from('abc'), width: 1, height: 1 };
    const params = scanRequest('claude-haiku-5-5', { kind: 'image', parts: [part], width: 1, height: 1 });
    expect(params.output_config?.format?.type).toBe('json_schema');
    const content = params.messages[0].content as { type: string }[];
    expect(content.map((b) => b.type)).toEqual(['image', 'text']);
  });

  it('sends a long strip’s parts together, saying they’re one receipt', () => {
    const part = { mediaType: 'image/jpeg' as const, data: Buffer.from('abc'), width: 1, height: 1 };
    const params = scanRequest('claude-haiku-5-5', { kind: 'image', parts: [part, part, part], width: 1, height: 3 });
    const content = params.messages[0].content as { type: string; text?: string }[];
    expect(content.map((b) => b.type)).toEqual(['image', 'image', 'image', 'text', 'text']);
    expect(content[3].text).toContain('3 images are overlapping parts of one photo');
  });

  it('sends a PDF as a document', () => {
    const params = scanRequest('claude-haiku-5-5', { kind: 'pdf', data: Buffer.from('abc'), pages: 1 });
    expect((params.messages[0].content as { type: string }[])[0].type).toBe('document');
  });
});
