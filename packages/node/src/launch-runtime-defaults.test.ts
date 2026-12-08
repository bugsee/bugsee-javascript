import { createMemoryCaptureStore, type HttpTransport, type Scheduler } from '@bugsee/core';
import { resetProcessTracker } from '@bugsee/trackers/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SystemProbe } from './environment';

// A runtime built on this composition (Bun) hands its gates for the DEFAULT trace producers as `launchCore`'s third argument, and node
// builds the producers only for a launch it ACCEPTS: building them rebinds the process-wide tracker to the launch's onError and
// scheduler, so an ignored launch (a repeat, a missing token) must not.
vi.mock('./trace-producers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./trace-producers')>();
  return {
    ...actual,
    createNodeSystemTraceProducers: vi.fn(actual.createNodeSystemTraceProducers),
  };
});
const { createNodeSystemTraceProducers } = await import('./trace-producers');
const { launchCore } = await import('./launch');

const probe: SystemProbe = {
  platformType: () => 'node',
  runtimeVersion: () => '20.1.2',
  osType: () => 'Linux',
  osPlatform: () => 'darwin',
  osRelease: () => '6.0',
  osArch: () => 'arm64',
  machine: () => 'x86_64',
  cpuCount: () => 8,
  totalMemory: () => 16_000,
  freeMemory: () => 4_000,
  utcOffsetMinutes: () => 0,
  locale: () => 'en-US',
};
const fakeProcess = () => {
  const proc = {
    on: () => proc,
    off: () => proc,
    listeners: () => [],
    stderr: { write: () => true },
    exit: () => {},
    kill: () => {},
    pid: process.pid,
  };
  return proc;
};
const scheduler: Scheduler = { setInterval: () => 'h', clearInterval: () => {} };
const options = (over: Record<string, unknown> = {}) =>
  ({
    process: fakeProcess(),
    transport: vi.fn<HttpTransport>(async () => ({
      status: 200,
      headers: {},
      body: new Uint8Array(),
    })),
    systemProbe: probe,
    scheduler,
    captureNetwork: false,
    detectHangs: false,
    profiling: false,
    carrier: {},
    captureStore: createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY }),
    ...over,
  }) as Parameters<typeof launchCore>[1];

const stops: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
  resetProcessTracker();
  vi.mocked(createNodeSystemTraceProducers).mockClear();
});
const launched = (...args: Parameters<typeof launchCore>) => {
  const result = launchCore(...args);
  stops.push(() => result.client.stop());
  return result;
};

describe('launchCore — runtime trace defaults', () => {
  it("builds the default producers from the runtime's gates, with THIS launch's scheduler and guarded onError winning", () => {
    const onError = vi.fn(() => {
      throw new Error('sink threw');
    });
    launched('tok', options({ onError }), {
      systemTraceDefaults: { measuresGc: false, measuresV8Heap: false, scheduler: 'x' } as never,
    });
    expect(createNodeSystemTraceProducers).toHaveBeenCalledTimes(1);
    const deps = vi.mocked(createNodeSystemTraceProducers).mock.calls[0]?.[0];
    expect(deps).toMatchObject({ measuresGc: false, measuresV8Heap: false });
    expect(deps?.scheduler).toBe(scheduler);
    expect(deps?.onError).not.toBe(onError); // guarded
    expect(() => deps?.onError?.('e')).not.toThrow();
    expect(onError).toHaveBeenCalledWith('e');
  });

  it('without runtime defaults it builds the plain node set', () => {
    launched('tok', options());
    const deps = vi.mocked(createNodeSystemTraceProducers).mock.calls[0]?.[0];
    expect(Object.keys(deps ?? {}).sort()).toEqual(['scheduler']);
  });

  it('a caller-supplied producer set replaces the default one: none is built', () => {
    launched('tok', options({ systemTraceProducers: [] }), {
      systemTraceDefaults: { measuresGc: false },
    });
    expect(createNodeSystemTraceProducers).not.toHaveBeenCalled();
  });

  it('a REPEAT launch builds none: the live tracker keeps its own onError and scheduler', () => {
    const carrier = {};
    launched('tok', options({ carrier }), { systemTraceDefaults: { measuresGc: false } });
    vi.mocked(createNodeSystemTraceProducers).mockClear();
    const again = launchCore('tok', options({ carrier, onError: vi.fn() }), {
      systemTraceDefaults: { measuresGc: false },
    });
    expect(again.internals).toBeUndefined();
    expect(createNodeSystemTraceProducers).not.toHaveBeenCalled();
  });

  it('a launch with NO token builds none', () => {
    const onError = vi.fn();
    const result = launchCore('', options({ onError }), {
      systemTraceDefaults: { measuresGc: false },
    });
    expect(result.internals).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(createNodeSystemTraceProducers).not.toHaveBeenCalled();
  });
});
