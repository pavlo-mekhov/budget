/**
 * Browser Back closes the open sheet instead of leaving the page (web). Each open sheet pushes a history
 * entry for the same URL; Back pops it, and the sheet is asked to close. A sheet closed any other way (its
 * buttons, a save) takes its entry back off with history.back(), so Back afterwards goes where it would have.
 *
 * Expo Router keeps its own history and listens for popstate too. Ours listens in the capture phase, which runs
 * first, and stops a popstate that only moved between a sheet's entries from reaching the router, which would
 * otherwise reset its navigation state. The entries keep the router's `id`, so if one is ever left behind the
 * router still knows which of its pages it is.
 */

/** The parts of `window` this needs, so the tests can pass a fake. */
export interface HistoryWindow {
  history: { state: unknown; pushState(state: unknown, title: string): void; back(): void };
  addEventListener(type: 'popstate', listener: (e: { stopImmediatePropagation(): void }) => void, capture: boolean): void;
  setTimeout(fn: () => void, ms: number): unknown;
}

/** The key of our entries in history.state. */
export const SHEET_KEY = 'budgetSheet';

/** How long to wait for the popstate of our own history.back() before giving up on it. */
const POP_TIMEOUT_MS = 400;

interface Entry {
  key: number;
  /** The router's `id` of the page the sheet opened on: a popstate to another id is a different page. */
  page: unknown;
  onBack: () => void;
}

export interface SheetHistory {
  /** A sheet opened: push its entry. `onBack` is called when Back is pressed while it's the top sheet. */
  open(onBack: () => void): number;
  /** The sheet closed (or unmounted): take its entry off if it's still the current one. */
  release(key: number): void;
  /**
   * Run `fn` once the sheets closing now have taken their entries off. A navigation started from inside a
   * sheet goes through this: pushing the new page before our history.back() lands would send Back to the
   * wrong place.
   */
  afterClose(fn: () => void): void;
}

export function createSheetHistory(win: HistoryWindow): SheetHistory {
  const stack: Entry[] = [];
  let nextKey = 1;
  /** history.back() calls of ours whose popstate hasn't come yet. */
  let ownPops = 0;
  /** Every popstate seen, so a timeout can tell whether its pop came. */
  let pops = 0;
  let waiting: (() => void)[] = [];
  let listening = false;

  const stateOf = () => (win.history.state && typeof win.history.state === 'object' ? (win.history.state as Record<string, unknown>) : {});
  const push = (key: number) => {
    // Keep the router's own fields (its `id`), adding ours.
    const { [SHEET_KEY]: _ours, ...rest } = stateOf();
    win.history.pushState({ ...rest, [SHEET_KEY]: key }, '');
  };

  function flush() {
    const run = waiting;
    waiting = [];
    for (const fn of run) fn();
  }

  function onPopState(e: { stopImmediatePropagation(): void }) {
    pops++;
    if (ownPops > 0) {
      // The pop of a sheet that closed: nothing for the router to do.
      ownPops--;
      e.stopImmediatePropagation();
      if (ownPops === 0) flush();
      return;
    }
    const top = stack[stack.length - 1];
    const state = stateOf();
    if (!top || state[SHEET_KEY] === top.key) return;
    if (state.id !== top.page) {
      // Back went past the sheet's page to another (a long-press on Back picks any entry). That's the router's to
      // show, so the event goes on to it, and nothing is pushed: our entry would take that page's URL and id. The
      // sheets come off the stack, so closing them doesn't call history.back(), and each is asked to close.
      for (const s of stack.splice(0).reverse()) s.onBack();
      return;
    }
    // Back left the top sheet's entry. Put it back at once and ask the sheet to close: one that closes takes it
    // off again as any closing sheet does, and one that asks first ("Discard changes?") still has it for the
    // next Back.
    e.stopImmediatePropagation();
    push(top.key);
    top.onBack();
  }

  return {
    open(onBack) {
      if (!listening) {
        win.addEventListener('popstate', onPopState, true);
        listening = true;
      }
      const key = nextKey++;
      stack.push({ key, page: stateOf().id, onBack });
      push(key);
      return key;
    },
    release(key) {
      const i = stack.findIndex((s) => s.key === key);
      if (i < 0) return;
      stack.splice(i, 1);
      // Only the current entry can be taken off. One left lower down (a sheet under another, closed first) stays:
      // Back reaches it as the same page, and the router takes it as that.
      if (stateOf()[SHEET_KEY] !== key) return;
      ownPops++;
      const seen = pops;
      win.history.back();
      // In case the popstate never comes (a browser can drop a back() during another navigation).
      win.setTimeout(() => {
        if (pops === seen && ownPops > 0) {
          ownPops = 0;
          flush();
        }
      }, POP_TIMEOUT_MS);
    },
    afterClose(fn) {
      waiting.push(fn);
      // A sheet closing in this event releases its entry when React commits, which is before a timeout runs.
      win.setTimeout(() => {
        if (ownPops === 0) flush();
      }, 0);
    },
  };
}
