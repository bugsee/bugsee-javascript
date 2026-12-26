import { createMemoryCaptureStore, type HttpTransport, type Scheduler } from '@bugsee/core';
import { resetProcessTracker } from '@bugsee/trackers/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SystemProbe } from './environment';
import { launchCore } from './launch';

// #831: Node (and Bun, which re-exports this composition) does NOT install the Resource Timing source. Measured: Node's resource
// entries are only undici `fetch` ones (already intercepted), `node:http` has none, and Bun delivers none.
const probe: SystemProbe = {
  platformType: () => 'node',
  runtimeVersion: () => '24.0.0',
  osType: () => 'Linux',
  osPlatform: () => 'linux',
  osRelease: () => '6.0',
  osArch: () => 'arm64',
  machine: () => 'x86_64',
  cpuCount: () => 8,
  totalMemory: () => 16_000,
  freeMemory: () => 4_000,
  utcOffsetMinutes: () => 0,
  locale: () => 'en-US',
};
const proc = () => {
  const p = {
    on: () => p,
    off: () => p,
    listeners: () => [],
    stderr: { write: () => true },
    exit: () => {},
    kill: () => {},
    pid: process.pid,
  };
  return p;
};
const scheduler: Scheduler = { setInterval: () => 'h', clearInterval: () => {} };

afterEach(() => {
  resetProcessTracker();
  vi.unstubAllGlobals();
});

describe('node launch does not observe resource timing', () => {
  it('builds no PerformanceObserver even with captureNetwork on and the global present', async () => {
    const built: unknown[] = [];
    class PO {
      static supportedEntryTypes = ['resource'];
      constructor() {
        built.push(this);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('PerformanceObserver', PO);
    const { client } = launchCore('tok', {
      process: proc(),
      transport: vi.fn<HttpTransport>(async () => ({
        status: 200,
        headers: {},
        body: new Uint8Array(),
      })),
      systemProbe: probe,
      scheduler,
      captureNetwork: true,
      detectHangs: false,
      profiling: false,
      carrier: {},
      captureStore: createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY }),
    } as never);
    expect(built.filter((o) => o instanceof PO)).toHaveLength(0);
    await client.stop();
  });
});
