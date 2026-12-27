import { describe, expect, it } from 'vitest';
import {
  clockFrom,
  controlFor,
  defaultClock,
  expectLinearIn,
  LINEAR_TOLERANCE,
  LINEARITY_TEST_TIMEOUT_MS,
  linearityVerdict,
  measure,
  measureLinearity,
  measurePair,
  measurePairs,
  settleLinearity,
  timePerCall,
} from './linear-time.test-helper';

/**
 * Tests for the complexity guard itself.
 *
 * It decides whether other tests pass, so it gets the same scrutiny they do. Every workload below is
 * synthetic and its COST RATIO is fixed by construction, so these assert the same thing on any
 * machine at any speed — which is the whole property the guard is supposed to have and, for one
 * unhappy CI run, did not.
 */

/** Burn time proportional to `n`. The absolute rate is machine-dependent; the ratio is not. */
const burn = (n: number): void => {
  let sink = 0;
  for (let i = 0; i < n; i += 1) {
    sink += i % 7;
  }
  if (sink === -1) {
    throw new Error('unreachable — keeps the loop from being optimized away');
  }
};

describe('timePerCall', () => {
  it('reports the cost of ONE call, not of the batch it needed to measure it', () => {
    // Driven by an INJECTED clock, so the assertion is exact rather than approximate. Twice before
    // this test measured real work and compared wall-clock ratios: it read 16.7x for 4x work when the
    // small sample got a quiet moment, and later 1.886x — under the lower bound — when the large one
    // did. A guard against timing noise cannot itself be a timing measurement, and no amount of
    // interleaving fixes that; the property under test is arithmetic, not performance.
    //
    // Each call to `work` costs exactly `costPerCall` on this clock, whatever the batch.
    const fakeClock = (costPerCall: number) => {
      let elapsed = 0;
      return {
        clock: () => elapsed,
        work: () => {
          elapsed += costPerCall;
        },
      };
    };

    // The sample floor forces MANY repetitions for cheap work — 250 of them here — and the reported
    // number must still be the cost of one. Returning the batch time would read 25, not 0.1.
    const cheap = fakeClock(0.1);
    expect(timePerCall(cheap.work, cheap.clock, 25)).toBeCloseTo(0.1, 10);

    // Work that already exceeds the floor in one call runs exactly once, and is reported as itself.
    const expensive = fakeClock(40);
    expect(timePerCall(expensive.work, expensive.clock, 25)).toBeCloseTo(40, 10);

    // And the ratio the real guards depend on is exact: 4x the cost per call, 4x the reading, even
    // though the cheap side needed 250 repetitions to reach the floor and the dear side needed 63.
    const one = fakeClock(0.1);
    const four = fakeClock(0.4);
    expect(
      timePerCall(four.work, four.clock, 25) / timePerCall(one.work, one.clock, 25),
    ).toBeCloseTo(4, 10);
  });

  it('still measures REAL work, and reports something sane for it', () => {
    // The fake clock above pins the arithmetic; this pins that the helper is wired to a real clock at
    // all — a `timePerCall` that always returned 0, or the batch's start time, would satisfy every
    // assertion above. Deliberately one-sided and unbounded above: any ceiling here is a wall-clock
    // budget on a shared runner, which is what made this file flaky twice.
    const cost = timePerCall(() => burn(200_000));
    expect(cost).toBeGreaterThan(0);
    expect(Number.isFinite(cost)).toBe(true);
  });

  it('repeats cheap work rather than trusting a single unmeasurable reading', () => {
    // A single call here lasts nanoseconds — exactly the case that made a bare integer loop read
    // 8.31x for a 4x input on the CI runner, because the sample landed entirely on whichever core it
    // happened to get. It has to be batched, so the callback must run many times.
    let calls = 0;
    timePerCall(() => {
      calls += 1;
    });

    expect(calls).toBeGreaterThan(1_000);
  });

  it('calls work that is already slow enough exactly once', () => {
    // The broken cases this guard exists to catch are slow on their own. Repeating them would turn a
    // detected regression into a suite timeout, which reports as infrastructure rather than as a bug.
    let calls = 0;
    timePerCall(() => {
      calls += 1;
      // Busy on the SAME clock the helper measures with (CPU time). A wall-clock spin would accumulate
      // less CPU than its 30 ms on a loaded machine — the scheduler takes the core away mid-spin — and
      // then fall short of the floor and be called again, which is a test of the load, not the helper.
      const started = defaultClock();
      while (defaultClock() - started < 30) {
        // deliberately busy: one call alone exceeds the sample floor
      }
    });

    expect(calls).toBe(1);
  });

  it('keeps batching until the batch reaches the floor it is given', () => {
    // A virtual clock: each call costs exactly 1 ms, so the batch sizes are exact.
    let t = 0;
    let calls = 0;
    const work = (): void => {
      calls += 1;
      t += 1;
    };

    expect(timePerCall(work, () => t)).toBe(1);
    expect(calls).toBe(1 + 25); // the default 25 ms floor: a 1-call probe, then a 25-call batch

    calls = 0;
    expect(timePerCall(work, () => t, 100)).toBe(1);
    expect(calls).toBe(1 + 100);

    // A single call already past the DEFAULT floor but short of the given one is not trusted either.
    let slowCalls = 0;
    expect(
      timePerCall(
        () => {
          slowCalls += 1;
          t += 30;
        },
        () => t,
        100,
      ),
    ).toBe(30);
    expect(slowCalls).toBe(1 + 4);
  });

  it('escapes rather than spinning when the clock never advances', () => {
    // `MIN_SAMPLE_MS / 0` is Infinity, and `for (i = 0; i < Infinity; i += 1)` is an unbreakable
    // SYNCHRONOUS spin that no test timeout can interrupt. A stopped clock is the only way to reach
    // it, which is why the clock is injectable at all — so this is a test rather than a comment.
    let calls = 0;

    expect(() =>
      timePerCall(
        () => {
          calls += 1;
        },
        () => 0,
        // A small cap: the production one (10^8) takes tens of seconds under coverage on a hosted
        // runner. This still has to be reached by GROWING the batch, which is what is asserted below.
        undefined,
        100_000,
      ),
    ).toThrow(/never accumulated/);

    // And it must keep GROWING the batch while it tries. Without that the loop would give up after
    // 40 identical single-call attempts, and genuinely cheap work would never reach the floor.
    expect(calls).toBeGreaterThan(1_000);
    // ...and stop at the cap rather than overshooting it (1 + 8 + 64 + ... summed is under 2x the cap).
    expect(calls).toBeLessThan(300_000);
  });
});

