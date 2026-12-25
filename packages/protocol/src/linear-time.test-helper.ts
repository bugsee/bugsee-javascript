import { MathCeil, MathFloor, MathMax, MathMin, MathRound } from '@bugsee/util';
import { expect } from 'vitest';

/**
 * The shared complexity guard for this package's hostile-input tests, and its own tests.
 *
 * TEST-ONLY, despite living in `src/`: nothing exports it from `index.ts`, so it never reaches the
 * published entry graph. It is NOT named `*.test.ts` on purpose — that would make vitest collect it
 * as a suite, and every file importing it would re-run its tests. The trade is that the coverage gate
 * counts it as ordinary source, which is the safer direction: `linear-time.test.ts` covers it fully
 * rather than the gate being widened to let a whole filename pattern escape.
 *
 * It was duplicated verbatim in `pairs.test.ts` and `sanitize.test.ts` before. Two copies of a
 * measurement rule drift, and only one of them ever gets fixed.
 *
 * WHAT IT ASSERTS: a RATIO, never a wall-clock budget. Both measurements are taken on the same
 * machine, in the same process, under the same instrumentation, so however slow that machine is
 * divides out.
 */

/**
 * The size gap between the two measurements. Linear work costs about this much more at the large
 * size; quadratic work costs about the SQUARE of it.
 *
 * ⚠️ 16x RATHER THAN THE 4x THIS STARTED WITH, and the reason is measured rather than chosen. At 4x
 * the two outcomes are 4 and 16 — a factor of four apart — and the CI runner inflates a real
 * string-scanning ratio by about 2.1x even with batched samples (it read 8.56 and 8.77 for work that
 * measures 4.07 on an idle machine). Half the available separation went to noise and the guard
 * failed on healthy code twice.
 *
 * At 16x the outcomes are 16 and 256 — a factor of SIXTEEN apart — so the same 2.1x inflation moves
 * healthy work to ~34 and quadratic work to ~122, and the ceiling below sits between them with
 * comparable room on each side. The large size is unchanged, so a broken build costs no more to
 * detect than it did before; only the baseline moved down.
 */
const SIZE_SEPARATION = 16;

/**
 * The ceiling, expressed as a multiple of what the SAME MACHINE measures for work that is linear by
 * construction (see `referenceWork`). Healthy work lands near 1x that reference and quadratic
 * work near `SIZE_SEPARATION`x it, so 4 is the geometric middle with equal room on each side.
 *
 * It is a RELATIVE budget because an absolute one is not portable, and that cost two red builds. A
 * fixed ceiling of 64 was calibrated on one machine; the CI runner measured healthy XML work at 65.8
 * and 65.3 — twice, once under load and once idle, so it was not noise — while the same work reads
 * ~15 here. Duration-matching the two samples was tried first and did not move it, which rules out
 * unequal exposure to scheduling noise and leaves the large side being genuinely disproportionate on
 * that hardware (a 200 KB input falls out of a cache that a 12.5 KB one sits inside). A reference
 * measured in the same run, at the same two sizes, with the same memory shape, absorbs exactly that.
 */
export const LINEAR_TOLERANCE = 4;

/**
 * The time budget for a test that calls {@link expectLinearIn} — a HANG guard, not a performance
 * assertion, so it is sized from what the measurement genuinely costs and never tuned to pass.
 *
 * Each call measures TWO workloads at two sizes over several rounds: the subject, and the control it
 * is judged against (the same work on benign input, or a reference scan). The slowest caller, the
 * three-shape XML guard, measures a few seconds on a developer machine.
 *
 * On 2026-09-23 it took 32.9 s on the CI runner and failed. That is NOT the runner's speed — idle, it
 * is at least as fast as a developer machine (this guard ran in 618 ms there on 2026-09-22, and
 * the development notes record the old "runner is 7–18× slower" note as obsolete). Nor is it a
 * race: the work is CPU-bound with nothing to lose a race against. It is CONTENTION — the runner is
 * one machine shared by several repositories' jobs — and contention has no fixed ceiling, so the only
 * honest budget is a generous multiple of the real cost, which still stops a measurement that has
 * genuinely hung.
 */
export const LINEARITY_TEST_TIMEOUT_MS = 180_000;

type ClockGlobals = {
  process?: {
    threadCpuUsage?: () => { user: number; system: number };
    cpuUsage?: () => { user: number; system: number };
  };
  performance?: { now(): number };
};

