import { PDFDocument } from 'pdf-lib';

import { checked, claimable, submitBatch } from '../scan/process';
import type { Extraction } from '../scan/schema';
import { needsEscalation } from '../scan/validate';

describe('claimable', () => {
  const now = 100 * 60 * 60 * 1000;
  const ago = (minutes: number) => now - minutes * 60 * 1000;

  test('a scan being read is left alone until the read was cut off', () => {
    expect(claimable({ status: 'reading', claimedAt: ago(5) }, now)).toBe(false);
    expect(claimable({ status: 'reading', claimedAt: ago(11) }, now)).toBe(true);
  });

  test('a scan in a batch waits for it, as long as a batch can take', () => {
    expect(claimable({ status: 'queued', batchId: 'msgbatch_1', claimedAt: ago(11) }, now)).toBe(false);
    expect(claimable({ status: 'queued', batchId: 'msgbatch_1', claimedAt: ago(26 * 60) }, now)).toBe(true);
  });

  test('a scan queued with no batch is a send in progress, and free again once that was cut off', () => {
    expect(claimable({ status: 'queued', batchId: null, claimedAt: ago(5) }, now)).toBe(false);
    expect(claimable({ status: 'queued', batchId: null, claimedAt: ago(11) }, now)).toBe(true);
    expect(claimable({ status: 'queued', claimedAt: ago(11) }, now)).toBe(true);
  });

  test('anything read, failed or just uploaded can be read', () => {
    for (const status of ['uploaded', 'read', 'failed'] as const) expect(claimable({ status }, now)).toBe(true);
  });
});

/** Just enough of Firestore for submitBatch: documents by path, writes that fail on a missing document. */
function fakeDb(docs: Map<string, Record<string, unknown>>) {
  const missing = (path: string) => Object.assign(new Error(`5 NOT_FOUND: No document to update: ${path}`), { code: 5 });
  const snap = (path: string) => {
    const data = docs.get(path);
    return { exists: !!data, id: path.split('/').pop(), ref: ref(path), get: (k: string) => data?.[k], data: () => data };
  };
  const ref = (path: string) => ({
    path,
    id: path.split('/').pop(),
    get: async () => snap(path),
    set: async (d: Record<string, unknown>) => void docs.set(path, { ...d }),
    update: async (d: Record<string, unknown>) => {
      if (!docs.has(path)) throw missing(path);
      docs.set(path, { ...docs.get(path), ...d });
    },
  });
  /** Writes all, or none when one fails, as a WriteBatch or a transaction does. */
  const commit = (writes: Array<{ path: string; data: Record<string, unknown>; merge: boolean }>) => {
    const gone = writes.find((w) => w.merge && !docs.has(w.path));
    if (gone) throw missing(gone.path);
    for (const w of writes) docs.set(w.path, w.merge ? { ...docs.get(w.path), ...w.data } : { ...w.data });
  };
  return {
    doc: ref,
    batch: () => {
      const writes: Array<{ path: string; data: Record<string, unknown>; merge: boolean }> = [];
      return {
        set: (r: { path: string }, data: Record<string, unknown>) => void writes.push({ path: r.path, data, merge: false }),
        update: (r: { path: string }, data: Record<string, unknown>) => void writes.push({ path: r.path, data, merge: true }),
        commit: async () => commit(writes),
      };
    },
    runTransaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
      const writes: Array<{ path: string; data: Record<string, unknown>; merge: boolean }> = [];
      const out = await fn({
        get: async (r: { path: string }) => snap(r.path),
        getAll: async (...rs: Array<{ path: string }>) => rs.map((r) => snap(r.path)),
        update: (r: { path: string }, data: Record<string, unknown>) => void writes.push({ path: r.path, data, merge: true }),
      });
      commit(writes);
      return out;
    },
  };
}

describe('submitBatch', () => {
  test('a scan deleted while the batch is being sent loses only itself: the batch and the others are recorded', async () => {
    const onePage = await PDFDocument.create();
    onePage.addPage();
    const pdf = Buffer.from(await onePage.save());
    const ids = ['a', 'b', 'c'].map((c) => c.repeat(64));
    const path = (id: string) => `users/u1/receiptScans/${id}`;
    const docs = new Map<string, Record<string, unknown>>(ids.map((id) => [path(id), { path: path(id), contentType: 'application/pdf', status: 'queued', hint: null, extracted: null, claimedAt: 1 }]));
    const bucket = { file: () => ({ getMetadata: async () => [{ size: pdf.length }], download: async () => [pdf] }) };
    // Deleted (another tab) after it was prepared, before the batch's IDs are saved.
    const create = jest.fn(async () => {
      docs.delete(path(ids[1]));
      return { id: 'msgbatch_1' };
    });
    const client = { messages: { batches: { create } } };

    await expect(submitBatch(fakeDb(docs) as never, bucket as never, client as never, 'u1', ids, 'claude-haiku', 'auto')).resolves.toEqual(['msgbatch_1']);
    expect(create).toHaveBeenCalledTimes(1);
    expect(docs.get('users/u1/scanBatches/msgbatch_1')).toMatchObject({ uid: 'u1', scanIds: ids, done: false });
    // With its file's pages, which its reading is checked with when the batch ends.
    expect(docs.get(path(ids[0]))).toMatchObject({ status: 'queued', batchId: 'msgbatch_1', pages: 1 });
    expect(docs.get(path(ids[2]))).toMatchObject({ status: 'queued', batchId: 'msgbatch_1' });
    expect(docs.has(path(ids[1]))).toBe(false);
  });
});

