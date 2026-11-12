import { createSheetHistory, SHEET_KEY, type HistoryWindow } from '../sheet-history';

/**
 * A browser's history, enough for the sheets: entries with state, back() that pops asynchronously (as browsers
 * do) and dispatches popstate to capture listeners first, then the rest (the router's).
 */
function fakeWindow() {
  const entries: unknown[] = [{ id: 'router-1' }];
  let index = 0;
  const capture: ((e: { stopImmediatePropagation(): void }) => void)[] = [];
  const routerPops: unknown[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const queued: (() => void)[] = [];

  const dispatch = () => {
    let stopped = false;
    const e = { stopImmediatePropagation: () => (stopped = true) };
    for (const l of capture) {
      l(e);
      if (stopped) return;
    }
    routerPops.push(entries[index]);
  };

  const win: HistoryWindow = {
    history: {
      get state() {
        return entries[index];
      },
      pushState(state) {
        entries.splice(index + 1);
        entries.push(state);
        index++;
      },
      back() {
        queued.push(() => {
          if (index === 0) return;
          index--;
          dispatch();
        });
      },
    },
    addEventListener(_type, listener, useCapture) {
      expect(useCapture).toBe(true);
      capture.push(listener);
    },
    setTimeout(fn, ms) {
      timers.push({ fn, ms });
      return timers.length;
    },
  };

  return {
    win,
    entries,
    get index() {
      return index;
    },
    routerPops,
    /** The user presses Back. */
    pressBack() {
      index--;
      dispatch();
    },
    /** The user picks an entry `n` back from Back's long-press list. */
    goBack(n: number) {
      index -= n;
      dispatch();
    },
    /** Let the queued history.back() calls land. */
    settle() {
      while (queued.length) queued.shift()!();
    },
    /** Run the timeouts due within `ms`. */
    runTimers(ms: number) {
      for (const t of timers.filter((t) => t.ms <= ms)) {
        timers.splice(timers.indexOf(t), 1);
        t.fn();
      }
    },
  };
}

describe('sheet history', () => {
  it('pushes an entry for an open sheet, keeping the router’s id', () => {
    const w = fakeWindow();
    const h = createSheetHistory(w.win);
    const key = h.open(() => {});
    expect(w.index).toBe(1);
    expect(w.entries[1]).toEqual({ id: 'router-1', [SHEET_KEY]: key });
  });

  it('asks the top sheet to close on Back, without the router seeing it', () => {
    const w = fakeWindow();
    const h = createSheetHistory(w.win);
    const onBack = jest.fn();
    const key = h.open(onBack);
    w.pressBack();
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(w.routerPops).toEqual([]);
    // Its entry is back, for a sheet that asks first ("Discard changes?") and stays open.
    expect(w.index).toBe(1);
    expect((w.win.history.state as Record<string, unknown>)[SHEET_KEY]).toBe(key);
  });

  it('takes the entry off when the sheet closes, and the next Back reaches the router', () => {
    const w = fakeWindow();
    const h = createSheetHistory(w.win);
    const key = h.open(() => {});
    h.release(key);
    w.settle();
    expect(w.index).toBe(0);
    expect(w.routerPops).toEqual([]);
    expect(w.win.history.state).toEqual({ id: 'router-1' });
  });

  it('closes a sheet on Back once, when it closes as asked', () => {
    const w = fakeWindow();
    const h = createSheetHistory(w.win);
    let key = 0;
    const onBack = jest.fn(() => h.release(key));
    key = h.open(onBack);
    w.pressBack();
    w.settle();
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(w.index).toBe(0);
    expect(w.routerPops).toEqual([]);
  });

  it('lets Back past the sheet’s page reach the router, and closes the sheets without history.back()', () => {
    const w = fakeWindow();
    // The router went from one page to another, and two sheets opened on the second.
    w.win.history.pushState({ id: 'router-2' }, '');
    const h = createSheetHistory(w.win);
    const lower = jest.fn();
    const upper = jest.fn();
    const lowerKey = h.open(lower);
    const upperKey = h.open(upper);
    // Back's long-press list, three entries back: the first page.
    w.goBack(3);
    expect(w.routerPops).toEqual([{ id: 'router-1' }]);
    expect(w.index).toBe(0);
    expect(upper).toHaveBeenCalledTimes(1);
    expect(lower).toHaveBeenCalledTimes(1);
    // The sheets close as asked, and take nothing more off.
    h.release(upperKey);
    h.release(lowerKey);
    w.settle();
    expect(w.index).toBe(0);
    expect(w.entries).toHaveLength(4);
  });

  it('still treats Back to the sheet’s own page, past a lower sheet’s entry, as closing the top sheet', () => {
    const w = fakeWindow();
    const h = createSheetHistory(w.win);
    h.open(() => {});
    const upper = jest.fn();
    const key = h.open(upper);
    w.goBack(2);
    expect(upper).toHaveBeenCalledTimes(1);
    expect(w.routerPops).toEqual([]);
    expect((w.win.history.state as Record<string, unknown>)[SHEET_KEY]).toBe(key);
  });

  it('closes only the top one of two sheets', () => {
    const w = fakeWindow();
    const h = createSheetHistory(w.win);
    const lower = jest.fn();
    const upper = jest.fn();
    h.open(lower);
    h.open(upper);
    w.pressBack();
    expect(upper).toHaveBeenCalledTimes(1);
    expect(lower).not.toHaveBeenCalled();
  });

  it('leaves an entry that isn’t the current one', () => {
    const w = fakeWindow();
    const h = createSheetHistory(w.win);
    const lower = h.open(() => {});
    h.open(() => {});
    h.release(lower);
    w.settle();
    expect(w.index).toBe(2);
  });

  it('runs what waits for the close after the sheet’s entry is off', () => {
    const w = fakeWindow();
    const h = createSheetHistory(w.win);
    const key = h.open(() => {});
    const navigate = jest.fn();
    h.afterClose(navigate);
    h.release(key);
    w.runTimers(0);
    expect(navigate).not.toHaveBeenCalled();
    w.settle();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(w.index).toBe(0);
  });

  it('runs it at once when no sheet is closing', () => {
    const w = fakeWindow();
    const h = createSheetHistory(w.win);
    const navigate = jest.fn();
    h.afterClose(navigate);
    w.runTimers(0);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('gives up waiting when the popstate never comes', () => {
    const w = fakeWindow();
    const h = createSheetHistory(w.win);
    const key = h.open(() => {});
    const navigate = jest.fn();
    h.afterClose(navigate);
    h.release(key);
    // The browser dropped the back().
    w.runTimers(0);
    expect(navigate).not.toHaveBeenCalled();
    w.runTimers(1000);
    expect(navigate).toHaveBeenCalledTimes(1);
  });
});
