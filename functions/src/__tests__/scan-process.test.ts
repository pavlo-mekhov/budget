import { PDFDocument } from 'pdf-lib';

import { claimable, submitBatch } from '../scan/process';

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
    expect(docs.get(path(ids[0]))).toMatchObject({ status: 'queued', batchId: 'msgbatch_1' });
    expect(docs.get(path(ids[2]))).toMatchObject({ status: 'queued', batchId: 'msgbatch_1' });
    expect(docs.has(path(ids[1]))).toBe(false);
  });
});
