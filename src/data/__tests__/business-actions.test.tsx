import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { useMigrationRunning } from '../business-actions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MINUTE = 60 * 1000;

describe('useMigrationRunning', () => {
  let seen: boolean[];
  function Probe({ status }: { status: { state: string; updatedAt: number } | null }) {
    seen.push(useMigrationRunning(status));
    return null;
  }

  beforeEach(() => {
    seen = [];
    jest.useFakeTimers({ now: 1_000_000_000 });
  });
  afterEach(() => jest.useRealTimers());

  it('turns false by itself once a run cut off at "running" goes stale', () => {
    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(<Probe status={{ state: 'running', updatedAt: Date.now() - 2 * MINUTE }} />);
    });
    expect(seen.at(-1)).toBe(true);
    act(() => jest.advanceTimersByTime(8 * MINUTE - 1));
    expect(seen.at(-1)).toBe(true);
    act(() => jest.advanceTimersByTime(1));
    expect(seen.at(-1)).toBe(false);
    act(() => tree.unmount());
  });

  it('is false for a run already stale, finished or never started', () => {
    act(() => {
      create(<Probe status={{ state: 'running', updatedAt: Date.now() - 11 * MINUTE }} />);
      create(<Probe status={{ state: 'failed', updatedAt: Date.now() }} />);
      create(<Probe status={null} />);
    });
    expect(seen).toEqual([false, false, false]);
    expect(jest.getTimerCount()).toBe(0);
  });
});
