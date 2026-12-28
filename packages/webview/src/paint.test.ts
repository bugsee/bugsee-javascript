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

  describe('in a document that never finishes loading', () => {
    /** A window whose animation frames the test runs, one rendering step at a time. */
    const framed = async (
      readyState = 'interactive',
      body: unknown = { firstChild: null },
      more: object = {},
    ) => {
      const queue = new Map<number, { win: unknown; callback: () => void }>();
      let next = 0;
      vi.stubGlobal('requestAnimationFrame', function (this: unknown, callback: () => void) {
        next += 1;
        queue.set(next, { win: this, callback });
        return next;
      });
      vi.stubGlobal('cancelAnimationFrame', function (this: unknown, handle: number) {
        queue.delete(handle);
      });
      const awaitPaint = await load();
      const doc = { readyState, body, ...more };
      const f = { win: { performance: new FakePerformance(), document: doc as object }, doc };
      const done = vi.fn();
      const wait = awaitPaint(f.win, f.doc, done);
      const render = () => {
        for (const [handle, { win, callback }] of [...queue]) {
          expect(win).toBe(f.win); // the frame's own rendering, not this one's
          queue.delete(handle);
          callback();
        }
      };
      return { ...f, queue, done, wait, render };
    };

    // WKWebView makes no paint entry for many a page that paints: the frames say it (the old picture was last seen 110 ms after a navigation)
    it('takes a loaded document for painted 200 ms after its two animation frames', async () => {
      const f = await framed('complete');
      f.render();
      f.render();
      await vi.advanceTimersByTimeAsync(200);
      expect(f.done).not.toHaveBeenCalled();
      expect(f.wait?.pending()).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(f.done).toHaveBeenCalledTimes(1);
    });

    it('counts the 200 ms from `load` where the frames ran before it', async () => {
      const f = await framed();
      f.render();
      f.render();
      await vi.advanceTimersByTimeAsync(1000);
      f.doc.readyState = 'complete';
      await vi.advanceTimersByTimeAsync(200);
      expect(f.done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(f.done).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['no frame ran', 0],
      ['one ran', 1],
    ])('gives a loaded document 500 ms where %s', async (_, rendered) => {
      const f = await framed('complete');
      for (let i = 0; i < rendered; i += 1) f.render();
      await vi.advanceTimersByTimeAsync(500);
      expect(f.done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(f.done).toHaveBeenCalledTimes(1);
    });

    it('asks in a loaded document that had no body at the start and was not heard being parsed', async () => {
      const f = await framed('complete', null);
      Object.assign(f.doc, { body: {} });
      await vi.advanceTimersByTimeAsync(100);
      expect(f.queue.size).toBe(1);
    });

    it('asks as soon as the document is parsed, without waiting for a look at it', async () => {
      const heard: Array<[string, () => void]> = [];
      const f = await framed('loading', null, {
        addEventListener: (type: string, listener: () => void) => heard.push([type, listener]),
      });
      expect(f.queue.size).toBe(0);
      Object.assign(f.doc, { readyState: 'interactive', body: {} });
      for (const [type, listener] of heard) if (type === 'DOMContentLoaded') listener();
      expect(f.queue.size).toBe(1);
    });

    it('takes it for painted 2 s after two animation frames', async () => {
      const f = await framed();
      await vi.advanceTimersByTimeAsync(100);
      f.render();
      f.render();
      await vi.advanceTimersByTimeAsync(2000);
      expect(f.done).not.toHaveBeenCalled();
      expect(f.wait?.pending()).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(f.done).toHaveBeenCalledTimes(1);
      expect(f.wait?.pending()).toBe(false);
    });

    it('waits for good where one frame ran, or none', async () => {
      const f = await framed();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.done).not.toHaveBeenCalled();
      expect(f.queue.size).toBe(1); // asked once, however long it takes
      f.render();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.done).not.toHaveBeenCalled();
    });

    it.each([
      ['has no body', 'interactive', null],
      ['is still parsing and shows nothing', 'loading', { firstChild: null }],
    ])('asks for no frame while the document %s', async (_, state, body) => {
      const f = await framed(state, body);
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.queue.size).toBe(0);
    });

    it('asks once a streaming document has its first content', async () => {
      const body: { firstChild: unknown } = { firstChild: null };
      const f = await framed('loading', body);
      await vi.advanceTimersByTimeAsync(500);
      body.firstChild = {};
      await vi.advanceTimersByTimeAsync(100);
      expect(f.queue.size).toBe(1);
    });

    it.each([
      ['stop()', (f: Awaited<ReturnType<typeof framed>>) => f.wait?.stop()],
      [
        'a paint entry',
        (f: Awaited<ReturnType<typeof framed>>) => {
          f.win.performance.painted.push('first-paint');
        },
      ],
    ])('leaves no frame asked for after %s', async (_, end) => {
      const f = await framed();
      await vi.advanceTimersByTimeAsync(100);
      f.render(); // the second one is pending
      end(f);
      await vi.advanceTimersByTimeAsync(100);
      expect(f.queue.size).toBe(0);
    });

    it('leaves no frame asked for once a look at it finds the paint', async () => {
      const f = await framed();
      await vi.advanceTimersByTimeAsync(100);
      f.win.performance.painted.push('first-paint');
      expect(f.wait?.pending()).toBe(false);
      expect(f.queue.size).toBe(0);
    });

    // A window outlives its documents, and each numbers its own frame requests: the next one's may carry the same number.
    it.each([
      ['has another document now', () => ({})],
      [
        'refuses to say which it has',
        (): object => {
          throw new Error('cross-origin');
        },
      ],
    ])('neither asks for a frame nor cancels one where the window %s', async (_, other) => {
      const f = await framed();
      await vi.advanceTimersByTimeAsync(100);
      expect(f.queue.size).toBe(1);
      Object.defineProperty(f.win, 'document', { get: other });
      f.render(); // the old document's first frame: no second one is asked for in the new document
      expect(f.queue.size).toBe(0);
      f.queue.set(1, { win: f.win, callback: () => {} }); // the new document's own request
      f.wait?.stop();
      expect(f.queue.size).toBe(1);
    });

    it('cancels nothing of the next document when it is left with a frame asked for', async () => {
      const f = await framed();
      await vi.advanceTimersByTimeAsync(100);
      Object.defineProperty(f.win, 'document', { value: {} });
      f.wait?.stop();
      expect(f.queue.size).toBe(1);
    });

    it('asks the engine, not a method the page put on the window', async () => {
      const f = await framed();
      (f.win as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = () => {
        throw new Error('page');
      };
      await vi.advanceTimersByTimeAsync(100);
      expect(f.queue.size).toBe(1);
    });

    it.each([
      ['the first', 1],
      ['the second', 2],
    ])('waits on where %s frame cannot be asked for', async (_, failing) => {
      let calls = 0;
      vi.stubGlobal('requestAnimationFrame', (callback: () => void) => {
        calls += 1;
        if (calls === failing) throw new Error('no frames');
        callback();
        return calls;
      });
      const awaitPaint = await load();
      const done = vi.fn();
      const doc = { readyState: 'interactive', body: {} };
      const win = { ...frame().win, document: doc };
      const wait = awaitPaint(win, doc, done);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(done).not.toHaveBeenCalled();
      expect(wait?.pending()).toBe(true);
    });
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
