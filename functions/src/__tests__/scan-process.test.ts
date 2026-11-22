import { claimable } from '../scan/process';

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
