import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Frames = typeof import('./frames');

/** An engine with numbered requests a test runs or drops by hand. */
function engine() {
  let next = 0;
  const pending = new Map<number, () => void>();
  const doc = {};
  const win = { document: doc };
  return {
    doc,
    win,
    pending,
    request(this: unknown, callback: () => void): number {
      next += 1;
      pending.set(next, callback);
      return next;
    },
    cancel(handle: unknown): void {
      pending.delete(handle as number);
    },
    frame(): void {
      const run = [...pending.values()];
      pending.clear();
      for (const callback of run) callback();
    },
  };
}

let e: ReturnType<typeof engine>;
let frames: Frames;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  e = engine();
  vi.stubGlobal('requestAnimationFrame', e.request);
  vi.stubGlobal('cancelAnimationFrame', e.cancel);
  vi.resetModules();
  // the module pins the clock at load, so the fake one has to be in place by now
  frames = await import('./frames');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('awaitTwoFrames', () => {
  const setup = () => {
    const first = vi.fn();
    const second = vi.fn();
    const wait = frames.awaitTwoFrames(e.win, e.doc, first, second);
    return { first, second, wait };
  };

  it('tells of the first and the second frame, one request at a time', () => {
    const { first, second } = setup();
    expect(e.pending.size).toBe(1);
    e.frame();
    expect([first.mock.calls.length, second.mock.calls.length, e.pending.size]).toEqual([1, 0, 1]);
    e.frame();
    expect([first.mock.calls.length, second.mock.calls.length, e.pending.size]).toEqual([1, 1, 0]);
  });

  it('asks again for a request that has not run for a second, at the same step', () => {
    const { first, second, wait } = setup();
    e.frame();
    e.pending.clear(); // the page cancelled it
    vi.advanceTimersByTime(999);
    wait?.again();
    expect(e.pending.size).toBe(0);
    vi.advanceTimersByTime(1);
    wait?.again();
    expect(e.pending.size).toBe(1);
    e.frame();
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 1]);
  });

  it('keeps one request when the old one is still there', () => {
    const { wait } = setup();
    vi.advanceTimersByTime(5000);
    wait?.again();
    expect([...e.pending.keys()]).toEqual([2]);
  });

  it('asks again when the clock went backwards', () => {
    const { wait } = setup();
    vi.setSystemTime(Date.now() - 60_000);
    e.pending.clear();
    wait?.again();
    expect(e.pending.size).toBe(1);
  });

  it('cancels what is out, and asks no more', () => {
    const { wait, first } = setup();
    wait?.cancel();
    expect(e.pending.size).toBe(0);
    vi.advanceTimersByTime(5000);
    wait?.again();
    e.frame();
    expect(e.pending.size).toBe(0);
    expect(first).not.toHaveBeenCalled();
  });

  it('asks nothing of a window that has moved on to another document', () => {
    const { wait } = setup();
    e.pending.set(1, () => {}); // the number now names a request of the next document
    e.win.document = {};
    wait?.cancel();
    expect(e.pending.size).toBe(1);
  });

  it('does not ask again in a later document', () => {
    const { wait } = setup();
    e.pending.clear();
    e.win.document = {};
    vi.advanceTimersByTime(5000);
    wait?.again();
    expect(e.pending.size).toBe(0);
  });

  it('ignores a request that runs after it was asked again', () => {
    const { first, second } = setup();
    const stale = [...e.pending.values()][0] as () => void;
    e.frame();
    stale(); // the first step again, after the second was asked for
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 0]);
  });

  it('cancels nothing where asking again failed', () => {
    const { wait } = setup();
    const cancel = vi.spyOn(e.pending, 'delete');
    e.win.document = {};
    vi.advanceTimersByTime(1000);
    wait?.again(); // another document: nothing is asked
    e.win.document = e.doc;
    cancel.mockClear();
    wait?.cancel();
    expect(cancel).not.toHaveBeenCalled();
  });

  it('answers undefined where no frame can be asked for', () => {
    const broken = {
      get document(): unknown {
        throw new Error('gone');
      },
    };
    expect(frames.awaitTwoFrames(broken, e.doc, vi.fn(), vi.fn())).toBeUndefined();
  });

  it('answers undefined where the engine has none', async () => {
    vi.stubGlobal('requestAnimationFrame', undefined);
    vi.resetModules();
    const without = await import('./frames');
    expect(without.awaitTwoFrames(e.win, e.doc, vi.fn(), vi.fn())).toBeUndefined();
  });
});
