/**
 * The CPU-time clock the linearity guards in this package measure on (#788). TEST-ONLY (nothing exports it from `index.ts`; not named
 * `*.test.ts` so vitest does not collect it as a suite) and the twin of `clockFrom` in `@bugsee/protocol`'s `linear-time.test-helper.ts`,
 * which is not exported either.
 *
 * Preference: THIS THREAD's CPU time (`process.threadCpuUsage`, Node >= 22.19 / 23.9), then the process-wide `process.cpuUsage`, then the
 * wall clock. The process-wide figure also counts every sibling worker thread of the process, and a worker_threads pool runs the other
 * test files exactly there, so a measurement would be inflated by neighbours. A busy machine does not inflate any CPU figure (a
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