describe('measurePair', () => {
  it('INTERLEAVES the two sizes rather than finishing one before starting the other', () => {
    // The property, not a preference. The version this replaced measured every small run and THEN
    // every large one, so a core migration between the two blocks shifted one group entire and the
    // ratio absorbed all of it. Alternating makes both sizes sample the same conditions.
    //
    // Only TRANSITIONS are recorded (#864): pushing a label on every call grew without bound, and on a runner whose CPU clock
    // reads zero for cheap work the batch scales to its 1e8 cap per sample, which overflowed the array (RangeError: Invalid array length).
    // A virtual clock (1 ms a call) keeps it deterministic and cheap as well.
    const order: string[] = [];
    let t = 0;
    const record = (label: string) => () => {
      t += 1;
      if (order[order.length - 1] !== label) {
        order.push(label);
      }
    };

    measurePair(record('small'), record('large'), () => t);

    // Segregated ordering puts every 'small' before every 'large'; interleaved cannot.
    expect(order.lastIndexOf('small')).toBeGreaterThan(order.indexOf('large'));
    // On the virtual clock every sample is exactly one large call then a matched small batch, so the order is EXACTLY alternating: this also
    // rejects the large-first block ordering (`['large','small']`), which the check above lets through.
    expect(order).toStrictEqual(
      Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? 'large' : 'small')),
    );
  });

  it('survives a COARSE clock (cheap work reads zero until a huge batch) with bounded memory in the recorder (#864)', () => {
    // The CI failure: a clock that reads 0 for a no-op makes `timePerCall` keep scaling x8 per step (towards the iteration cap) until the clock finally reads non-zero. The measured
    // functions here only count and record transitions, so nothing grows with the call count; the clock turns non-zero after a million calls.
    const order: string[] = [];
    let total = 0;
    const record = (label: string) => () => {
      total += 1;
      if (order[order.length - 1] !== label) {
        order.push(label);
      }
    };
    expect(() =>
      measurePair(record('small'), record('large'), () => Math.floor(total / 1e6) * 30),
    ).not.toThrow();
    expect(order.length).toBeLessThan(200); // transitions only: never one entry per call
    expect(total).toBeGreaterThan(1e6); // the coarse clock really did force huge batches
  });

  // THE CI FLAKE this answers: a large sample that is ONE long call (1.6 s on the runner) straddles the
  // scheduler moving the thread between performance and efficiency cores, while a 25 ms small batch
  // usually does not — so noise inflated only the large side (ratio 65.5 for work that measures ~16
  // locally). Batching the small side to last as long as one large call exposes both to the same noise.
  it('batches the SMALL side to last as long as one large call, so both see the same noise', () => {
    let t = 0;
    let smallCalls = 0;
    let largeCalls = 0;
    const result = measurePair(
      () => {
        smallCalls += 1;
        t += 1; // 1 ms a call
      },
      () => {
        largeCalls += 1;
        t += 200; // one call already exceeds the floor, so it runs once per round
      },
      () => t,
    );

    expect(result).toStrictEqual({ small: 1, large: 200 });
    expect(largeCalls).toBe(5);
    // Each of the five rounds: a 1-call probe, then a batch reaching 200 ms — not the 25 ms default floor.
    expect(smallCalls).toBe(5 * (1 + 200));
  });

  it('never matches BELOW the default floor when the large side is cheap', () => {
    let t = 0;
    let smallCalls = 0;
    measurePair(
      () => {
        smallCalls += 1;
        t += 1;
      },
      () => {
        t += 2; // cheap: batched to the 25 ms floor, a per-call cost of 2 ms
      },
      () => t,
    );

    expect(smallCalls).toBe(5 * (1 + 25));
  });

  it('caps that matched batch, so a very slow large call cannot stall the suite', () => {
    let t = 0;
    let smallCalls = 0;
    measurePair(
      () => {
        smallCalls += 1;
        t += 1;
      },
      () => {
        t += 5_000;
      },
      () => t,
    );

    expect(smallCalls).toBe(5 * (1 + 1_000));
  });

  it('keeps the CHEAPEST reading of each size, not the dearest', () => {
    // Noise only ever ADDS time, so the minimum is the least contaminated estimate of the work
    // itself. On a scripted clock the small side costs 1 ms a call in round 1 and 20 ms in every later
    // round (the small side's batch is its first calls, so the round boundary is exact): keeping the
    // worst would report 20 and inflate the baseline, which is how one slow round poisons the ratio.
    // Scripted rather than burned: this decides whether the guard works, so it must not depend on the
    // machine's load (the real-CPU version of it was one of the self-tests that flaked under load).
    let t = 0;
    let round = 0;
    const measured = measurePair(
      () => {
        t += round === 1 ? 1 : 20;
      },
      () => {
        round += 1; // the large side opens each round and runs once (100 ms is past the floor)
        t += 100;
      },
      () => t,
    );
    expect(measured).toStrictEqual({ small: 1, large: 100 });
  });
});

