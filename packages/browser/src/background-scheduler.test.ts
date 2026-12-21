import { describe, expect, it, vi } from 'vitest';
import { createBackgroundScheduler } from './background-scheduler';

type Doc = { visibilityState?: string };

describe('createBackgroundScheduler: timers', () => {
  it('delegates setInterval / clearInterval to the global timers', () => {
    const calls: string[] = [];
    const s = createBackgroundScheduler({
      setInterval: ((_cb: () => void, ms: number) => {
        calls.push(`set:${ms}`);
        return 7;
      }) as never,
      clearInterval: ((h: unknown) => calls.push(`clear:${String(h)}`)) as never,
    });
    expect(s.setInterval(() => undefined, 250)).toBe(7);
    s.clearInterval(7);
    expect(calls).toEqual(['set:250', 'clear:7']);
  });
});

describe('createBackgroundScheduler: defaults', () => {
  it('without its own interval functions: the core scheduler on the live global timers', () => {
    const spy = vi.spyOn(globalThis, 'setInterval');
    const cleared = vi.spyOn(globalThis, 'clearInterval');
    const s = createBackgroundScheduler({});
    const handle = s.setInterval(() => undefined, 12_345);
    expect(spy).toHaveBeenCalledWith(expect.any(Function), 12_345);
    s.clearInterval(handle);
    expect(cleared).toHaveBeenCalledWith(handle);
    spy.mockRestore();
    cleared.mockRestore();
  });
});

describe('createBackgroundScheduler: a host that refuses to defer', () => {
  it('requestIdleCallback / setTimeout / the deadline timer throwing: the callback runs at once, nothing escapes', () => {
    const ran = vi.fn();
    const boom = (): never => {
      throw new Error('refused');
    };
    createBackgroundScheduler({ requestIdleCallback: boom, setTimeout: boom }).postBackground?.(
      ran,
    );
    expect(ran).toHaveBeenCalledTimes(1);
    const ran2 = vi.fn();
    createBackgroundScheduler({
      scheduler: { postTask: () => Promise.resolve() },
      setTimeout: boom,
    }).postBackground?.(ran2);
    expect(ran2).not.toHaveBeenCalled(); // no deadline, but the task still owns it
  });
});