/**
 * Picks the clock every measurement here is taken on: this THREAD'S CPU TIME (falling back to the process's), in milliseconds, where
 * the runtime exposes it, and the wall clock only where it does not.
 *
 * ⚠️ CPU TIME, NOT WALL TIME — the change that made the guard survive a loaded machine. Wall time
 * charges the work for every moment the scheduler gave the core to someone else, and on a machine with
 * a load average of 15 (a parallel coverage run, three other repositories' jobs) that is most of the
 * moments: one preempted sample inflates its side of a ratio by whatever the preemption cost, and no
 * amount of interleaving makes two samples get preempted equally. CPU time only advances while this
 * thread is actually running, so preemption — the dominant noise under load — does not reach it at
 * all. What it cannot remove (a slower core, a colder cache) is what the reference, measured in the
 * same rounds, divides out.
 *
 * It is THIS THREAD's CPU time (`process.threadCpuUsage`, Node >= 22.19 / 23.9) rather than the process-wide `cpuUsage` (#788): under
 * a worker_threads pool the neighbouring test files run as sibling threads of the SAME process and their CPU accrues into the
 * process total (a blocked-for-300-ms test read 288 ms of CPU). Where the runtime lacks it, the process-wide figure is the
 * fallback (vitest's default forks pool keeps that to this file's own work). Taken from an injected globals object so every branch (thread CPU, process CPU, wall clock) is testable; this tier
 * compiles with neither the DOM nor the Node libs, hence the structural type rather than `process`.
 */
export const clockFrom = (globals: ClockGlobals): (() => number) => {
  // THIS THREAD's CPU time first (#788), the process-wide figure second. `cpuUsage` also counts every sibling worker thread of the
  // process, and a worker_threads pool runs the other test files exactly there. Both are called as methods of `process`.
  const proc = globals.process;
  const cpuUsage =
    typeof proc?.threadCpuUsage === 'function'
      ? () => (proc.threadCpuUsage as () => { user: number; system: number })()
      : typeof proc?.cpuUsage === 'function'
        ? () => (proc.cpuUsage as () => { user: number; system: number })()
        : undefined;
  if (cpuUsage !== undefined) {
    return () => {
      const { user, system } = cpuUsage();
      return (user + system) / 1000; // microseconds → milliseconds
    };
  }
  const performance = globals.performance as { now(): number };
  return () => performance.now();
};

const now = clockFrom(globalThis as unknown as ClockGlobals);

/** The clock {@link measure} and the guard use (CPU time where available — see {@link clockFrom}). */
export const defaultClock = now;

/**
 * One measurement, in milliseconds, on {@link defaultClock}.
 *
 * Exported for the guards that legitimately want an ABSOLUTE comparison rather than a ratio: the
 * `end`-overshoot test, whose baseline is a 14-character scan that no clock can resolve, and whose
 * defect costs 301 ms against ~0. When the gap is six orders of magnitude an absolute budget
 * separates the two cleanly; it is only the 4x-versus-16x distinction that needs a ratio.
 */
export const measure = (fn: () => void, clock: () => number = now): number => {
  const started = clock();
  fn();
  return clock() - started;
};

/**
 * How many interleaved rounds each workload is measured over. The BEST of each is kept — see
 * {@link measurePairs}. Five rather than three: under load every extra round is another chance for
 * each side to land one uncontaminated reading, and that is the reading the minimum keeps.
 */
const ROUNDS = 5;

/**
 * How long ONE measurement must run before it is trusted, in milliseconds.
 *
 * ⚠️ THIS IS THE LOAD-BEARING NUMBER, and the reason is specific to the runner. A single 400 K scan
 * takes well under a millisecond, and macOS moves a CI runner's low-QoS threads between performance
 * and efficiency cores, which differ by roughly 3x. A sub-millisecond sample lands entirely on
 * whichever core it happened to get, so the ratio measures the SCHEDULER. Proof: a bare integer loop
 * — no allocation, no strings, linear by construction — measured 8.31x for a 4x input on that
 * machine, and failed a ceiling of 8.
 *
 * Repeating the work until the batch reaches this long makes a mid-batch migration a fraction of the
 * sample rather than the whole of it.
 */
const MIN_SAMPLE_MS = 25;