describe('clockFrom / defaultClock — CPU time, so preemption is not charged to the work', () => {
  it('reads the process CPU time (user + system), in milliseconds, where the runtime has it', () => {
    let user = 1_000;
    let system = 500;
    const clock = clockFrom({
      process: { cpuUsage: () => ({ user, system }) },
      performance: { now: () => 99_999 }, // present, and must NOT be preferred
    });
    expect(clock()).toBe(1.5);
    user += 2_000;
    system += 1_000;
    expect(clock()).toBe(4.5); // live, not a snapshot: µs → ms of BOTH user and system time
  });

  it("prefers THIS THREAD's CPU time over the process-wide figure where the runtime has it (#788)", () => {
    // `cpuUsage` is process-wide: under a worker_threads pool the OTHER test files run as sibling threads of the same
    // process and their CPU accrues into it, so a measurement is inflated by neighbours it has nothing to do with.
    let user = 1_000;
    let system = 500;
    const clock = clockFrom({
      process: {
        threadCpuUsage: () => ({ user, system }),
        cpuUsage: () => ({ user: 777_000, system: 777_000 }), // present, and must NOT be preferred
      },
      performance: { now: () => 99_999 },
    });
    expect(clock()).toBe(1.5);
    user += 2_000;
    system += 1_000;
    expect(clock()).toBe(4.5);
    // a `process` whose threadCpuUsage is not a function (an older Node) falls through to the process-wide one
    expect(
      clockFrom({
        process: { threadCpuUsage: undefined, cpuUsage: () => ({ user: 2_000, system: 0 }) },
      })(),
    ).toBe(2);
  });

  it('the default clock ignores CPU burned by a sibling worker thread of the SAME process (#788)', async () => {
    // The in-process load the pool actually produces: a sibling thread burns CPU while this thread is blocked. The
    // process-wide figure reads the sibling's burn; the default clock must not.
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
      return (user + system) / 1000;
    };
    await new Promise((resolve) => burner.once('online', () => resolve(undefined))); // the worker is running its script: it is burning from here on
    const p0 = processCpu();
    const blocked = measure(() => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    });
    const processDelta = processCpu() - p0;
    await burner.terminate();
    expect(processDelta, 'the sibling really burned CPU into the process total').toBeGreaterThan(
      40,
    );
    expect(blocked).toBeLessThan(processDelta / 2);
  });

  it('falls back to the wall clock where there is no process CPU time (a browser, an edge runtime)', () => {
    let t = 7;
    const performance = {
      now() {
        // called as a method: a bare-function call would lose `this` on a real `performance`
        expect(this).toBe(performance);
        return t;
      },
    };
    const clock = clockFrom({ performance });
    expect(clock()).toBe(7);
    t = 12;
    expect(clock()).toBe(12);
    // and a `process` without `cpuUsage` (a shim) is not mistaken for one that has it
    expect(clockFrom({ process: {}, performance })()).toBe(12);
  });

  it('the default clock does NOT advance while this thread is not running', () => {
    // The whole point of the switch: time spent BLOCKED (exactly what preemption on a loaded machine looks
    // like from inside the process) costs no CPU, so a measurement spanning it is not inflated. Judged
    // against the wall time of the SAME span, with a wide margin: the clock is THIS THREAD's CPU time, so
    // other threads' work (sibling workers, background compiler/GC threads) does not accrue; the margin only absorbs this thread's own
    // bookkeeping, which would need half of a 300 ms window to fail this. A wall clock in place of the CPU clock reads the whole span and fails it. One-sided on
    // purpose: no lower bound, because CPU time may legitimately read 0 for a blocked thread.
    const wallStart = Date.now();
    const blocked = measure(() => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    });
    const wall = Date.now() - wallStart;
    expect(wall).toBeGreaterThanOrEqual(290); // the wait really blocked (else the bound below is vacuous)
    expect(blocked).toBeLessThan(wall / 2);
  });

  it('measure() takes an injected clock and reports end minus start', () => {
    let t = 100;
    expect(
      measure(
        () => {
          t += 42;
        },
        () => t,
      ),
    ).toBe(42);
  });
});

