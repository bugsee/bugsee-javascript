import type { CaptureStore, Scheduler, StoredEntry } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import { createDeferredTimers, retryOnAdd } from './deferred-timers';

const GLOBAL_SCOPE = 'Disallowed operation called within global scope.';

/** A base scheduler that THROWS while `inGlobalScope` is true, as workerd's timers do outside a handler. */
function gatedScheduler() {
  const state = { inGlobalScope: true, started: [] as Array<{ cb: () => void; ms: number }> };
  const cleared: unknown[] = [];
  const scheduler: Scheduler = {
    setInterval(cb, ms) {
      if (state.inGlobalScope) throw new Error(GLOBAL_SCOPE);
      state.started.push({ cb, ms });
      return `real-${state.started.length}`;
    },
    clearInterval: (h) => void cleared.push(h),
  };
  return { state, scheduler, cleared };
}

describe('createDeferredTimers: the report-assembly yield (#749)', () => {
  it('passes the base scheduler yield through (the wrapper used to drop it, so an edge report was one long task)', async () => {
    const g = gatedScheduler();
    const turn = vi.fn(() => Promise.resolve());
    const t = createDeferredTimers({ ...g.scheduler, yield: turn });
    expect(typeof t.scheduler.yield).toBe('function');
    await t.scheduler.yield?.();
    expect(turn).toHaveBeenCalledTimes(1);
  });

  it('reads the base yield per call, and returns what it returns', async () => {
    const g = gatedScheduler();
    const base: Scheduler = { ...g.scheduler, yield: () => Promise.resolve() };
    const t = createDeferredTimers(base);
    const later = vi.fn(() => Promise.resolve());
    base.yield = later;
    await t.scheduler.yield?.();
    expect(later).toHaveBeenCalledTimes(1);
  });

  it('a base without a yield gives none (no yield means no pacing, not a stub)', () => {
    const g = gatedScheduler();
    expect(createDeferredTimers(g.scheduler).scheduler.yield).toBeUndefined();
  });
});

describe('createDeferredTimers', () => {
  it('starts the interval straight away when timers are allowed (a handler / non-workerd runtime)', () => {
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    const t = createDeferredTimers(g.scheduler);
    t.scheduler.setInterval(() => undefined, 1000);
    expect(g.state.started.map((s) => s.ms)).toEqual([1000]);
  });

  it('does NOT throw from setInterval in global scope: the interval is held back', () => {
    const g = gatedScheduler();
    const t = createDeferredTimers(g.scheduler);
    expect(() => t.scheduler.setInterval(() => undefined, 1000)).not.toThrow();
    expect(g.state.started).toEqual([]);
  });

  it('starts the held interval on the first retry that happens inside a handler', () => {
    const g = gatedScheduler();
    const t = createDeferredTimers(g.scheduler);
    const cb = vi.fn();
    t.scheduler.setInterval(cb, 1000);
    t.retry(); // still global scope: retried, still refused, must not throw or lose the interval
    expect(g.state.started).toEqual([]);
    g.state.inGlobalScope = false;
    t.retry();
    expect(g.state.started.map((s) => s.ms)).toEqual([1000]);
    (g.state.started[0] as { cb: () => void }).cb();
    expect(cb).toHaveBeenCalledOnce();
    // started once only
    t.retry();
    t.retry();
    expect(g.state.started).toHaveLength(1);
  });

  it('clearInterval of a held handle cancels it so it never starts', () => {
    const g = gatedScheduler();
    const t = createDeferredTimers(g.scheduler);
    const handle = t.scheduler.setInterval(() => undefined, 1000);
    t.scheduler.clearInterval(handle);
    g.state.inGlobalScope = false;
    t.retry();
    expect(g.state.started).toEqual([]);
    expect(g.cleared).toEqual([]); // nothing real to clear
  });

  it('clearInterval after activation clears the REAL timer behind the returned handle', () => {
    const g = gatedScheduler();
    const t = createDeferredTimers(g.scheduler);
    const handle = t.scheduler.setInterval(() => undefined, 1000);
    g.state.inGlobalScope = false;
    t.retry();
    t.scheduler.clearInterval(handle);
    expect(g.cleared).toEqual(['real-1']);
  });

  it('clearInterval of a handle that was started immediately clears it directly', () => {
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    const t = createDeferredTimers(g.scheduler);
    const handle = t.scheduler.setInterval(() => undefined, 1000);
    t.scheduler.clearInterval(handle);
    expect(g.cleared).toEqual(['real-1']);
  });

  it('clearInterval of a handle it did not issue is a no-op (never reaches the base scheduler)', () => {
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    const t = createDeferredTimers(g.scheduler);
    t.scheduler.clearInterval({});
    t.scheduler.clearInterval(undefined);
    expect(g.cleared).toEqual([]);
  });

  it('holds several intervals and starts each, in order, once', () => {
    const g = gatedScheduler();
    const t = createDeferredTimers(g.scheduler, () => 0);
    t.scheduler.setInterval(() => undefined, 1);
    t.scheduler.setInterval(() => undefined, 2);
    g.state.inGlobalScope = false;
    t.retry();
    expect(g.state.started.map((s) => s.ms)).toEqual([1, 2]);
  });

  it('a refused retry never throws out of a retry, and the interval stays held for the next one', () => {
    const g = gatedScheduler();
    const t = createDeferredTimers(g.scheduler);
    t.scheduler.setInterval(() => undefined, 1000);
    expect(() => t.retry()).not.toThrow(); // a retry runs on the capture path and must never throw
    g.state.inGlobalScope = false;
    t.retry();
    expect(g.state.started).toHaveLength(1);
  });
});

