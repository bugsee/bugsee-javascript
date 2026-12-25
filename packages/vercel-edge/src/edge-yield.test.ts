import { afterEach, describe, expect, it, vi } from 'vitest';
import { edgeYield } from './edge-yield';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('edgeYield (#749: the turn an edge report assembly takes between slices)', () => {
  it('resolves in a LATER task through setImmediate when the runtime has it (workerd with nodejs_compat)', async () => {
    const immediates: Array<() => void> = [];
    const timers = vi.fn();
    vi.stubGlobal('setImmediate', (callback: () => void) => immediates.push(callback));
    vi.stubGlobal('setTimeout', timers);
    let settled = false;
    const turn = edgeYield().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(immediates).toHaveLength(1);
    expect(timers).not.toHaveBeenCalled();
    immediates[0]?.();
    await turn;
    expect(settled).toBe(true);
  });

  it('otherwise a 0 ms timer: an isolate has no hidden page to throttle it, and a MessageChannel message does not let other requests in (measured on workerd)', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('setImmediate', undefined);
    let settled = false;
    const turn = edgeYield().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    await turn;
    expect(settled).toBe(true);
  });

  it('resolves at once, never throws, when the host refuses a timer (workerd in global scope)', async () => {
    vi.stubGlobal('setImmediate', undefined);
    vi.stubGlobal('setTimeout', () => {
      throw new Error('Disallowed operation called within global scope.');
    });
    await expect(edgeYield()).resolves.toBeUndefined();
  });

  it('resolves at once with neither', async () => {
    vi.stubGlobal('setImmediate', undefined);
    vi.stubGlobal('setTimeout', undefined);
    await expect(edgeYield()).resolves.toBeUndefined();
  });

  it('resolves at once when setImmediate throws', async () => {
    vi.stubGlobal('setImmediate', () => {
      throw new Error('refused');
    });
    await expect(edgeYield()).resolves.toBeUndefined();
  });
});