describe('measurePairs', () => {
  it('measures EVERY workload in EVERY round — the subject and its control share the same moments', () => {
    // THE LOAD FLAKE this answers: the control was measured in a separate block (and for the reference,
    // once per worker, then cached), so a quiet control was set against a loaded subject. Sharing rounds
    // means each round visits each workload before the next round starts.
    const order: string[] = [];
    let t = 0;
    const step = (label: string) => () => {
      order.push(label);
      t += 100; // past the floor: each side runs once per round, so the order is exact
    };
    measurePairs(
      [
        { small: step('A.small'), large: step('A.large') },
        { small: step('B.small'), large: step('B.large') },
      ],
      () => t,
    );
    const round = ['A.large', 'A.small', 'B.large', 'B.small'];
    expect(order).toStrictEqual([...round, ...round, ...round, ...round, ...round]);
  });

  it('keeps the best of each side of each workload independently', () => {
    let t = 0;
    let round = -1;
    // workload A is dearest in round 1, workload B in round 5: a shared minimum would mix them up
    const costs = { a: [9, 3, 4, 5, 6], b: [2, 3, 4, 5, 90] };
    const out = measurePairs(
      [
        {
          large: () => {
            round += 1; // A.large opens each round (it runs once: one call is past the floor)
            t += 100 * (costs.a[round] as number);
          },
          small: () => {
            t += 10 * (costs.a[round] as number);
          },
        },
        {
          large: () => {
            t += 100 * (costs.b[round] as number);
          },
          small: () => {
            t += 10 * (costs.b[round] as number); // batched: every call of a batch costs the same
          },
        },
      ],
      () => t,
    );
    expect(out).toStrictEqual([
      { small: 30, large: 300 },
      { small: 20, large: 200 },
    ]);
  });
});