describe('createDeferredTimers: re-arming an interval workerd cancelled with its request (#302)', () => {
  function armed(clock: { t: number }) {
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    const t = createDeferredTimers(g.scheduler, () => clock.t);
    const cb = vi.fn();
    const handle = t.scheduler.setInterval(cb, 1000);
    return { g, t, handle, cb };
  }

  it('re-arms a started interval that has been silent for two periods, clearing the dead one', () => {
    const clock = { t: 0 };
    const { g, t } = armed(clock);
    clock.t = 2000;
    t.retry();
    expect(g.cleared).toEqual(['real-1']);
    expect(g.state.started).toHaveLength(2);
  });

  it('leaves an interval alone while it is younger than two periods', () => {
    const clock = { t: 0 };
    const { g, t } = armed(clock);
    clock.t = 1999;
    t.retry();
    expect(g.cleared).toEqual([]);
    expect(g.state.started).toHaveLength(1);
  });

  it('a firing resets the liveness reference (a healthy timer is never re-armed)', () => {
    const clock = { t: 0 };
    const { g, t } = armed(clock);
    clock.t = 1500;
    (g.state.started[0] as { cb: () => void }).cb();
    clock.t = 3000; // 1500 since the last firing, 3000 since arming
    t.retry();
    expect(g.state.started).toHaveLength(1);
  });

  it('the re-armed interval still runs the caller callback and clearInterval clears the NEW timer', () => {
    const clock = { t: 0 };
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    const t = createDeferredTimers(g.scheduler, () => clock.t);
    const cb = vi.fn();
    const handle = t.scheduler.setInterval(cb, 1000);
    clock.t = 5000;
    t.retry();
    expect(cb).toHaveBeenCalledOnce(); // the re-arm's own catch-up tick
    (g.state.started[1] as { cb: () => void }).cb();
    expect(cb).toHaveBeenCalledTimes(2);
    t.scheduler.clearInterval(handle);
    expect(g.cleared).toEqual(['real-1', 'real-2']);
    clock.t = 99_000;
    t.retry(); // cleared: never re-armed
    expect(g.state.started).toHaveLength(2);
  });

  it('a re-arm that is refused holds the interval for the next retry instead of throwing', () => {
    const clock = { t: 0 };
    const { g, t, cb } = armed(clock);
    g.state.inGlobalScope = true;
    clock.t = 2000;
    expect(() => t.retry()).not.toThrow();
    expect(cb).toHaveBeenCalledOnce(); // the catch-up tick runs even when the new timer is refused
    expect(g.state.started).toHaveLength(1);
    expect(() => t.retry()).not.toThrow(); // still refused: a held interval is never re-armed again
    g.state.inGlobalScope = false;
    t.retry();
    expect(g.state.started).toHaveLength(2);
  });
});

