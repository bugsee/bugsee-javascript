import { afterEach, describe, expect, it, vi } from 'vitest';
import { deferredWrites, type RunBudget } from './deferred-writes';

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A queue over a scheduler and a clock the test drives. Every write costs `cost` ms. */
function queue({ cost = 0, clock = true }: { cost?: number; clock?: boolean } = {}) {
  let time = 100;
  const planned: Array<(budget?: RunBudget) => void> = [];
  const runs: number[][] = [];
  const errors: unknown[] = [];
  const defer = deferredWrites(
    (run) => {
      planned.push(run);
      return () => {};
    },
    (error) => errors.push(error),
    ...(clock ? [() => time] : []),
  );
  const deferral = defer<number>((next) => {
    const taken: number[] = [];
    for (let item = next(); item !== undefined; item = next()) {
      taken.push(item);
      time += cost;
    }
    runs.push(taken);
  });
  deferral.add(Array.from({ length: 20 }, (_, i) => i));
  const run = (budget?: RunBudget): number => {
    (planned.shift() as (budget?: RunBudget) => void)(budget);
    return (runs.at(-1) as number[]).length;
  };
  /** An idle deadline with `left` ms at the start, spent by the writes. */
  const idle = (left: number): RunBudget => {
    const start = time;
    return { didTimeout: false, timeRemaining: () => left - (time - start) };
  };
  return { deferral, run, idle, runs, planned, errors };
}

describe('deferredWrites: how much one run writes', () => {
  it('writes while less than 5 ms of the run are used', () => {
    expect(queue({ cost: 2 }).run()).toBe(3); // 0, 2 and 4 ms used when each starts
    expect(queue({ cost: 2.5 }).run()).toBe(2); // 5 ms used is enough
  });

  it('writes one resource, however long it takes', () => {
    expect(queue({ cost: 30 }).run()).toBe(1);
  });

  it('writes no more than 8 in a run', () => {
    expect(queue().run()).toBe(8);
  });

  it('stops when the idle period has 3 ms or less left', () => {
    const q = queue({ cost: 1 });
    expect(q.run(q.idle(5))).toBe(2); // 4 ms left before the second, 3 ms before the third
    expect(q.run(q.idle(3))).toBe(1); // the first is written whatever is left
  });

  it('writes one per run when the idle callback fired on its timeout', () => {
    const q = queue();
    expect(q.run({ didTimeout: true, timeRemaining: () => 50 })).toBe(1);
  });

  it('writes everything when the run is the last one there may be (a hidden document)', () => {
    const q = queue({ cost: 3 });
    expect(q.run({ all: true })).toBe(20);
  });

  it('keeps the order across runs and plans a run while anything waits', () => {
    const q = queue({ cost: 2 });
    while (q.planned.length > 0) q.run();
    expect(q.runs.flat()).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(q.runs.map((r) => r.length)).toEqual([3, 3, 3, 3, 3, 3, 2]);
  });

  it('flush() writes everything that waits, whatever it takes', () => {
    const q = queue({ cost: 30 });
    q.deferral.flush();
    expect(q.runs).toEqual([Array.from({ length: 20 }, (_, i) => i)]);
  });

  it('a page’s deadline that throws ends the run after the first', () => {
    const q = queue();
    const budget: RunBudget = {
      timeRemaining: () => {
        throw new Error('replaced');
      },
    };
    expect(q.run(budget)).toBe(1);
    expect(q.planned).toHaveLength(1); // and the rest still waits for a run
  });

  it('reads `performance.now` for the 5 ms by default', () => {
    let now = 0;
    vi.stubGlobal('performance', {
      now: () => {
        now += 4;
        return now;
      },
    });
    expect(queue({ clock: false }).run()).toBe(2);
  });

  it('writes one per run where the clock cannot be read', () => {
    vi.stubGlobal('performance', undefined);
    expect(queue({ clock: false }).run()).toBe(1);
  });

  it.each([
    'all',
    'didTimeout',
  ])('a deadline whose `%s` throws ends the run after the first', (name) => {
    const q = queue();
    const budget = Object.defineProperty({}, name, {
      get: () => {
        throw new Error('replaced');
      },
    }) as RunBudget;
    expect(q.run(budget)).toBe(1);
    expect(q.planned).toHaveLength(1);
  });

  it('writes everything in one batch, without recursing, where the scheduler calls back at once', () => {
    const runs: number[] = [];
    let depth = 0;
    let deepest = 0;
    const defer = deferredWrites((run) => {
      depth += 1;
      deepest = Math.max(deepest, depth);
      run({ didTimeout: true });
      depth -= 1;
      return () => {};
    });
    defer<number>((next) => {
      let n = 0;
      while (next() !== undefined) n += 1;
      runs.push(n);
    }).add(Array.from({ length: 500 }, (_, i) => i));
    expect(runs).toEqual([500]);
    expect(deepest).toBe(1);
  });
});