describe('controlFor', () => {
  it('runs THE SAME work on benign input at the two sizes, built once up front', () => {
    const built: number[] = [];
    const ran: string[] = [];
    const control = controlFor(
      (input: string) => {
        ran.push(input);
      },
      1_600,
      (n) => {
        built.push(n);
        return `benign:${n}`;
      },
    );
    expect(built).toStrictEqual([100, 1_600]); // n/16 and n, and nothing rebuilt per call
    control.small();
    control.large();
    control.large();
    expect(ran).toStrictEqual(['benign:100', 'benign:1600', 'benign:1600']);
    expect(built).toHaveLength(2);
  });

  it('without a benign input, runs the known-linear reference on n/16 and n — never the subject', () => {
    let subjectCalls = 0;
    const scanned: number[] = [];
    const control = controlFor(
      () => {
        subjectCalls += 1;
      },
      1_600,
      undefined,
      (input) => {
        scanned.push(input.length);
      },
    );
    control.small();
    control.large();
    expect(scanned).toStrictEqual([100, 1_600]);
    expect(subjectCalls).toBe(0);
  });

  it('the default reference is the built-in scan (it runs, and never calls the subject)', () => {
    let subjectCalls = 0;
    const control = controlFor(() => {
      subjectCalls += 1;
    }, 1_600);
    expect(() => {
      control.small();
      control.large();
    }).not.toThrow();
    expect(subjectCalls).toBe(0);
  });
});