/**
 * The ceiling on a MATCHED small-side batch (see `measurePairs`).
 *
 * The small side is batched to last as long as one large call, but a large call can run for seconds
 * under coverage on the runner (1.6 s measured), and matching that in full across every round and
 * several shapes would push a guard past its timeout. A second still spans the scheduler's core
 * moves, which is the noise being matched.
 */
const MATCHED_SAMPLE_CAP_MS = 1_000;

/**
 * Refuse to spin forever if the work never accumulates time. A real clock always advances, so this
 * only fires for a stopped one — but without it, `MIN_SAMPLE_MS / 0` is Infinity and the inner loop
 * becomes an unbreakable spin. `clock` is injectable purely so that case can be tested rather than
 * asserted about in a comment.
 */
const MAX_SCALE_STEPS = 40;

/**
 * And a ceiling on the batch itself. Scaling alone is not enough: eightfold growth reaches ~10^36
 * iterations well before step 40, so the INNER loop spins forever and the escape above never runs.
 * A stopped clock hits this cap instead and fails in about a tenth of a second. Sized far above what
 * genuinely cheap work needs — a no-op batch this long already runs for ~100 ms, four times the
 * sample floor. Injectable (`timePerCall`'s last parameter) because the stopped-clock test must reach
 * it: 10^8 iterations is a tenth of a second bare but tens of seconds under V8 coverage on a hosted
 * runner, so that test passes a small cap instead of paying for the real one.
 */
const MAX_ITERATIONS = 1e8;

/**
 * The cost of ONE call to `fn`, in milliseconds, measured over a batch long enough to be resistant
 * to scheduling noise.
 *
 * Work that already exceeds the floor in a single call — which is every BROKEN case this guards
 * against — runs exactly once, so a quadratic defect does not multiply into a timeout.
 */
export const timePerCall = (
  fn: () => void,
  clock: () => number = now,
  minSampleMs: number = MIN_SAMPLE_MS,
  maxIterations: number = MAX_ITERATIONS,
): number => {
  let iterations = 1;
  for (let step = 0; step < MAX_SCALE_STEPS; step += 1) {
    const started = clock();
    for (let i = 0; i < iterations; i += 1) {
      fn();
    }
    const elapsed = clock() - started;
    if (elapsed >= minSampleMs) {
      return elapsed / iterations;
    }
    // Scale toward the floor, but always advance: a zero reading would otherwise multiply by zero.
    if (iterations >= maxIterations) {
      break;
    }
    iterations = MathMin(
      maxIterations,
      elapsed > 0
        ? MathMax(iterations + 1, MathCeil(iterations * (minSampleMs / elapsed)))
        : iterations * 8,
    );
  }
  throw new Error(
    `work never accumulated ${minSampleMs} ms of runtime — it may have been optimized away`,
  );
};

/** Two sizes of one workload: what {@link measurePairs} times, side by side. */
export type SizedWork = { small: () => void; large: () => void };

/**
 * Measure EVERY workload's two sizes over `ROUNDS` rounds, interleaved, and keep the best of each.
 *
 * ⚠️ ALL THE WORKLOADS SHARE THE SAME ROUNDS. This is what the guard got wrong before: the subject was
 * measured in one block and the reference it is judged against in another — the reference, worse, ONCE
 * per size per worker, then cached — so a reference taken in a quiet moment (6.3x on a loaded machine)
 * was applied to subjects measured in a noisy one, and the verdict read that difference as growth.
 * Healthy route sanitization failed at 4.19, 5.50, 6.43 and once 12.43 against a ceiling of 4. The
 * majority-of-three vote could not cancel it: the skew was in the cached denominator, so all three
 * attempts carried it. Measured in the same rounds, the subject and its control see the same conditions
 * — whatever the machine does to one it does to the other in the same second.
 *
 * DURATION-MATCHED: each round times a workload's large side first, then batches its small side until it
 * has run about as long as ONE large call (never less than `MIN_SAMPLE_MS`, never more than
 * `MATCHED_SAMPLE_CAP_MS`). Before this, a large sample that was a single 1.6 s call on the CI runner
 * straddled the scheduler moving the thread between performance and efficiency cores, while the 25 ms
 * small batch usually did not — so the noise inflated ONLY the large side. Equal-length samples see the
 * same noise.
 *
 * The minimum is kept because noise only ever ADDS time, so the cheapest reading is the least
 * contaminated estimate of the work itself.
 */
