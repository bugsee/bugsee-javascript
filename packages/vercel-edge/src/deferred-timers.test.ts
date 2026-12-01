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
    const cb = () => undefined;
    t.scheduler.setInterval(cb, 1000);
    t.retry(); // still global scope: retried, still refused, must not throw or lose the interval
    expect(g.state.started).toEqual([]);
    g.state.inGlobalScope = false;
    t.retry();
    expect(g.state.started).toEqual([{ cb, ms: 1000 }]);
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
    const t = createDeferredTimers(g.scheduler);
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
