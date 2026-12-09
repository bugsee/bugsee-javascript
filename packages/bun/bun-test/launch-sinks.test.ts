// Runs under the REAL Bun runtime (`bun test`, the package's `test:e2e`), not vitest: the defect it pins was an unhandled rejection on
// Bun 1.4.5. A launch that is IGNORED (a repeat launch, a missing token) built Bun's default trace producers before node decided, which
// rebinds the process-wide tracker to that launch's RAW `onError` and scheduler. A rejecting sink then escaped as an unhandled
// rejection from the live client's sampling, and a throwing one threw out of it.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { createMemoryCaptureStore, type Scheduler } from '@bugsee/core';
import { resetProcessTracker } from '@bugsee/node';
import { launch } from '../src/index';

type Tick = { cb: () => void; ms: number };
const recordingScheduler = () => {
  const ticks: Tick[] = [];
  const scheduler: Scheduler = {
    setInterval: (cb, ms) => {
      ticks.push({ cb, ms });
      return `h${ticks.length}`;
    },
    clearInterval: () => {},
  };
  return { ticks, scheduler };
};

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};
let dir = '';
const stops: Array<() => Promise<unknown>> = [];

beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
  dir = mkdtempSync(join(tmpdir(), 'bugsee-bun-sinks-'));
});

afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
  process.off('unhandledRejection', onUnhandled);
  resetProcessTracker();
  rmSync(dir, { recursive: true, force: true });
});

const options = (carrier: object, scheduler: Scheduler, onError: (error: unknown) => unknown) => ({
  carrier,
  scheduler,
  onError,
  dataDir: dir,
  endpoint: 'http://127.0.0.1:1',
  captureStore: createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY }),
  captureSystemTraces: true,
  captureNetwork: false,
  detectHangs: false,
  profiling: false,
  instrumentIncomingRequests: false,
});

/** Make every 1 s sampling poll fail (process.memoryUsage throws) and run the polls of every scheduler given. */
const failingPolls = (...ticks: Tick[][]): void => {
  const real = process.memoryUsage;
  process.memoryUsage = (() => {
    throw new Error('memoryUsage boom');
  }) as unknown as typeof process.memoryUsage;
  try {
    for (const list of ticks) for (const tick of list) if (tick.ms === 1000) tick.cb();
  } finally {
    process.memoryUsage = real;
  }
};
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
};

for (const [name, sink] of [
  ['rejects', (): Promise<never> => Promise.reject(new Error('sink rejected'))],
  [
    'throws',
    (): never => {
      throw new Error('sink threw');
    },
  ],
] as const) {
  test(`a sink that ${name}: the live client's poll errors reach it guarded, and a REPEAT launch with another sink changes nothing`, async () => {
    const carrier = {};
    const first = recordingScheduler();
    const seen: string[] = [];
    const client = launch('tok', {
      ...options(carrier, first.scheduler, (error) => {
        seen.push(String(error));
        return sink();
      }),
    });
    stops.push(() => client.stop());
    const ignoredCalls: string[] = [];
    const repeat = recordingScheduler();
    const again = launch('tok', {
      ...options(carrier, repeat.scheduler, (error) => {
        ignoredCalls.push(String(error));
        return sink();
      }),
    });
    expect(again).toBe(client); // ignored: the live client comes back
    expect(repeat.ticks).toEqual([]); // nothing of the ignored launch is scheduled
    expect(() => failingPolls(first.ticks, repeat.ticks)).not.toThrow();
    await settle();
    expect(unhandled).toEqual([]);
    expect(seen.some((e) => e.includes('memoryUsage boom'))).toBe(true); // still the live client's sink
    expect(ignoredCalls.filter((e) => e.includes('memoryUsage boom'))).toEqual([]);
  });

  test(`a sink that ${name}: a launch with no token, after a live one, does not take over the live client's sampling`, async () => {
    const carrier = {};
    const first = recordingScheduler();
    const seen: string[] = [];
    const client = launch('tok', {
      ...options(carrier, first.scheduler, (error) => {
        seen.push(String(error));
      }),
    });
    stops.push(() => client.stop());
    const ignoredCalls: string[] = [];
    const none = recordingScheduler();
    launch('', {
      ...options({}, none.scheduler, (error) => {
        ignoredCalls.push(String(error));
        return sink();
      }),
    });
    expect(none.ticks).toEqual([]);
    expect(() => failingPolls(first.ticks, none.ticks)).not.toThrow();
    await settle();
    expect(unhandled).toEqual([]);
    expect(seen.some((e) => e.includes('memoryUsage boom'))).toBe(true);
    expect(ignoredCalls.filter((e) => e.includes('memoryUsage boom'))).toEqual([]);
    expect(ignoredCalls.some((e) => /token/i.test(e))).toBe(true); // the missing token itself is told, once
  });

  test(`a sink that ${name}, given to the ONLY launch, is called guarded: nothing escapes the poll`, async () => {
    const first = recordingScheduler();
    let calls = 0;
    const client = launch('tok', {
      ...options({}, first.scheduler, () => {
        calls += 1;
        return sink();
      }),
    });
    stops.push(() => client.stop());
    expect(() => failingPolls(first.ticks)).not.toThrow();
    await settle();
    expect(calls).toBeGreaterThan(0);
    expect(unhandled).toEqual([]);
  });
}