describe('measureLinearity — one attempt, on a scripted clock', () => {
  it('runs the reference scan it is given (the real clock; sizes n/16 and n)', () => {
    const seen = new Set<number>();
    const reading = measureLinearity(
      (n) => 'a'.repeat(n),
      () => {},
      160_000,
      undefined,
      defaultClock,
      (input) => {
        seen.add(input.length);
        for (let i = 0; i < input.length; i += 1)
          if (input.charCodeAt(i) === -1) throw new Error('x');
      },
    );
    expect([...seen].sort((a, b) => a - b)).toStrictEqual([10_000, 160_000]);
    expect(Number.isFinite(reading.verdict)).toBe(true);
  });

  // Work whose cost on the virtual clock is fixed by construction: `n` units for linear input, n²/size
  // for the hostile shape. `penalty` multiplies the LARGE calls while it is on — what load does to a
  // machine: the big input falls out of cache, so the large side slows and the small side does not.
  const SIZE = 1_600;
  const harness = (penaltyFor: (largeCall: number) => number) => {
    let t = 0;
    let largeCalls = 0;
    const work = (input: { n: number; quadratic: boolean }): void => {
      const units = input.quadratic ? (input.n * input.n) / SIZE : input.n;
      const isLarge = input.n === SIZE;
      t += units * (isLarge ? penaltyFor(largeCalls) : 1);
      if (isLarge) {
        largeCalls += 1;
      }
    };
    return { work, clock: () => t };
  };
  const linear = (n: number) => ({ n, quadratic: false });
  const quadratic = (n: number) => ({ n, quadratic: true });

  it('a linear subject reads 1x and a quadratic one 16x on a quiet machine', () => {
    const quiet = harness(() => 1);
    expect(measureLinearity(linear, quiet.work, SIZE, linear, quiet.clock).verdict).toBeCloseTo(
      1,
      10,
    );
    expect(measureLinearity(quadratic, quiet.work, SIZE, linear, quiet.clock).verdict).toBeCloseTo(
      16,
      10,
    );
  });

  it('load that hits only the EARLY rounds cannot skew the verdict: both sides had the quiet ones', () => {
    // The first five large calls are 5x dearer. Measured in shared rounds that is rounds 1–2 (both
    // workloads) and round 3's subject; rounds 4–5 are quiet for both, so both minima are clean and a
    // linear subject reads exactly 1. Measured in separate blocks — the subject's five rounds and THEN
    // the control's — every subject sample is penalised and no control sample is: 5x, a false failure.
    const loadedEarly = harness((call) => (call < 5 ? 5 : 1));
    const reading = measureLinearity(linear, loadedEarly.work, SIZE, linear, loadedEarly.clock);
    expect(reading.verdict).toBeCloseTo(1, 10);
    expect(reading.message).toContain('= 16.0x, against 16.0x for the control');
  });

  it('a control is never carried over from an earlier, quieter attempt', () => {
    // Attempt 1 runs quiet; attempt 2 runs entirely under load. A control remembered from attempt 1
    // (the cached reference this replaced: 6.3x taken in a quiet moment, applied to every later
    // subject) would read attempt 2's loaded subject at 5x. Re-measured alongside it, it reads 1x.
    let loaded = false;
    const h = harness(() => (loaded ? 5 : 1));
    expect(measureLinearity(linear, h.work, SIZE, linear, h.clock).verdict).toBeCloseTo(1, 10);
    loaded = true;
    expect(measureLinearity(linear, h.work, SIZE, linear, h.clock).verdict).toBeCloseTo(1, 10);
  });

  it('a quadratic subject still reads 16x under that load — the guard did not go blind', () => {
    const loadedEarly = harness((call) => (call < 5 ? 5 : 1));
    expect(
      measureLinearity(quadratic, loadedEarly.work, SIZE, linear, loadedEarly.clock).verdict,
    ).toBeCloseTo(16, 10);
  });
});

