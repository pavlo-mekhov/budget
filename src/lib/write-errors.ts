/**
 * What to tell the user when the server turns down a write the screens already show. Firestore applies a
 * write to its cache at once and rolls it back if the server rejects it, so without a word the change just
 * reverts: a value typed in Settings goes back to the old one.
 *
 * Only a rejection counts: the codes Firestore gives up on (isPermanentWriteError in its SDK). A write
 * waiting offline isn't one (its promise doesn't settle until the server answers), and neither are the
 * codes Firestore retries on by itself (unavailable, deadline-exceeded, resource-exhausted,
 * unauthenticated) or a write called off when the user signs out (cancelled).
 */
const REASONS = new Map<string, string>([
  // The security rules: firestore.rules refuses a value it doesn't allow this way too.
  ['permission-denied', 'the server refused it'],
  ['invalid-argument', 'the server didn’t accept it'],
  ['not-found', 'it’s no longer there, maybe deleted on another device'],
  ['already-exists', 'it’s there already'],
  ['failed-precondition', 'the server refused it (failed-precondition)'],
  ['out-of-range', 'the server refused it (out-of-range)'],
  ['unimplemented', 'the server refused it (unimplemented)'],
  ['data-loss', 'the server refused it (data-loss)'],
]);

/**
 * The message for a background write's error, or null when it isn't a server rejection (see above): then
 * it's only logged. `action` is what was being done: "save your settings".
 */
export function rejectedWriteMessage(error: unknown, action: string): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  const reason = typeof code === 'string' ? REASONS.get(code) : undefined;
  return reason ? `Couldn’t ${action}: ${reason}. The change was undone.` : null;
}
