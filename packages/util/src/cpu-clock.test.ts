import { describe, expect, it } from 'vitest';
import { cpuClockFrom, cpuNowMs, defaultCpuClock } from './cpu-clock.test-helper';

describe('cpuClockFrom (#788): the clock the linearity guards measure on', () => {
  it("prefers this thread's CPU time over the process-wide figure, in microseconds", () => {
    let user = 1_000;
    const clock = cpuClockFrom({
      process: {
        threadCpuUsage: () => ({ user, system: 500 }),
        cpuUsage: () => ({ user: 9_000_000, system: 9_000_000 }), // present, must NOT be preferred
      },
      performance: { now: () => 99_999 },
    });
    expect(clock()).toBe(1_500);
    user += 2_000;
    expect(clock()).toBe(3_500);
  });

  it('falls back to the process-wide CPU time where the runtime has no per-thread figure', () => {
    const clock = cpuClockFrom({
      process: { threadCpuUsage: undefined, cpuUsage: () => ({ user: 2_000, system: 300 }) },
      performance: { now: () => 99_999 },
    });
    expect(clock()).toBe(2_300);
  });

  it('falls back to the wall clock, scaled from milliseconds to microseconds, with no process CPU time at all', () => {
    let t = 7;
    const performance = {
      now() {
        expect(this).toBe(performance); // a method call: a bare call would lose `this` on a real `performance`
        return t;
      },
    };
    const clock = cpuClockFrom({ performance });
    expect(clock()).toBe(7_000);
    t = 12.5;
    expect(clock()).toBe(12_500);
    expect(cpuClockFrom({ process: {}, performance })()).toBe(12_500);
  });

  it("cpuNowMs is the default CPU clock in milliseconds and advances with this thread's own work", () => {
    const m0 = cpuNowMs();
    const c0 = defaultCpuClock();
    let sink = 0;
    for (let i = 0; i < 30_000_000; i++) sink += i % 7; // CPU work on this thread
    expect(sink).toBeGreaterThan(0);
    const c1 = defaultCpuClock();
    const m1 = cpuNowMs();
    expect(m1).toBeGreaterThan(m0);
    // The same interval on the microsecond clock, 1000x: a missing or doubled `/ 1000` lands far outside this window (the interval measured here
    // brackets it, so it can only be a little longer; the slack covers the clock reads in between).
    const microseconds = c1 - c0;
    expect(microseconds).toBeGreaterThan(0);
    // In whole microseconds: the two sides are the same integers divided in a different order, so as floating-point ms they can differ by one ULP.
    expect(Math.round((m1 - m0) * 1000)).toBeGreaterThanOrEqual(microseconds); // the ms reads bracket the us reads on a monotonic clock
    expect(m1 - m0).toBeLessThanOrEqual((microseconds / 1000) * 1.25 + 5); // plus the cost of the clock reads in between
  });
});