describe('checked', () => {
  /** Just enough of Firestore for othersLike: a collection's documents, filtered by equal fields (dotted paths). */
  const field = (d: Record<string, unknown>, f: string) => f.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], d);
  function scansDb(docs: Map<string, Record<string, unknown>>) {
    const query = (path: string, filters: Array<[string, unknown]>) => ({
      where: (f: string, _op: string, v: unknown) => query(path, [...filters, [f, v]]),
      limit: () => query(path, filters),
      get: async () => ({
        docs: [...docs]
          .filter(([p, d]) => p.startsWith(`${path}/`) && filters.every(([f, v]) => field(d, f) === v))
          .map(([p, d]) => ({ id: p.split('/').pop(), get: (f: string) => field(d, f) })),
      }),
    });
    return { collection: (path: string) => query(path, []) };
  }

  const receipt: Extraction = {
    kind: 'purchase',
    date: '2026-11-06',
    dateText: '06/11/26',
    otherDates: null,
    dateOrder: 'unclear',
    vendorName: 'Lakeshore Building Supply #12',
    vendorAddress: null,
    description: null,
    subtotalCents: 4000,
    taxCents: 520,
    otherTaxCents: null,
    tipCents: null,
    totalCents: 4520,
    gstNumber: '123456782 RT0001',
    recipientName: null,
    documentNumber: null,
    transactionId: null,
    originalReference: null,
    originalDate: null,
    paymentMethod: 'card',
    cardType: 'Visa',
    cardLast4: '4242',
    currency: 'CAD',
    rotation: 0,
    handwriting: null,
    confidence: 'high',
    confidenceNote: null,
    documentType: 'receipt',
    page: 0,
    pageCount: 0,
    photoProblem: 'none',
  };

  test('finds a second photo of a receipt by the date as settled, the one the first is stored with', async () => {
    const first = 'a'.repeat(64);
    // Filed under November: "06/11/26" settled as 6 November, and stored so.
    const docs = new Map([[`users/u1/receiptScans/${first}`, { status: 'read', extracted: receipt }]]);
    const scan = { hint: { year: 2026, month: 11, categoryId: null }, createdAt: Date.UTC(2026, 10, 21) };
    const call = { model: 'claude-haiku-5-5', batch: false, inputTokens: 1, outputTokens: 1, costMicros: 1, at: 0 };
    // The second photo read the other way round, as June 11.
    const { reading, flags } = await checked(scansDb(docs) as never, 'u1', 'b'.repeat(64), scan, { ok: true, extraction: { ...receipt, date: '2026-06-11' }, call }, 1);
    expect(reading.ok && reading.extraction.date).toBe('2026-11-06');
    expect(flags).toEqual([expect.objectContaining({ code: 'possible_duplicate', scanId: first })]);
  });

  test('finds a second photo of a receipt by the total as settled, and one stored before totals were', async () => {
    const [first, old] = ['a'.repeat(64), 'c'.repeat(64)];
    // The Home Depot's: $498.92 + $64.86 HST is $563.78, the total's 8 read as a 3 on the second photo.
    const depot = { ...receipt, vendorName: 'The Home Depot', subtotalCents: 49892, taxCents: 6486, totalCents: 56378 };
    const scan = { hint: { year: 2026, month: 11, categoryId: null }, createdAt: Date.UTC(2026, 10, 21) };
    const call = { model: 'claude-haiku-5-5', batch: false, inputTokens: 1, outputTokens: 1, costMicros: 1, at: 0 };
    const misread = { ok: true as const, extraction: { ...depot, totalCents: 56373 }, call };
    const stored = new Map([[`users/u1/receiptScans/${first}`, { status: 'read', extracted: depot }]]);
    const { reading, flags } = await checked(scansDb(stored) as never, 'u1', 'b'.repeat(64), scan, misread, 1);
    expect(reading.ok && reading.extraction.totalCents).toBe(56378);
    expect(flags).toContainEqual(expect.objectContaining({ code: 'possible_duplicate', scanId: first }));
    // Stored as read before the server put totals right: $563.73.
    const before = new Map([[`users/u1/receiptScans/${old}`, { status: 'read', extracted: { ...depot, totalCents: 56373 } }]]);
    expect((await checked(scansDb(before) as never, 'u1', 'b'.repeat(64), scan, misread, 1)).flags).toContainEqual(expect.objectContaining({ code: 'possible_duplicate', scanId: old }));
  });

  test('checks a PDF of several pages as a whole document: a missing total is flagged, and Auto reads it again', async () => {
    const scan = { hint: null, createdAt: Date.UTC(2026, 10, 21) };
    const call = { model: 'claude-haiku-5-5', batch: false, inputTokens: 1, outputTokens: 1, costMicros: 1, at: 0 };
    const firstPage = { ...receipt, documentType: 'invoice' as const, page: 1, pageCount: 3, subtotalCents: null, taxCents: null, totalCents: null };
    const { reading, flags } = await checked(scansDb(new Map()) as never, 'u1', 'b'.repeat(64), scan, { ok: true, extraction: firstPage, call }, 3);
    expect(reading.ok && [reading.extraction.page, reading.extraction.pageCount]).toEqual([0, 0]);
    expect(flags.map((f) => f.code)).toContain('missing_total');
    expect(needsEscalation(flags)).toBe(true);
  });
});
