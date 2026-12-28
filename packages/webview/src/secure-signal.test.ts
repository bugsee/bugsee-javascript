import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSecureSignal, SIGNAL_LIFETIME_MS as L, type SecureSignal } from './secure-signal';

describe('createSecureSignal', () => {
  let resends: number[];
  let signal: SecureSignal;
  beforeEach(() => {
    vi.useFakeTimers({ now: 10_000 });
    resends = [];
    signal = createSecureSignal(
      () => resends.push(Date.now() - 10_000),
      () => Date.now(),
    );
    vi.advanceTimersByTime(0); // the page's first timer ran
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('says whether a signal is unanswered', () => {
    expect(signal.out()).toBe(false);
    signal.sent();
    expect(signal.out()).toBe(true);
    signal.pulled();
    expect(signal.out()).toBe(false);
    signal.sent();
    signal.clear();
    expect(signal.out()).toBe(false);
  });

  it('skips nothing until a timer of the page has run, and never where none does', () => {
    const own = createSecureSignal(
      () => {},
      () => Date.now(),
    );
    own.sent();
    expect(own.skip()).toBe(false);
    vi.advanceTimersByTime(0);
    expect(own.skip()).toBe(true);
    own.pulled();
    for (const timer of [
      () => 7, // takes the callback and never runs it
      () => {
        throw new Error('no timers');
      },
    ]) {
      vi.stubGlobal('setTimeout', timer);
      const dead = createSecureSignal(
        () => {},
        () => Date.now(),
      );
      dead.sent();
      expect(dead.skip()).toBe(false);
    }
  });

  it('skips nothing before a signal was sent', () => {
    expect(signal.skip()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('skips while a signal is out, and not from the end of its lifetime on', () => {
    signal.sent();
    vi.advanceTimersByTime(L - 1);
    expect(signal.skip()).toBe(true);
    signal.sent();
    vi.setSystemTime(Date.now() + L); // by the clock alone: no timer runs
    expect(signal.skip()).toBe(false);
  });

  it('sends when the clock went back', () => {
    signal.sent();
    vi.setSystemTime(9_000);
    expect(signal.skip()).toBe(false);
  });

  it('has no timer when nothing was skipped', () => {
    signal.sent();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(resends).toEqual([]);
  });

  it('after a skip and no pull, signals at 1, 3 and 7 lifetimes from the signal, then stops', () => {
    signal.sent();
    vi.advanceTimersByTime(100);
    expect(signal.skip()).toBe(true);
    expect(signal.skip()).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(resends).toEqual([L, 3 * L, 7 * L]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the mark when the re-signals stop, so the next change signals and starts a new round', () => {
    let calls = 0;
    const own: SecureSignal = createSecureSignal(
      () => {
        calls += 1;
        own.sent(); // as a real re-signal does
      },
      () => Date.now(),
    );
    vi.advanceTimersByTime(0);
    own.sent();
    own.skip();
    vi.advanceTimersByTime(7 * L);
    expect(calls).toBe(3);
    expect(own.skip()).toBe(false); // at once, with the last re-signal just sent
    own.sent();
    expect(own.skip()).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(calls).toBe(6);
  });

  it('a pull ends both re-signals and the mark', () => {
    signal.sent();
    expect(signal.skip()).toBe(true);
    signal.pulled();
    expect(signal.skip()).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(resends).toEqual([]);
  });

  it('a pull between two re-signals ends the rest', () => {
    signal.sent();
    signal.skip();
    vi.advanceTimersByTime(L);
    signal.pulled();
    vi.advanceTimersByTime(60_000);
    expect(resends).toEqual([L]);
  });

  it('clear() lets the next change through but keeps the pending re-signal', () => {
    signal.sent();
    signal.skip();
    signal.clear();
    expect(signal.skip()).toBe(false);
    vi.advanceTimersByTime(L);
    expect(resends).toEqual([L]);
  });

  it('a skip after a newer signal starts the round again from that signal', () => {
    signal.sent();
    signal.skip();
    vi.advanceTimersByTime(L); // first re-signal; the second is pending
    signal.sent();
    vi.advanceTimersByTime(10);
    expect(signal.skip()).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(resends).toEqual([L, 2 * L, 4 * L, 8 * L]);
  });

  it('skips nothing while it is re-signalling', () => {
    const skipped: boolean[] = [];
    const own: SecureSignal = createSecureSignal(
      () => {
        own.sent();
        skipped.push(own.skip());
      },
      () => Date.now(),
    );
    vi.advanceTimersByTime(0);
    own.sent();
    own.skip();
    vi.advanceTimersByTime(60_000);
    expect(skipped).toEqual([false, false, false]);
  });

  it('a pull from inside a re-signal ends the second one', () => {
    let calls = 0;
    const own: SecureSignal = createSecureSignal(
      () => {
        calls += 1;
        own.pulled();
      },
      () => Date.now(),
    );
    vi.advanceTimersByTime(0);
    own.sent();
    own.skip();
    vi.advanceTimersByTime(60_000);
    expect(calls).toBe(1);
  });

  it('a throwing re-signal does not leave it unable to skip', () => {
    const own = createSecureSignal(
      () => {
        throw new Error('sink');
      },
      () => Date.now(),
    );
    vi.advanceTimersByTime(0);
    own.sent();
    own.skip();
    expect(() => vi.advanceTimersByTime(L)).toThrow('sink');
    own.sent();
    expect(own.skip()).toBe(true);
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('no timers');
      },
    ],
    ['takes nothing', () => undefined],
  ])('skips nothing when setTimeout %s', (_, timer) => {
    vi.stubGlobal('setTimeout', timer);
    signal.sent();
    expect(signal.skip()).toBe(false);
    expect(signal.skip()).toBe(false);
  });

  it('a throwing clearTimeout changes nothing', () => {
    signal.sent();
    signal.skip();
    vi.stubGlobal('clearTimeout', () => {
      throw new Error('no');
    });
    expect(() => signal.pulled()).not.toThrow();
    expect(signal.skip()).toBe(false);
  });

  it('skips nothing without a clock', () => {
    let broken = true;
    const own = createSecureSignal(
      () => {},
      () => {
        if (broken) throw new Error('no clock');
        return Date.now();
      },
    );
    vi.advanceTimersByTime(0);
    own.sent();
    expect(own.skip()).toBe(false);
    broken = false;
    own.sent();
    broken = true;
    expect(own.skip()).toBe(false);
  });

  it('judges the mark by the clock pinned at load, not by one the page froze afterwards', async () => {
    const real = Date.now;
    let time = 1_000;
    try {
      vi.resetModules();
      Date.now = () => time;
      const fresh = await import('./secure-signal');
      Date.now = () => 1_000; // frozen, as fake timers leave it
      const own = fresh.createSecureSignal(() => {});
      vi.advanceTimersByTime(0);
      own.sent();
      expect(own.skip()).toBe(true);
      time += L;
      expect(own.skip()).toBe(false);
      own.pulled();
    } finally {
      Date.now = real;
    }
  });

  it('with a clock that stands still, a newer signal still restarts the round', () => {
    const own = createSecureSignal(
      () => resends.push(Date.now() - 10_000),
      () => 0,
    );
    vi.advanceTimersByTime(0);
    own.sent();
    own.skip();
    vi.advanceTimersByTime(L); // the second re-signal is pending
    own.sent();
    own.skip();
    vi.advanceTimersByTime(L);
    expect(resends).toEqual([L, 2 * L]);
    own.pulled();
  });

  it('a re-signal whose timer could not be cancelled does nothing after a pull', () => {
    vi.stubGlobal('clearTimeout', () => {});
    signal.sent();
    signal.skip();
    signal.pulled();
    vi.advanceTimersByTime(60_000);
    expect(resends).toEqual([]);
  });
});