describe('createBackgroundScheduler: postBackground', () => {
  it('uses scheduler.postTask at background priority when it exists', () => {
    const posted: unknown[] = [];
    const s = createBackgroundScheduler({
      scheduler: {
        postTask: (cb: () => void, o: unknown) => {
          posted.push(o);
          cb();
          return Promise.resolve();
        },
      },
      requestIdleCallback: () => {
        throw new Error('postTask wins over requestIdleCallback');
      },
    });
    const ran = vi.fn();
    s.postBackground?.(ran);
    expect(posted).toEqual([{ priority: 'background' }]);
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('a postTask that throws or rejects falls back to the idle callback; the callback still runs once', async () => {
    const ran = vi.fn();
    const idle = vi.fn((cb: () => void) => cb());
    const sync = createBackgroundScheduler({
      scheduler: {
        postTask: () => {
          throw new Error('blocked');
        },
      },
      requestIdleCallback: idle as never,
    });
    sync.postBackground?.(ran);
    expect(ran).toHaveBeenCalledTimes(1);
    expect(idle).toHaveBeenCalledTimes(1);

    const ran2 = vi.fn();
    const idle2 = vi.fn((cb: () => void) => cb());
    const rejecting = createBackgroundScheduler({
      scheduler: { postTask: () => Promise.reject(new Error('aborted')) },
      requestIdleCallback: idle2 as never,
    });
    rejecting.postBackground?.(ran2);
    await Promise.resolve();
    await Promise.resolve();
    expect(ran2).toHaveBeenCalledTimes(1);
    expect(idle2).toHaveBeenCalledTimes(1);
  });

  it('a callback that throws inside postTask is NOT retried (only a failure to schedule is)', async () => {
    const idle = vi.fn();
    const s = createBackgroundScheduler({
      scheduler: {
        postTask: (cb: () => void) => {
          try {
            cb();
          } catch (error) {
            return Promise.reject(error);
          }
          return Promise.resolve();
        },
      },
      requestIdleCallback: idle as never,
    });
    const ran = vi.fn(() => {
      throw new Error('boom');
    });
    s.postBackground?.(ran);
    await Promise.resolve();
    await Promise.resolve();
    expect(ran).toHaveBeenCalledTimes(1);
    expect(idle).not.toHaveBeenCalled();
  });

  it('without postTask: requestIdleCallback with a bounded timeout', () => {
    const seen: unknown[] = [];
    const s = createBackgroundScheduler({
      requestIdleCallback: ((cb: () => void, o: unknown) => {
        seen.push(o);
        cb();
      }) as never,
    });
    const ran = vi.fn();
    s.postBackground?.(ran);
    expect(seen).toEqual([{ timeout: 2000 }]);
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('without either: a 0 ms timer', () => {
    const delays: number[] = [];
    const s = createBackgroundScheduler({
      setTimeout: ((cb: () => void, ms: number) => {
        delays.push(ms);
        cb();
        return 1;
      }) as never,
    });
    const ran = vi.fn();
    s.postBackground?.(ran);
    expect(delays).toEqual([0]);
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('a hidden page runs the callback AT ONCE (a page hide must never be deferred)', () => {
    const postTask = vi.fn(() => Promise.resolve());
    const s = createBackgroundScheduler({
      scheduler: { postTask },
      document: { visibilityState: 'hidden' } as Doc,
    });
    const ran = vi.fn();
    s.postBackground?.(ran);
    expect(ran).toHaveBeenCalledTimes(1);
    expect(postTask).not.toHaveBeenCalled();
  });

  it('a visible page defers', () => {
    const postTask = vi.fn(() => Promise.resolve());
    const s = createBackgroundScheduler({
      scheduler: { postTask },
      document: { visibilityState: 'visible' } as Doc,
    });
    const ran = vi.fn();
    s.postBackground?.(ran);
    expect(ran).not.toHaveBeenCalled();
    expect(postTask).toHaveBeenCalledTimes(1);
  });

  it('a throwing visibility getter reads as visible', () => {
    const postTask = vi.fn(() => Promise.resolve());
    const doc = {
      get visibilityState(): string {
        throw new Error('revoked');
      },
    };
    const s = createBackgroundScheduler({ scheduler: { postTask }, document: doc });
    s.postBackground?.(() => undefined);
    expect(postTask).toHaveBeenCalledTimes(1);
  });
});

it('with no way to defer at all: runs the callback at once', () => {
  const ran = vi.fn();
  createBackgroundScheduler({}).postBackground?.(ran);
  expect(ran).toHaveBeenCalledTimes(1);
});

describe('createBackgroundScheduler: a postponed background task has a deadline', () => {
  const fakeTimers = () => {
    const pending = new Map<number, { cb: () => void; ms: number }>();
    const cleared: number[] = [];
    let next = 1;
    return {
      pending,
      cleared,
      setTimeout: ((cb: () => void, ms: number) => {
        pending.set(next, { cb, ms });
        return next++;
      }) as never,
      clearTimeout: ((h: number) => {
        cleared.push(h);
        pending.delete(h);
      }) as never,
    };
  };

  it('a task the page never lets run is run by its 2 s deadline, once', () => {
    const t = fakeTimers();
    let queued: (() => void) | undefined;
    const s = createBackgroundScheduler({
      scheduler: {
        postTask: (cb: () => void) => {
          queued = cb;
          return new Promise(() => undefined);
        },
      },
      setTimeout: t.setTimeout,
      clearTimeout: t.clearTimeout,
    });
    const ran = vi.fn();
    s.postBackground?.(ran);
    expect(ran).not.toHaveBeenCalled();
    const timer = [...t.pending.values()][0];
    expect(timer?.ms).toBe(2000);
    timer?.cb();
    expect(ran).toHaveBeenCalledTimes(1);
    queued?.(); // the starved task finally runs: nothing happens twice
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('a postTask that is refused while its deadline is pending runs the callback once and clears the deadline', async () => {
    const t = fakeTimers();
    const idle = vi.fn((cb: () => void) => cb());
    const s = createBackgroundScheduler({
      scheduler: { postTask: () => Promise.reject(new Error('aborted')) },
      requestIdleCallback: idle as never,
      setTimeout: t.setTimeout,
      clearTimeout: t.clearTimeout,
    });
    const ran = vi.fn();
    s.postBackground?.(ran);
    await Promise.resolve();
    await Promise.resolve();
    expect(ran).toHaveBeenCalledTimes(1);
    expect(t.cleared).toEqual([1]);
    expect(t.pending.size).toBe(0);
  });

  it('with TaskController the task is posted on its signal at background priority, and aborted when the deadline ran it first', () => {
    const t = fakeTimers();
    const aborts: string[] = [];
    const inits: unknown[] = [];
    class FakeController {
      signal = { name: 'signal' };
      constructor(init: unknown) {
        inits.push(init);
      }
      abort() {
        aborts.push('abort');
      }
    }
    const options: unknown[] = [];
    const s = createBackgroundScheduler({
      scheduler: {
        postTask: (_cb: () => void, o: unknown) => {
          options.push(o);
          return new Promise(() => undefined);
        },
      },
      TaskController: FakeController as never,
      setTimeout: t.setTimeout,
      clearTimeout: t.clearTimeout,
    });
    const ran = vi.fn();
    s.postBackground?.(ran);
    expect(inits).toEqual([{ priority: 'background' }]);
    expect(options).toEqual([{ signal: { name: 'signal' } }]);
    expect(aborts).toEqual([]);
    [...t.pending.values()][0]?.cb(); // the deadline
    expect(ran).toHaveBeenCalledTimes(1);
    expect(aborts).toEqual(['abort']);
  });

  it('a clearTimeout / abort that throws never costs the callback', () => {
    const t = fakeTimers();
    class Throwing {
      signal = {};
      abort() {
        throw new Error('abort refused');
      }
    }
    const s = createBackgroundScheduler({
      scheduler: { postTask: () => new Promise(() => undefined) },
      TaskController: Throwing as never,
      setTimeout: t.setTimeout,
      clearTimeout: (() => {
        throw new Error('clear refused');
      }) as never,
    });
    const ran = vi.fn();
    s.postBackground?.(ran);
    [...t.pending.values()][0]?.cb();
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('a task that runs in time cancels its deadline', () => {
    const t = fakeTimers();
    const s = createBackgroundScheduler({
      scheduler: { postTask: (cb: () => void) => Promise.resolve(cb()) },
      setTimeout: t.setTimeout,
      clearTimeout: t.clearTimeout,
    });
    const ran = vi.fn();
    s.postBackground?.(ran);
    expect(ran).toHaveBeenCalledTimes(1);
    expect(t.cleared).toEqual([1]);
    expect(t.pending.size).toBe(0);
  });
});

describe('createBackgroundScheduler: a page that is leaving', () => {
  it('markLeaving (the page-hide flush, which runs BEFORE visibility turns hidden) stops all deferral for a second', async () => {
    let now = 1000;
    const postTask = vi.fn(() => Promise.resolve());
    const y = vi.fn(() => Promise.resolve());
    const s = createBackgroundScheduler(
      { scheduler: { postTask, yield: y }, document: { visibilityState: 'visible' } },
      {},
      () => now,
    );
    const ran = vi.fn();
    s.postBackground?.(ran);
    expect(postTask).toHaveBeenCalledTimes(1); // still visible: deferred
    expect(ran).not.toHaveBeenCalled();

    s.markLeaving();
    s.postBackground?.(ran);
    expect(ran).toHaveBeenCalledTimes(1); // at once
    expect(postTask).toHaveBeenCalledTimes(1);
    await s.yield?.();
    expect(y).not.toHaveBeenCalled();

    now += 999; // still leaving
    s.postBackground?.(ran);
    expect(ran).toHaveBeenCalledTimes(2);
    now += 1; // a page that was only frozen into the bfcache is deferred from again
    s.postBackground?.(ran);
    expect(postTask).toHaveBeenCalledTimes(2);
    await s.yield?.();
    expect(y).toHaveBeenCalledTimes(1);
  });

  it('markLeaving releases a yield that is already waiting (its task may never come on an unloading page)', async () => {
    const s = createBackgroundScheduler({
      scheduler: { yield: () => new Promise<void>(() => undefined) },
      document: { visibilityState: 'visible' },
    });
    const done = vi.fn();
    const pending = s.yield?.()?.then(done);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    s.markLeaving();
    await pending;
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('a yield that completed is no longer held (a long sliced assembly must not grow the waiting set)', async () => {
    const del = vi.spyOn(Set.prototype, 'delete');
    try {
      const s = createBackgroundScheduler({ scheduler: { yield: () => Promise.resolve() } });
      await s.yield?.();
      await s.yield?.();
      expect(del.mock.results.map((r) => r.value)).toEqual([true, true]); // each removed ITS entry
    } finally {
      del.mockRestore();
    }
  });

  it('an injected document decides visibility (not the global one)', () => {
    const postTask = vi.fn(() => Promise.resolve());
    const s = createBackgroundScheduler(
      { scheduler: { postTask }, document: { visibilityState: 'visible' } },
      { document: { visibilityState: 'hidden' } },
    );
    const ran = vi.fn();
    s.postBackground?.(ran);
    expect(ran).toHaveBeenCalledTimes(1);
    expect(postTask).not.toHaveBeenCalled();
  });

  it('the clock defaults to Date.now', () => {
    const postTask = vi.fn(() => Promise.resolve());
    const s = createBackgroundScheduler({ scheduler: { postTask } });
    s.markLeaving();
    const ran = vi.fn();
    s.postBackground?.(ran);
    expect(ran).toHaveBeenCalledTimes(1);
    expect(postTask).not.toHaveBeenCalled();
  });
});

describe('createBackgroundScheduler: yield', () => {
  it('uses scheduler.yield when it exists', async () => {
    const y = vi.fn(() => Promise.resolve());
    const s = createBackgroundScheduler({ scheduler: { yield: y } });
    await s.yield?.();
    expect(y).toHaveBeenCalledTimes(1);
  });

  it('a rejecting scheduler.yield falls back to the next task and never rejects', async () => {
    const delays: number[] = [];
    const s = createBackgroundScheduler({
      scheduler: { yield: () => Promise.reject(new Error('aborted')) },
      setTimeout: ((cb: () => void, ms: number) => {
        delays.push(ms);
        cb();
        return 1;
      }) as never,
    });
    await expect(s.yield?.()).resolves.toBeUndefined();
    expect(delays).toEqual([0]);
  });

  it('a scheduler.yield that throws synchronously also falls back', async () => {
    const delays: number[] = [];
    const s = createBackgroundScheduler({
      scheduler: {
        yield: () => {
          throw new Error('blocked');
        },
      },
      setTimeout: ((cb: () => void, ms: number) => {
        delays.push(ms);
        cb();
        return 1;
      }) as never,
    });
    await expect(s.yield?.()).resolves.toBeUndefined();
    expect(delays).toEqual([0]);
  });

  it('without scheduler.yield: a MessageChannel task, not a clamped timer', async () => {
    const events: string[] = [];
    class FakeChannel {
      port1: { onmessage?: () => void; close(): void } = { close: () => undefined };
      port2 = {
        postMessage: () => {
          events.push('post');
          queueMicrotask(() => this.port1.onmessage?.());
        },
        close: () => undefined,
      };
    }
    const s = createBackgroundScheduler({ MessageChannel: FakeChannel as never });
    await s.yield?.();
    expect(events).toEqual(['post']);
  });

  it('a hidden page does not yield (resolves at once, no task)', async () => {
    const y = vi.fn(() => new Promise<void>(() => undefined));
    const s = createBackgroundScheduler({
      scheduler: { yield: y },
      document: { visibilityState: 'hidden' } as Doc,
    });
    await expect(s.yield?.()).resolves.toBeUndefined();
    expect(y).not.toHaveBeenCalled();
  });
});