describe('createDeferredTimers: re-arm never breaks a capture write and ticks once itself (#302)', () => {
  it('a base.clearInterval that throws during a re-arm does not throw out of retry, and the interval is still re-armed', () => {
    const clock = { t: 0 };
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    g.scheduler.clearInterval = () => {
      throw new Error('clear refused');
    };
    const t = createDeferredTimers(g.scheduler, () => clock.t);
    t.scheduler.setInterval(() => undefined, 1000);
    clock.t = 2000;
    expect(() => t.retry()).not.toThrow();
    expect(g.state.started).toHaveLength(2);
  });

  it('an old timer that could not be cleared never ticks again after its replacement is armed', () => {
    const clock = { t: 0 };
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    g.scheduler.clearInterval = () => {
      throw new Error('clear refused');
    };
    const t = createDeferredTimers(g.scheduler, () => clock.t);
    const cb = vi.fn();
    t.scheduler.setInterval(cb, 1000);
    clock.t = 2000;
    t.retry();
    expect(cb).toHaveBeenCalledOnce(); // the catch-up tick
    (g.state.started[0] as { cb: () => void }).cb(); // the stale timer fires after all
    expect(cb).toHaveBeenCalledOnce();
    (g.state.started[1] as { cb: () => void }).cb();
    expect(cb).toHaveBeenCalledTimes(2);
  });

  it('runs the callback once at re-arm: a request shorter than one period would cancel the new timer before it fires', () => {
    const clock = { t: 0 };
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    const t = createDeferredTimers(g.scheduler, () => clock.t);
    const cb = vi.fn();
    t.scheduler.setInterval(cb, 1000);
    clock.t = 1999;
    t.retry();
    expect(cb).not.toHaveBeenCalled();
    clock.t = 2000;
    t.retry();
    expect(cb).toHaveBeenCalledOnce();
    t.retry(); // start() reset the liveness reference: no second one
    expect(cb).toHaveBeenCalledOnce();
    expect(g.state.started).toHaveLength(2); // and no third timer either
  });

  it('a throwing callback at re-arm never throws out of retry', () => {
    const clock = { t: 0 };
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    const t = createDeferredTimers(g.scheduler, () => clock.t);
    t.scheduler.setInterval(() => {
      throw new Error('tick');
    }, 1000);
    clock.t = 2000;
    expect(() => t.retry()).not.toThrow();
  });
});

