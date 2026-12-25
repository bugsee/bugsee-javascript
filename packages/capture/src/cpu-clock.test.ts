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
    const c0 = defaultCpuClock();
    const m0 = cpuNowMs();
    let sink = 0;
    for (let i = 0; i < 3_000_000; i++) sink += i % 7; // CPU work on this thread
    expect(sink).toBeGreaterThan(0);
    const m1 = cpuNowMs();
    expect(m0).toBeGreaterThanOrEqual(c0 / 1000);
    expect(m1).toBeGreaterThan(m0);
    expect(m1 - m0).toBeLessThan(60_000); // milliseconds, not microseconds: 3M iterations is nowhere near a minute of CPU
  });

  it('the default clock ignores CPU burned by a sibling worker thread of the SAME process', async () => {
    // The in-process load a worker_threads pool produces: the process-wide figure reads the sibling's burn, this thread's must not.
    const wt = (await import(/* @vite-ignore */ ['node', 'worker_threads'].join(':'))) as {
      Worker: new (
        code: string,
        options: { eval: true },
      ) => {
        terminate(): Promise<number>;
        once(event: string, listener: () => void): void;
      };
    };
    const burner = new wt.Worker('const t=Date.now();while(Date.now()-t<2500){}', { eval: true });
    const host = globalThis as unknown as {
      process: { cpuUsage(): { user: number; system: number } };
    };
    const processCpu = () => {
      const { user, system } = host.process.cpuUsage();
      return user + system;
    };
    await new Promise((resolve) => burner.once('online', () => resolve(undefined))); // the worker is running its script: it is burning from here on
    const p0 = processCpu();
    const c0 = defaultCpuClock();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    const threadDelta = defaultCpuClock() - c0;
    const processDelta = processCpu() - p0;
    await burner.terminate();
    expect(processDelta, 'the sibling really burned CPU into the process total').toBeGreaterThan(
      40_000,
    );
    expect(threadDelta).toBeLessThan(processDelta / 2);
  });
});
