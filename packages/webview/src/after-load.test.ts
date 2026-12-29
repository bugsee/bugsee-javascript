import { describe, expect, it } from 'vitest';
import { createAfterLoadScheduler } from './after-load';

type Listener = () => void;

function fake(readyState = 'loading', idle = true) {
  const listeners: Listener[] = [];
  const timers: Array<{ cb: () => void; ms: number; cleared: boolean }> = [];
  const idles: Array<{ cb: () => void; cancelled: boolean }> = [];
  const document = { readyState, visibilityState: 'visible' };
  const window = {
    addEventListener: (type: string, listener: Listener) => {
      if (type === 'load') listeners.push(listener);
    },
    removeEventListener: (_type: string, listener: Listener) => {
      const at = listeners.indexOf(listener);
      if (at >= 0) listeners.splice(at, 1);
    },
    setTimeout: (cb: () => void, ms: number) => {
      timers.push({ cb, ms, cleared: false });
      return timers.length - 1;
    },
    clearTimeout: (id: number) => {
      const t = timers[id];
      if (t !== undefined) t.cleared = true;
    },
    ...(idle
      ? {
          requestIdleCallback: (cb: () => void) => {
            idles.push({ cb, cancelled: false });
            return idles.length - 1;
          },
          cancelIdleCallback: (id: number) => {
            const i = idles[id];
            if (i !== undefined) i.cancelled = true;
          },
        }
      : {}),
  };
  const schedule = createAfterLoadScheduler(window, document);
  const load = (): void => {
    document.readyState = 'complete';
    for (const l of [...listeners]) l();
  };
  const timer = (ms: number): void => {
    for (const t of timers.filter((x) => !x.cleared && x.ms === ms)) {
      t.cleared = true;
      t.cb();
    }
  };
  const runIdle = (): void => {
    for (const i of idles.splice(0)) if (!i.cancelled) i.cb();
  };
  return { schedule, load, timer, runIdle, timers, idles, listeners, window, document };
}

const counter = () => {
  let n = 0;
  return { run: () => void n++, count: () => n };
};