export const measurePairs = (
  workloads: readonly SizedWork[],
  clock: () => number = now,
): Array<{ small: number; large: number }> => {
  const best = workloads.map(() => ({
    small: Number.POSITIVE_INFINITY,
    large: Number.POSITIVE_INFINITY,
  }));
  for (let round = 0; round < ROUNDS; round += 1) {
    workloads.forEach((work, index) => {
      const slot = best[index] as { small: number; large: number };
      // Per-call cost of the large side; when it already exceeds the floor it ran ONCE, so this is also
      // how long that single sample lasted.
      const largeCost = timePerCall(work.large, clock);
      slot.large = MathMin(slot.large, largeCost);
      const matched = MathMin(MATCHED_SAMPLE_CAP_MS, MathMax(MIN_SAMPLE_MS, largeCost));
      slot.small = MathMin(slot.small, timePerCall(work.small, clock, matched));
    });
  }
  return best;
};

/** {@link measurePairs} for a single workload. */
export const measurePair = (
  small: () => void,
  large: () => void,
  clock: () => number = now,
): { small: number; large: number } =>
  measurePairs([{ small, large }], clock)[0] as { small: number; large: number };

/**
 * Work that is LINEAR BY CONSTRUCTION — one pass over a string of the given length — the control for a
 * subject that has no benign input of its own.
 *
 * It is deliberately STRING-SHAPED rather than a pure arithmetic loop. What makes a machine read a
 * healthy subject as superlinear is the large input falling out of a cache the small one fits in, and
 * a reference that touches no memory would not feel that and so would not correct for it. Every
 * subject this calibrates scans a body, so the reference scans one too.
 */
const referenceWork = (input: string): void => {
  let hits = 0;
  for (let i = 0; i < input.length; i += 1) {
    // `0x61` is the character the input is built from, so the body runs on EVERY iteration: the
    // reference must pay a per-character cost, not just walk the string. Counting something absent
    // would let the branch predictor skip the work the subjects actually do.
    if (input.charCodeAt(i) === 0x61) {
      hits += 1;
    }
  }
  // Consumed so the loop cannot be optimized away, the same guard the subjects' own `burn` uses.
  /* v8 ignore next 3 -- unreachable by construction: `hits` counts matches, so it is never negative.
     The comparison exists only to make the loop's result observable to the optimizer. */
  if (hits === -1) {
    throw new Error('unreachable — keeps the reference scan from being optimized away');
  }
};

/**
 * How much MORE than linear the subject grew, in multiples of what linear growth actually measures on
 * this machine. 1 means "grew exactly like known-linear work"; `SIZE_SEPARATION` means quadratic.
 *
 * Extracted so the arithmetic that decides the verdict can be checked against real readings without
 * needing the machine that produced them — the CI runner reads 65x for work this machine reads at 15x,
 * and neither number can be conjured locally.
 */
export const linearityVerdict = (observed: number, reference: number): number =>
  observed / reference;

/**
 * Up to three measurements decide each guard, by MAJORITY. Scheduler/contention noise is independent per
 * attempt, and it cuts both ways: a CI runner read a healthy subject at 8.7 against a ceiling of 4, and a
 * loaded local machine read a quadratic one under 4 once. A genuinely super-linear subject is
 * `SIZE_SEPARATION`x the reference on EVERY attempt and a healthy one is near 1x on every attempt, so two
 * agreeing attempts settle it and a third is only run to break a split. The median verdict is reported.
 * Symmetric on purpose: it is never "retry until it passes", so it cannot launder a real regression.
 */
const MAX_ATTEMPTS = 3;

type Reading = { verdict: number; message: string };

/**
 * Runs `measure` up to {@link MAX_ATTEMPTS} times and returns the median reading. Split out so the
 * decision (early exit on two agreeing attempts, a third only to break a split) can be driven with a
 * scripted sequence instead of real timings.
 */
export const settleLinearity = (measure: () => Reading): Reading => {
  const results: Reading[] = [];
  const passed = (r: Reading): boolean => r.verdict < LINEAR_TOLERANCE;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    results.push(measure());
    if (attempt === 2 && passed(results[0] as Reading) === passed(results[1] as Reading)) {
      break; // the first two agree: no third measurement needed
    }
  }
  const sorted = [...results].sort((a, b) => a.verdict - b.verdict);
  return sorted[MathFloor((sorted.length - 1) / 2)] as Reading;
};

