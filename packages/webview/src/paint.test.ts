import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The platform the module pins at load: an entry list per fake window, and a method that refuses anything else. */
class FakePerformance {
  readonly painted: string[] = [];
  getEntriesByType(type: string): unknown[] {
    return type === 'paint' ? this.painted : [];
  }
}

const load = async () => {
  vi.resetModules();
  vi.stubGlobal('Performance', FakePerformance);
  return (await import('./paint')).awaitPaint;
};
const frame = (readyState = 'loading') => ({
  win: { performance: new FakePerformance() },
  doc: { readyState },
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('awaitPaint (#965)', () => {
  it('has nothing to wait for in a document that painted', async () => {
    const awaitPaint = await load();
    const f = frame();
    f.win.performance.painted.push('first-paint');
    expect(awaitPaint(f.win, f.doc, vi.fn())).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('calls done once, within 100 ms of the paint entry', async () => {
    const awaitPaint = await load();
    const f = frame();
    const done = vi.fn();
    const wait = awaitPaint(f.win, f.doc, done);
    await vi.advanceTimersByTimeAsync(60_000); // no time bound while the document loads
    expect(done).not.toHaveBeenCalled();
    expect(wait?.pending()).toBe(true);
    f.win.performance.painted.push('first-contentful-paint');
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toHaveBeenCalledTimes(1);
    expect(wait?.pending()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives a loaded document with no paint entry 500 ms more', async () => {
    const awaitPaint = await load();
    const f = frame();
    const done = vi.fn();
    const wait = awaitPaint(f.win, f.doc, done);
    await vi.advanceTimersByTimeAsync(1000);
    f.doc.readyState = 'complete';
    await vi.advanceTimersByTimeAsync(500);
    expect(done).not.toHaveBeenCalled();
    expect(wait?.pending()).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toHaveBeenCalledTimes(1);
    expect(wait?.pending()).toBe(false); // for good, though there is still no entry
  });

  it('counts the 500 ms from `complete`, not from a document parsed and still waiting for what blocks its paint', async () => {
    const awaitPaint = await load();
    const f = frame('interactive');
    const done = vi.fn();
    awaitPaint(f.win, f.doc, done);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(done).not.toHaveBeenCalled();
  });

  it('is not pending from the moment of the entry, and calls nothing after that', async () => {
    const awaitPaint = await load();
    const f = frame();
    const done = vi.fn();
    const wait = awaitPaint(f.win, f.doc, done);
    f.win.performance.painted.push('first-paint');
    expect(wait?.pending()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(done).not.toHaveBeenCalled();
  });

  it('stops polling on stop()', async () => {
    const awaitPaint = await load();
    const f = frame('complete');
    const done = vi.fn();
    const wait = awaitPaint(f.win, f.doc, done);
    wait?.stop();
    expect(wait?.pending()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(done).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads past a method the page put on its own performance object', async () => {
    const awaitPaint = await load();
    const f = frame();
    f.win.performance.getEntriesByType = () => ['fake'];
    expect(awaitPaint(f.win, f.doc, vi.fn())?.pending()).toBe(true);
  });

  it('keeps reading the timeline it found where the page replaces `window.performance`', async () => {
    const awaitPaint = await load();
    const f = frame();
    const wait = awaitPaint(f.win, f.doc, vi.fn());
    f.win.performance = {} as FakePerformance;
    expect(wait?.pending()).toBe(true);
  });

  it.each([
    [
      'the window refuses its performance',
      {
        get performance(): never {
          throw new Error('no');
        },
      },
    ],
    ['there is no window', undefined],
    ['the window has no performance', {}],
  ])('waits for nothing where %s', async (_, win) => {
    const awaitPaint = await load();
    expect(awaitPaint(win, { readyState: 'loading' }, vi.fn())).toBeUndefined();
  });

  it('waits for nothing where the platform has no timeline', async () => {
    vi.resetModules();
    vi.stubGlobal('Performance', undefined);
    const { awaitPaint } = await import('./paint');
    expect(awaitPaint(frame().win, {}, vi.fn())).toBeUndefined();
  });

  it('takes a document whose state cannot be read for loaded', async () => {
    const awaitPaint = await load();
    const done = vi.fn();
    const doc = {
      get readyState(): string {
        throw new Error('gone');
      },
    };
    awaitPaint(frame().win, doc, done);
    await vi.advanceTimersByTimeAsync(600);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('waits for nothing where no timer can be set', async () => {
    const awaitPaint = await load();
    vi.stubGlobal('setTimeout', () => {
      throw new Error('no timers');
    });
    const f = frame();
    expect(awaitPaint(f.win, f.doc, vi.fn())).toBeUndefined();
  });

  it('gives up waiting when a later timer is refused', async () => {
    const awaitPaint = await load();
    const f = frame();
    const done = vi.fn();
    awaitPaint(f.win, f.doc, done);
    vi.stubGlobal('setTimeout', () => {
      throw new Error('no timers');
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toHaveBeenCalledTimes(1);
  });
});
