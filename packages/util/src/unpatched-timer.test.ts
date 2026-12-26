import { afterEach, describe, expect, it, vi } from 'vitest';
import { startQuietTimer } from './unpatched-timer';

type Host = { setTimeout?: unknown; __zone_symbol__setTimeout?: unknown };
const host = globalThis as unknown as Host;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete host.__zone_symbol__setTimeout;
});

describe('startQuietTimer', () => {
  it('runs the callback after the delay through the global setTimeout', () => {
    vi.useFakeTimers();
    const run = vi.fn();
    startQuietTimer(run, 500);
    vi.advanceTimersByTime(499);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('prefers the ORIGINAL timer zone.js keeps, so the sweep is no zone macrotask', () => {
    const patched = vi.fn(() => 1);
    const original = vi.fn(() => 2);
    vi.stubGlobal('setTimeout', patched);
    host.__zone_symbol__setTimeout = original;
    const run = vi.fn();
    expect(startQuietTimer(run, 7)).toBe(2);
    expect(original).toHaveBeenCalledWith(run, 7);
    expect(patched).not.toHaveBeenCalled();
  });

  it('calls the timer with the global object as `this` (a browser setTimeout throws on any other)', () => {
    let seen: unknown;
    host.__zone_symbol__setTimeout = function (this: unknown) {
      seen = this;
      return 1;
    };
    startQuietTimer(() => {}, 1);
    expect(seen).toBe(globalThis);
  });

  it('honours a custom zone.js symbol prefix (__Zone_symbol_prefix)', () => {
    const custom = vi.fn(() => 5);
    vi.stubGlobal(
      'setTimeout',
      vi.fn(() => 1),
    );
    (host as Record<string, unknown>).__Zone_symbol_prefix = '__my_zone__';
    (host as Record<string, unknown>).__my_zone__setTimeout = custom;
    try {
      expect(startQuietTimer(() => {}, 1)).toBe(5);
    } finally {
      delete (host as Record<string, unknown>).__Zone_symbol_prefix;
      delete (host as Record<string, unknown>).__my_zone__setTimeout;
    }
  });

  it('falls back to the global setTimeout when the saved one is not a function', () => {
    host.__zone_symbol__setTimeout = 'not a function';
    const patched = vi.fn(() => 3);
    vi.stubGlobal('setTimeout', patched);
    expect(startQuietTimer(() => {}, 1)).toBe(3);
  });

  it('unrefs a handle that can be, so it never keeps a process alive', () => {
    const unref = vi.fn();
    vi.stubGlobal('setTimeout', () => ({ unref }));
    startQuietTimer(() => {}, 1);
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it('leaves a numeric handle alone, and a handle whose unref is not a function', () => {
    vi.stubGlobal('setTimeout', () => 9);
    expect(startQuietTimer(() => {}, 1)).toBe(9);
    vi.stubGlobal('setTimeout', () => null); // a host whose timer hands back nothing
    expect(startQuietTimer(() => {}, 1)).toBeNull();
    const odd = { unref: 'no' };
    vi.stubGlobal('setTimeout', () => odd);
    expect(startQuietTimer(() => {}, 1)).toBe(odd);
  });

  it('returns undefined where the host has no timer at all', () => {
    vi.stubGlobal('setTimeout', undefined);
    expect(startQuietTimer(() => {}, 1)).toBeUndefined();
  });
});