describe('createDeferredTimers: only the workerd global-scope refusal is held (#303)', () => {
  const boom = new Error('boom: timers unavailable');
  const failing = (): { scheduler: Scheduler } => ({
    scheduler: {
      setInterval() {
        throw boom;
      },
      clearInterval() {},
    },
  });

  it('reports a non-workerd setInterval failure through onError and does not hold it', () => {
    const onError = vi.fn();
    const t = createDeferredTimers(failing().scheduler, () => 0, onError);
    expect(() => t.scheduler.setInterval(() => undefined, 1000)).not.toThrow();
    expect(onError).toHaveBeenCalledExactlyOnceWith(boom);
    t.retry(); // dropped: not retried, not reported again
    expect(onError).toHaveBeenCalledOnce();
  });

  it('a failing held interval does not block the held intervals queued behind it', () => {
    const onError = vi.fn();
    const g = gatedScheduler();
    const t = createDeferredTimers(g.scheduler, () => 0, onError);
    t.scheduler.setInterval(() => undefined, 1);
    t.scheduler.setInterval(() => undefined, 2);
    g.state.inGlobalScope = false;
    const ok = g.scheduler.setInterval;
    let calls = 0;
    g.scheduler.setInterval = (cb, ms) => {
      if (calls++ === 0) throw boom;
      return ok(cb, ms);
    };
    t.retry();
    expect(onError).toHaveBeenCalledExactlyOnceWith(boom);
    expect(g.state.started.map((x) => x.ms)).toEqual([2]);
  });

  it('a non-workerd failure with no onError never throws out of setInterval (no half-started launch)', () => {
    const t = createDeferredTimers(failing().scheduler);
    expect(() => t.scheduler.setInterval(() => undefined, 1000)).not.toThrow();
  });

  it('a non-Error object carrying the workerd message is not the refusal either', () => {
    const onError = vi.fn();
    const base: Scheduler = {
      setInterval() {
        throw { message: 'Disallowed operation called within global scope.' };
      },
      clearInterval() {},
    };
    createDeferredTimers(base, () => 0, onError).scheduler.setInterval(() => undefined, 1);
    expect(onError).toHaveBeenCalledOnce();
  });

  it('a throwing or rejecting onError never breaks the capture-write retry', () => {
    for (const sink of [
      () => {
        throw new Error('sink');
      },
      () => Promise.reject(new Error('sink')),
    ]) {
      const g = gatedScheduler();
      const t = createDeferredTimers(g.scheduler, () => 0, sink);
      t.scheduler.setInterval(() => undefined, 1000);
      g.scheduler.setInterval = () => {
        throw boom;
      };
      expect(() => t.retry()).not.toThrow();
    }
  });

  it('a re-arm that fails for another reason is reported once and dropped, not held', () => {
    const clock = { t: 0 };
    const onError = vi.fn();
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    const t = createDeferredTimers(g.scheduler, () => clock.t, onError);
    t.scheduler.setInterval(() => undefined, 1000);
    g.scheduler.setInterval = () => {
      throw boom;
    };
    clock.t = 2000;
    t.retry();
    t.retry();
    expect(onError).toHaveBeenCalledExactlyOnceWith(boom);
  });

  it('a re-arm failing with no onError never throws on the capture path and is dropped', () => {
    const clock = { t: 0 };
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    const t = createDeferredTimers(g.scheduler, () => clock.t);
    t.scheduler.setInterval(() => undefined, 1000);
    const failingStart = vi.fn(() => {
      throw boom;
    });
    g.scheduler.setInterval = failingStart;
    clock.t = 2000;
    expect(() => t.retry()).not.toThrow();
    expect(() => t.retry()).not.toThrow();
    expect(failingStart).toHaveBeenCalledOnce(); // dropped, not re-held
  });

  it("an Error that merely mentions 'scope' is not the global-scope refusal", () => {
    const onError = vi.fn();
    const base: Scheduler = {
      setInterval() {
        throw new Error('out of scope');
      },
      clearInterval() {},
    };
    createDeferredTimers(base, () => 0, onError).scheduler.setInterval(() => undefined, 1);
    expect(onError).toHaveBeenCalledOnce();
  });

  it('a failure reported to an onError that writes a capture (re-entering retry) is reported once', () => {
    const g = gatedScheduler();
    let t: ReturnType<typeof createDeferredTimers>;
    const onError = vi.fn(() => t.retry());
    t = createDeferredTimers(g.scheduler, () => 0, onError);
    t.scheduler.setInterval(() => undefined, 1000);
    g.scheduler.setInterval = () => {
      throw boom;
    };
    t.retry();
    expect(onError).toHaveBeenCalledOnce();
  });

  it('re-entrant retry during a re-arm failure reports and drops each stale interval exactly once', () => {
    const clock = { t: 0 };
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    let t: ReturnType<typeof createDeferredTimers>;
    const onError = vi.fn(() => t.retry());
    t = createDeferredTimers(g.scheduler, () => clock.t, onError);
    const cbA = vi.fn();
    const cbB = vi.fn();
    t.scheduler.setInterval(cbA, 1000);
    t.scheduler.setInterval(cbB, 1000);
    g.scheduler.setInterval = () => {
      throw boom;
    };
    clock.t = 2000;
    t.retry();
    expect(onError).toHaveBeenCalledTimes(2); // one per interval, not three
    expect(cbA).toHaveBeenCalledOnce();
    expect(cbB).toHaveBeenCalledOnce();
  });

  it('the catch-up tick runs even when the re-arm fails for a non-workerd reason', () => {
    const clock = { t: 0 };
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    const t = createDeferredTimers(g.scheduler, () => clock.t, vi.fn());
    const cb = vi.fn();
    t.scheduler.setInterval(cb, 1000);
    g.scheduler.setInterval = () => {
      throw boom;
    };
    clock.t = 2000;
    t.retry();
    expect(cb).toHaveBeenCalledOnce();
  });

  it('refused retries keep the held intervals in their original order', () => {
    const g = gatedScheduler();
    const t = createDeferredTimers(g.scheduler, () => 0);
    t.scheduler.setInterval(() => undefined, 1);
    t.scheduler.setInterval(() => undefined, 2);
    t.retry(); // still refused
    g.state.inGlobalScope = false;
    t.retry();
    expect(g.state.started.map((x) => x.ms)).toEqual([1, 2]);
  });

  it('a late tick that fails and re-enters retry is not re-armed while it is firing', () => {
    const clock = { t: 0 };
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    let t: ReturnType<typeof createDeferredTimers>;
    const cb = vi.fn(() => {
      t.retry(); // what a host onError that writes a capture does
    });
    t = createDeferredTimers(g.scheduler, () => clock.t);
    t.scheduler.setInterval(cb, 1000);
    clock.t = 5000; // the real tick arrives very late
    (g.state.started[0] as { cb: () => void }).cb();
    expect(cb).toHaveBeenCalledOnce();
    expect(g.state.started).toHaveLength(1);
  });

  it('matches the workerd refusal case-insensitively', () => {
    const onError = vi.fn();
    const base: Scheduler = {
      setInterval() {
        throw new Error('DISALLOWED OPERATION CALLED WITHIN GLOBAL SCOPE');
      },
      clearInterval() {},
    };
    createDeferredTimers(base, () => 0, onError).scheduler.setInterval(() => undefined, 1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('a non-Error throw is not mistaken for the global-scope refusal', () => {
    const onError = vi.fn();
    const base: Scheduler = {
      setInterval() {
        throw 'Disallowed operation called within global scope.';
      },
      clearInterval() {},
    };
    createDeferredTimers(base, () => 0, onError).scheduler.setInterval(() => undefined, 1);
    expect(onError).toHaveBeenCalledOnce();
  });

  it('a held interval whose retry fails for another reason is reported (never thrown) and dropped', () => {
    const onError = vi.fn();
    const g = gatedScheduler();
    const t = createDeferredTimers(g.scheduler, () => 0, onError);
    t.scheduler.setInterval(() => undefined, 1000);
    g.scheduler.setInterval = () => {
      throw boom;
    };
    expect(() => t.retry()).not.toThrow();
    expect(onError).toHaveBeenCalledExactlyOnceWith(boom);
    t.retry();
    expect(onError).toHaveBeenCalledOnce();
  });

  it('a held interval failing on retry with no onError is swallowed on the capture path', () => {
    const g = gatedScheduler();
    const t = createDeferredTimers(g.scheduler, () => 0);
    t.scheduler.setInterval(() => undefined, 1000);
    g.scheduler.setInterval = () => {
      throw boom;
    };
    expect(() => t.retry()).not.toThrow();
    expect(() => t.retry()).not.toThrow();
  });
});

describe('createDeferredTimers: a refused re-arm then clearInterval (#302)', () => {
  it('clears nothing twice: the dead timer was already cleared at the re-arm', () => {
    const clock = { t: 0 };
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    const t = createDeferredTimers(g.scheduler, () => clock.t);
    const handle = t.scheduler.setInterval(() => undefined, 1000);
    g.state.inGlobalScope = true;
    clock.t = 2000;
    t.retry(); // cleared real-1, new start refused: held
    t.scheduler.clearInterval(handle);
    expect(g.cleared).toEqual(['real-1']);
  });
});

describe('createDeferredTimers: the staleness threshold scales with the interval period (#302)', () => {
  it("re-arms at two of THIS interval's periods, not a fixed duration", () => {
    const clock = { t: 0 };
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    const t = createDeferredTimers(g.scheduler, () => clock.t);
    t.scheduler.setInterval(() => undefined, 250);
    clock.t = 499;
    t.retry();
    expect(g.state.started).toHaveLength(1);
    clock.t = 500;
    t.retry();
    expect(g.state.started).toHaveLength(2);
  });
});

describe('createDeferredTimers: production clock (#302)', () => {
  it('defaults to the wall clock: a re-arm happens once Date.now has advanced two periods', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(0);
      const g = gatedScheduler();
      g.state.inGlobalScope = false;
      const t = createDeferredTimers(g.scheduler);
      t.scheduler.setInterval(() => undefined, 1000);
      vi.setSystemTime(1999);
      t.retry();
      expect(g.state.started).toHaveLength(1);
      vi.setSystemTime(2000);
      t.retry();
      expect(g.state.started).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createDeferredTimers: a catch-up tick that clears another interval (#302)', () => {
  it('does not re-arm or tick an interval an earlier callback of the same scan cleared', () => {
    const clock = { t: 0 };
    const g = gatedScheduler();
    g.state.inGlobalScope = false;
    const t = createDeferredTimers(g.scheduler, () => clock.t);
    let handleB: unknown;
    const cbB = vi.fn();
    t.scheduler.setInterval(() => t.scheduler.clearInterval(handleB), 1000); // A's tick stops B
    handleB = t.scheduler.setInterval(cbB, 1000);
    clock.t = 2000;
    t.retry();
    expect(cbB).not.toHaveBeenCalled();
    expect(g.state.started).toHaveLength(3); // A re-armed once; B never re-armed
  });
});

describe('retryOnAdd', () => {
  const record = { fileType: 'logs' } as unknown as StoredEntry;

  it('runs the hook BEFORE every add, and still adds', () => {
    const order: string[] = [];
    const store = {
      add: (r: StoredEntry) =>
        void order.push(`add:${(r as unknown as { fileType: string }).fileType}`),
      tick: () => undefined,
    } as unknown as CaptureStore;
    const wrapped = retryOnAdd(store, () => void order.push('hook'));
    wrapped.add(record);
    wrapped.add(record);
    expect(order).toEqual(['hook', 'add:logs', 'hook', 'add:logs']);
  });

  it('passes every other member through, methods bound to the real store and plain values as-is', () => {
    const calls: unknown[] = [];
    const store = {
      secret: 7,
      tick(this: unknown, now: number) {
        calls.push([this === store, now]);
      },
    } as unknown as CaptureStore & { secret: number };
    const hook = vi.fn();
    const wrapped = retryOnAdd(store, hook) as CaptureStore & { secret: number };
    wrapped.tick(5);
    expect(calls).toEqual([[true, 5]]);
    expect(wrapped.secret).toBe(7);
    expect(hook).not.toHaveBeenCalled(); // only add triggers it
  });
});