// The guard end to end, on a VIRTUAL rig: a scripted clock, and work whose cost on it is fixed by
// construction (`linear(n)` costs n/1000 ms, `quadratic(n)` (n/1000)²/1000 ms, the reference scan
// length/1000 ms). These used to burn real CPU and read it back, and under three concurrent coverage
// runs they failed 5 of 9 times — a test that decides whether the guard works cannot itself be a timing
// measurement. The real clock's wiring is pinned separately (`clockFrom`/`defaultClock` above) and every
// production caller of the guard exercises it on real work.
describe('expectLinearIn', () => {
  const rig = () => {
    let t = 0;
    return {
      clock: () => t,
      reference: (input: string) => {
        t += input.length / 1000;
      },
      linear: (n: number) => {
        t += n / 1000;
      },
      quadratic: (n: number) => {
        t += ((n / 1000) * (n / 1000)) / 1000;
      },
      charge: (ms: number) => {
        t += ms;
      },
    };
  };

  it('accepts work that grows linearly with the input', () => {
    const r = rig();
    expect(() => expectLinearIn((n) => n, r.linear, 4_000_000, undefined, r)).not.toThrow();
  });

  it('REJECTS work that grows quadratically — the regression it exists to catch', () => {
    const r = rig();
    expect(() => expectLinearIn((n) => n, r.quadratic, 4_000_000, undefined, r)).toThrow(
      /= 256\.0x, against 16\.0x/,
    );
  });

  // The benign control is the same `work` on input that cannot reach the shape under suspicion. Two
  // ways to get it wrong are invisible on a machine where every reading agrees, so they are stated
  // here with a work function whose two paths differ BY CONSTRUCTION.
  //
  // `hostile` is quadratic, `benign` is linear, so a correct reading is 256 against 16 = 16x the
  // control, and the guard must refuse. Measuring the "control" on the hostile input instead would
  // read 256 against 256 = 1x and the guard would NEVER refuse anything — the failure mode that
  // matters, because it is silent.
  it('REJECTS quadratic work measured against its own benign control', () => {
    const r = rig();
    const work = (input: { n: number; hostile: boolean }): void => {
      (input.hostile ? r.quadratic : r.linear)(input.n);
    };
    expect(() =>
      expectLinearIn(
        (n) => ({ n, hostile: true }),
        work,
        4_000_000,
        (n) => ({ n, hostile: false }),
        r,
      ),
    ).toThrow(/= 256\.0x, against 16\.0x/);
  });

  it('accepts linear work against its own benign control', () => {
    const r = rig();
    const work = (input: { n: number; hostile: boolean }): void => {
      // Both paths linear: the hostile shape costs more per byte, but grows at the same rate — which
      // is exactly the case a guard must NOT refuse.
      r.linear(input.hostile ? input.n * 2 : input.n);
    };
    expect(() =>
      expectLinearIn(
        (n) => ({ n, hostile: true }),
        work,
        4_000_000,
        (n) => ({ n, hostile: false }),
        r,
      ),
    ).not.toThrow();
  });

  it('does NOT charge the work for the cost of preparing its input', () => {
    // The decisive case. `prepare` here is QUADRATIC while `work` is linear: measured separately the
    // ratio is 16x against a 16x reference and this passes; fold `prepare` into the measurement and the
    // large side gains 64 s against the small side's 0.25 s, and it fails. A build that costs more at
    // the large size is exactly what the real guards do — they allocate a string proportional to the
    // input.
    const r = rig();
    expect(() =>
      expectLinearIn(
        (n) => {
          r.charge(((n / 500) * (n / 500)) / 1000);
          return n;
        },
        r.linear,
        4_000_000,
        undefined,
        r,
      ),
    ).not.toThrow();
  });

  // The production wiring, on the REAL clock, given a wide margin: a linear scan judged against the same
  // scan reads ~1x and the ceiling is 4x. These pin the PLUMBING (which reference runs, at which sizes),
  // not sensitivity — the rigged tests above do that. On the real clock on purpose: a rig reference that
  // is dropped on the way falls back to the built-in scan, which on the VIRTUAL clock never accumulates
  // time and spins; here it just runs, and the recorded sizes say it was the wrong one.
  const scan = (input: string): void => {
    let hits = 0;
    for (let i = 0; i < input.length; i += 1) if (input.charCodeAt(i) === 0x61) hits += 1;
    if (hits === -1) throw new Error('unreachable');
  };

  it(
    'with no rig, measures on the real clock against the built-in reference (a linear scan passes)',
    () => {
      expect(() => expectLinearIn((n) => 'a'.repeat(n), scan, 400_000)).not.toThrow();
    },
    LINEARITY_TEST_TIMEOUT_MS,
  );

  it(
    'a rig reference alone is used, on the real clock, at n/16 and n',
    () => {
      const seen = new Set<number>();
      const reference = (input: string): void => {
        seen.add(input.length);
        scan(input);
      };
      expect(() =>
        expectLinearIn((n) => 'a'.repeat(n), scan, 400_000, undefined, { reference }),
      ).not.toThrow();
      expect([...seen].sort((a, b) => a - b)).toStrictEqual([25_000, 400_000]);
    },
    LINEARITY_TEST_TIMEOUT_MS,
  );
});