/**
 * What the guard can be run on instead of the real machine: a clock, and the known-linear reference
 * scan. Production callers pass neither. The guard's OWN tests pass both, so they run on a virtual clock
 * whose readings are fixed by construction — a test that decides whether the guard works must not
 * itself depend on how loaded the machine is (its self-tests failed 5 of 9 loaded coverage runs when
 * they burned real CPU and read it back).
 */
export type LinearityRig = {
  clock?: () => number;
  reference?: (input: string) => void;
};

export const expectLinearIn = <T>(
  prepare: (size: number) => T,
  work: (input: T) => void,
  size: number,
  benign?: (size: number) => T,
  rig: LinearityRig = {},
): void => {
  const median = settleLinearity(() =>
    measureLinearity(prepare, work, size, benign, rig.clock, rig.reference),
  );
  // EVERY number rides along in the message. This fails on machines that cannot be inspected, and
  // the verdict alone does not say whether the subject grew, the baseline shrank, or the machine
  // simply reads a 16x step as more than 16x for everything — which is the whole reason the ceiling
  // is relative. The reference reading is what separates those.
  expect(median.verdict, median.message).toBeLessThan(LINEAR_TOLERANCE);
};

/**
 * The control a subject is judged against, at the same two sizes: THE SAME `work` on `benign` input
 * when the caller has one, else the reference scan.
 *
 * The benign control is the best one available: same code path, same allocations, same regexes — only
 * the hostile shape differs, so whatever the machine does to this function it does to both sides. A
 * synthetic scan was tried first as the ONLY control and was wrong in a way worth recording: it read
 * 6.8x on the CI runner where it reads 14.2x here, because it only walks characters and never
 * allocates, so it could not feel what actually stretches the subject on a small container.
 */
export const controlFor = <T>(
  work: (input: T) => void,
  size: number,
  benign?: (size: number) => T,
  reference: (input: string) => void = referenceWork,
): SizedWork => {
  if (benign === undefined) {
    const small = 'a'.repeat(MathRound(size / SIZE_SEPARATION));
    const large = 'a'.repeat(MathRound(size));
    return { small: () => reference(small), large: () => reference(large) };
  }
  const small = benign(size / SIZE_SEPARATION);
  const large = benign(size);
  return { small: () => work(small), large: () => work(large) };
};

/**
 * ONE attempt: the subject and its control, measured in the same rounds. Exported, with an injectable
 * clock, so the property that fixed the load flake — the control shares the subject's rounds and is
 * never reused from an earlier attempt — is pinned with a scripted clock rather than with real timings.
 */
export const measureLinearity = <T>(
  prepare: (size: number) => T,
  work: (input: T) => void,
  size: number,
  benign?: (size: number) => T,
  clock: () => number = now,
  referenceScan: (input: string) => void = referenceWork,
): Reading => {
  // Warm up BELOW the baseline, purely to get the path JIT-compiled before the baseline is taken. An
  // unwarmed baseline is inflated, which makes the ceiling too generous and could mask a regression.
  work(prepare(size / (SIZE_SEPARATION * 4)));

  // Inputs are built OUTSIDE the timed region: preparing a large input costs more than a small one, and
  // charging that to the work would read a linear subject as super-linear.
  const smallInput = prepare(size / SIZE_SEPARATION);
  const largeInput = prepare(size);
  const [subject, control] = measurePairs(
    [
      { small: () => work(smallInput), large: () => work(largeInput) },
      controlFor(work, size, benign, referenceScan),
    ],
    clock,
  ) as [{ small: number; large: number }, { small: number; large: number }];

  // `timePerCall` guarantees every sample runs for at least MIN_SAMPLE_MS, so a per-call cost is always
  // positive and always meaningful.
  const observed = subject.large / subject.small;
  const reference = control.large / control.small;
  const verdict = linearityVerdict(observed, reference);

  return {
    verdict,
    message:
      `linearity: ${subject.small.toFixed(4)} ms at n/${SIZE_SEPARATION} vs ` +
      `${subject.large.toFixed(4)} ms at n = ${observed.toFixed(1)}x, against ` +
      `${reference.toFixed(1)}x for the control measured in the same rounds ` +
      `(quadratic would be ~${SIZE_SEPARATION}x the control)`,
  };
};
