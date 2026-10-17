import { randomId } from '../hash';

describe('randomId', () => {
  it('works without Web Crypto (Hermes on iOS/Android has no globalThis.crypto)', () => {
    jest.replaceProperty(globalThis, 'crypto', undefined as unknown as Crypto);
    try {
      const ids = new Set(Array.from({ length: 100 }, randomId));
      expect(ids.size).toBe(100);
      for (const id of ids) expect(id).toMatch(/^[0-9a-f]{20}$/);
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('uses Web Crypto when it exists', () => {
    expect(randomId()).toMatch(/^[0-9a-f]{20}$/);
  });
});