// The CI failure this exists to answer, stated in the numbers that produced it. It cannot be
// reproduced locally — the runner measured healthy XML work at 65.8x and 65.3x a 16x step, twice,
// once under load and once idle, while the same work reads ~15x here — so what is pinned is the
// ARITHMETIC that turns those readings into a verdict, not the machine.
//
// What this does NOT prove: that the reference tracks a given machine's inflation. Only that machine
// can show that. It proves that IF it tracks, a linear subject passes and a quadratic one does not.
describe('linearityVerdict', () => {
  it('passes the reading that a fixed ceiling of 64 failed', () => {
    // The runner's own numbers: subject 65.3x, and known-linear work measured alongside it at ~65x
    // because the machine, not the subject, is what inflates a 16x step.
    expect(linearityVerdict(65.3, 65)).toBeLessThan(LINEAR_TOLERANCE);
  });

  it('passes work that grew exactly like the reference, whatever the machine reads', () => {
    for (const reference of [15, 16, 65, 400]) {
      expect(linearityVerdict(reference, reference)).toBeLessThan(LINEAR_TOLERANCE);
    }
  });

  it('REJECTS quadratic growth on a fast machine and on an inflated one alike', () => {
    // Quadratic is SIZE_SEPARATION times the reference wherever the reference lands.
    expect(linearityVerdict(16 * 16, 16)).toBeGreaterThanOrEqual(LINEAR_TOLERANCE);
    expect(linearityVerdict(65 * 16, 65)).toBeGreaterThanOrEqual(LINEAR_TOLERANCE);
  });

  it('still catches a subject that grew several times faster than the reference', () => {
    // The point of the tolerance: 4x the reference is already past it, well below quadratic's 16x.
    expect(linearityVerdict(65 * 4, 65)).toBeGreaterThanOrEqual(LINEAR_TOLERANCE);
    expect(linearityVerdict(65 * 3.9, 65)).toBeLessThan(LINEAR_TOLERANCE);
  });
});

describe('settleLinearity', () => {
  const script = (verdicts: number[]) => {
    let calls = 0;
    const measure = () => {
      const verdict = verdicts[calls] as number;
      calls += 1;
      return { verdict, message: `v${verdict}` };
    };
    return { measure, calls: () => calls };
  };

  it('stops after two agreeing passes and accepts', () => {
    const s = script([1, 2, 99]);
    expect(settleLinearity(s.measure).verdict).toBeLessThan(LINEAR_TOLERANCE);
    expect(s.calls()).toBe(2);
  });

  it('stops after two agreeing failures and rejects', () => {
    const s = script([16, 15, 1]);
    expect(settleLinearity(s.measure).verdict).toBeGreaterThanOrEqual(LINEAR_TOLERANCE);
    expect(s.calls()).toBe(2);
  });

  it('breaks a pass/fail split with a third measurement: 2 fails vs 1 pass rejects', () => {
    const s = script([1, 16, 15]);
    expect(settleLinearity(s.measure).verdict).toBeGreaterThanOrEqual(LINEAR_TOLERANCE);
    expect(s.calls()).toBe(3);
  });

  it('breaks a fail/pass split with a third measurement: 2 passes vs 1 fail accepts', () => {
    const s = script([16, 1, 2]);
    expect(settleLinearity(s.measure).verdict).toBeLessThan(LINEAR_TOLERANCE);
    expect(s.calls()).toBe(3);
  });
});