describe('createAfterLoadScheduler', () => {
  it('runs nothing before `load`, then in idle time', () => {
    const f = fake();
    const c = counter();
    f.schedule(c.run);
    f.runIdle();
    expect(c.count()).toBe(0);
    f.load();
    expect(c.count()).toBe(0); // not inside the load event
    f.runIdle();
    expect(c.count()).toBe(1);
    expect(f.listeners).toHaveLength(0);
  });

  it('runs after a fallback of 10 s for a page whose `load` never fires, and stays so', () => {
    const f = fake();
    const c = counter();
    f.schedule(c.run);
    f.timer(10_000);
    f.runIdle();
    expect(c.count()).toBe(1);
    f.schedule(c.run); // no second wait
    f.runIdle();
    expect(c.count()).toBe(2);
    f.load(); // a late `load` runs nothing twice
    f.runIdle();
    expect(c.count()).toBe(2);
  });

  it('goes straight to idle time in a document that has already loaded', () => {
    const f = fake('complete');
    const c = counter();
    f.schedule(c.run);
    expect(f.listeners).toHaveLength(0);
    f.runIdle();
    expect(c.count()).toBe(1);
  });

  it('uses a timer task where the engine has no idle callback (WebKit)', () => {
    const f = fake('complete', false);
    const c = counter();
    f.schedule(c.run);
    expect(c.count()).toBe(0);
    f.timer(0);
    expect(c.count()).toBe(1);
  });

  it('cancels a run before and after `load`', () => {
    for (const idle of [true, false]) {
      const before = fake('loading', idle);
      const c = counter();
      before.schedule(c.run)();
      before.load();
      before.timer(10_000);
      before.runIdle();
      before.timer(0);
      const after = fake('complete', idle);
      after.schedule(c.run)();
      after.runIdle();
      after.timer(0);
      expect(c.count()).toBe(0);
    }
  });

  it('the idle request carries a timeout, so a busy page still gets the run', () => {
    const asked: unknown[] = [];
    const f = fake('complete');
    f.window.requestIdleCallback = ((_cb: () => void, options: unknown) => {
      asked.push(options);
      return 0;
    }) as never;
    f.schedule(() => {});
    expect(asked).toEqual([{ timeout: 500 }]);
  });

  it('runs at once in a hidden document: it may be gone before any task', () => {
    const f = fake();
    f.document.visibilityState = 'hidden';
    const c = counter();
    f.schedule(c.run)();
    expect(c.count()).toBe(1);
    expect(f.listeners).toHaveLength(0);
  });

  it.each([
    null,
    'x',
  ])('uses a timer task where the page has put %j in requestIdleCallback', (value) => {
    const f = fake('complete');
    f.window.requestIdleCallback = value as never;
    const c = counter();
    f.schedule(c.run);
    f.timer(0);
    expect(c.count()).toBe(1);
  });

  it('runs from `load` itself when the page’s idle callback or clearTimeout throws, and throws nothing', () => {
    const f = fake();
    f.window.requestIdleCallback = (() => {
      throw new Error('idle');
    }) as never;
    f.window.clearTimeout = () => {
      throw new Error('clear');
    };
    const c = counter();
    f.schedule(c.run);
    expect(() => f.load()).not.toThrow();
    expect(c.count()).toBe(1);
  });

  it('a cancel that the page makes throw stops nothing', () => {
    const f = fake('complete');
    f.window.cancelIdleCallback = () => {
      throw new Error('cancel');
    };
    expect(f.schedule(() => {})).not.toThrow();
  });

  it('leaves no `load` listener behind when the page’s setTimeout throws', () => {
    const f = fake();
    f.window.setTimeout = () => {
      throw new Error('timer');
    };
    expect(() => f.schedule(() => {})).toThrow('timer');
    expect(f.listeners).toHaveLength(0);
  });
});

describe('createAfterLoadScheduler: what a run is told about its time', () => {
  it('hands the idle deadline on, says `all` in a hidden document, and nothing from a plain timer', () => {
    const idle = fake('complete');
    const seen: unknown[] = [];
    idle.schedule((budget) => seen.push(budget));
    const deadline = { didTimeout: false, timeRemaining: () => 7 };
    for (const i of idle.idles.splice(0)) (i.cb as (d: unknown) => void)(deadline);
    const plain = fake('complete', false);
    plain.schedule((budget) => seen.push(budget));
    for (const t of plain.timers) (t.cb as (lateness: number) => void)(12);
    const hidden = fake();
    hidden.document.visibilityState = 'hidden';
    hidden.schedule((budget) => seen.push(budget));
    expect(seen).toEqual([deadline, undefined, { all: true }]);
  });
});

describe('createAfterLoadScheduler: a page that is never idle', () => {
  it('asks for the next run sooner after one that only the timeout brought, and as before after an idle one', () => {
    const timeouts: number[] = [];
    const callbacks: Array<(deadline?: unknown) => void> = [];
    const window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
      requestIdleCallback: (cb: (deadline?: never) => void, options: { timeout: number }) => {
        callbacks.push(cb as (deadline?: unknown) => void);
        timeouts.push(options.timeout);
        return 0;
      },
    };
    const schedule = createAfterLoadScheduler(window, { readyState: 'complete' });
    const run = (deadline?: unknown): void => {
      schedule(() => {});
      (callbacks.pop() as (d?: unknown) => void)(deadline);
    };
    run({ didTimeout: true });
    run({ didTimeout: false });
    run(
      Object.defineProperty({}, 'didTimeout', {
        get: () => {
          throw new Error('replaced');
        },
      }),
    );
    run();
    expect(timeouts).toEqual([500, 50, 500, 500]);
  });
});
