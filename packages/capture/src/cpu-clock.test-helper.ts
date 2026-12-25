/**
 * The CPU-time clock the linearity guards in this package measure on (#788). TEST-ONLY (nothing exports it from `index.ts`; not named
 * `*.test.ts` so vitest does not collect it as a suite) and the sibling of `clockFrom` in `@bugsee/protocol`'s `linear-time.test-helper.ts`
 * (not exported either; that one returns MILLISECONDS, this one microseconds).
 *
 * Preference: THIS THREAD's CPU time (`process.threadCpuUsage`, Node >= 22.19 / 23.9), then the process-wide `process.cpuUsage`, then the
 * wall clock. The process-wide figure also counts every sibling worker thread of the process. Vitest's default forks pool (what this repo uses) keeps
 * the other test files out of it, but a threads pool runs them exactly there, so there a measurement would be inflated by neighbours;
 * this is the defensive choice for that configuration (#788). A busy machine does not inflate any CPU figure (a
 * descheduled thread accrues none), which is what a wall-clock bound got wrong. Every branch returns MICROSECONDS.
 */
type Usage = { user: number; system: number };
type ClockGlobals = {
  process?: { threadCpuUsage?: () => Usage; cpuUsage?: () => Usage };
  performance?: { now(): number };
};

export const cpuClockFrom = (globals: ClockGlobals): (() => number) => {
  const proc = globals.process;
  const usage =
    typeof proc?.threadCpuUsage === 'function'
      ? () => (proc.threadCpuUsage as () => Usage)()
      : typeof proc?.cpuUsage === 'function'
        ? () => (proc.cpuUsage as () => Usage)()
        : undefined;
  if (usage !== undefined) {
    return () => {
      const { user, system } = usage();
      return user + system;
    };
  }
  const performance = globals.performance as { now(): number };
  return () => performance.now() * 1000;
};

export const defaultCpuClock = cpuClockFrom(globalThis as unknown as ClockGlobals);

/**
 * {@link defaultCpuClock} in MILLISECONDS, for the "is this fast enough / does it stay linear" bounds that used to read `Date.now()` (#795).
 * Same call shape (`const t0 = cpuNowMs(); ...; expect(cpuNowMs() - t0).toBeLessThan(N)`), but a loaded machine does not inflate it.
 */
export const cpuNowMs = (): number => defaultCpuClock() / 1000;
