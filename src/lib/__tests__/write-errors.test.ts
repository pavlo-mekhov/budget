import { rejectedWriteMessage } from '../write-errors';

describe('rejectedWriteMessage', () => {
  it('says what was rejected and that it was undone', () => {
    expect(rejectedWriteMessage({ code: 'permission-denied', message: 'Missing or insufficient permissions.' }, 'save your settings')).toBe(
      'Couldn’t save your settings: the server refused it. The change was undone.'
    );
    expect(rejectedWriteMessage({ code: 'invalid-argument' }, 'save the rule')).toBe('Couldn’t save the rule: the server didn’t accept it. The change was undone.');
    expect(rejectedWriteMessage({ code: 'not-found' }, 'save the transaction')).toContain('no longer there');
    expect(rejectedWriteMessage({ code: 'failed-precondition' }, 'save the account')).toContain('(failed-precondition)');
  });

  it('is null for what Firestore retries by itself, a write called off, and anything that isn’t a Firestore error', () => {
    for (const code of ['unavailable', 'deadline-exceeded', 'resource-exhausted', 'unauthenticated', 'cancelled', 'aborted', 'unknown', 'internal']) {
      expect(rejectedWriteMessage({ code }, 'save your settings')).toBeNull();
    }
    expect(rejectedWriteMessage(new Error('boom'), 'save your settings')).toBeNull();
    expect(rejectedWriteMessage(null, 'save your settings')).toBeNull();
    expect(rejectedWriteMessage({ code: 'toString' }, 'save your settings')).toBeNull();
  });
});
