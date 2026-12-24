import { launchCore as nodeLaunchCore } from '@bugsee/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bunSystemProbe } from './environment';
import { launchCore } from './launch';

// What this tier hands the node composition. The trace producers are NOT built here: node builds them only for a launch it accepts,
// from Bun's gates (the third argument). Built here, before node decided, an ignored launch (a repeat, a missing token) rebound the
// process-wide tracker to its own raw onError and scheduler (an unhandled rejection on real Bun 1.4.5: see bun-test/).
vi.mock('@bugsee/node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bugsee/node')>();
  return { ...actual, launchCore: vi.fn(() => ({ client: undefined, internals: undefined })) };
});

const handed = (over: Record<string, unknown> = {}) => {
  vi.mocked(nodeLaunchCore).mockClear();
  launchCore('tok', over as never);
  expect(nodeLaunchCore).toHaveBeenCalledTimes(1);
  const [token, options, runtime] = vi.mocked(nodeLaunchCore).mock.calls[0] ?? [];
  return { token, options: options as Record<string, unknown>, runtime };
};

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
afterEach(() => {
  if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
});

describe('@bugsee/bun — what it hands the node composition', () => {
  it.each([
    ['linux', true],
    ['darwin', false],
    ['win32', false],
  ])("Bun's trace gates on %s: no V8 heap, no gc, /proc/meminfo, the cgroup cap only on Linux, event-loop delay measured", (platform, cgroup) => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    const { token, runtime } = handed();
    expect(token).toBe('tok');
    // Exact: event-loop delay is NOT opted out (Bun measures it), and no scheduler or onError rides here (node adds the accepted
    // launch's own).
    expect(runtime).toEqual({
      // #736: Bun's CPU profiler defaults (10 ms, 15 s chunks)
      profiling: { samplingIntervalMicros: 10_000, chunkMs: 15_000 },
      systemTraceDefaults: {
        measuresV8Heap: false,
        measuresConstrainedMemory: cgroup,
        readsProcMeminfo: true,
        measuresGc: false,
      },
    });
  });

  it('builds no producers itself: a caller-supplied set passes through untouched, and none is added otherwise', () => {
    const producers: never[] = [];
    expect(handed({ systemTraceProducers: producers }).options.systemTraceProducers).toBe(
      producers,
    );
    expect(handed().options).not.toHaveProperty('systemTraceProducers');
  });

  it("hands node the application's onError GUARDED: a throw or a rejection never escapes, and the sink is still called", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const calls: unknown[] = [];
      const throwing = (error: unknown): never => {
        calls.push(error);
        throw new Error('sink threw');
      };
      const rejecting = (error: unknown): Promise<never> => {
        calls.push(error);
        return Promise.reject(new Error('sink rejected'));
      };
      for (const raw of [throwing, rejecting]) {
        const sink = handed({ onError: raw }).options.onError as (error: unknown) => unknown;
        expect(sink).not.toBe(raw);
        expect(() => sink('e')).not.toThrow();
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(calls).toEqual(['e', 'e']);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(handed().options.onError).toBeUndefined(); // no sink stays no sink
  });

  it('defaults the system probe to the Bun probe; a caller-supplied one wins', () => {
    expect(handed().options.systemProbe).toBe(bunSystemProbe);
    const probe = { ...bunSystemProbe };
    expect(handed({ systemProbe: probe }).options.systemProbe).toBe(probe);
  });
});

describe('@bugsee/bun — CPU profiler defaults (#736)', () => {
  it('hands node a 10 ms interval and 15 s chunks as DEFAULTS, and passes an explicit interval through untouched', () => {
    expect(handed().runtime).toMatchObject({
      profiling: { samplingIntervalMicros: 10_000, chunkMs: 15_000 },
    });
    // the application's option travels in the options, where node's resolver lets it beat the runtime default
    expect(
      handed({ profilingSamplingIntervalMicros: 1000 }).options.profilingSamplingIntervalMicros,
    ).toBe(1000);
  });
});
