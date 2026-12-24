import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Scheduler } from '@bugsee/core';
import { BugseeOption, type EnvironmentEnvelope, optionKeyToWire } from '@bugsee/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CpuProfile, CpuProfilerOptions } from './cpu-profiler';
import { launchCore } from './launch';

// What a runtime composition (Bun) hands node's launchCore as its profiler defaults (#736) reaches the profiler (sampling interval) and the
// rolling controller (chunk length), and never overrides the application's own interval. The profiler is replaced so no real inspector runs.
const created: CpuProfilerOptions[] = [];
vi.mock('./cpu-profiler', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./cpu-profiler')>();
  return {
    ...actual,
    createCpuProfiler: (o: CpuProfilerOptions = {}) => {
      created.push(o);
      let running = false;
      return {
        get running() {
          return running;
        },
        start: async () => {
          running = true;
        },
        collect: async (): Promise<CpuProfile | undefined> => undefined,
        stop: async (): Promise<CpuProfile | undefined> => undefined,
      };
    },
  };
});

const stops: Array<() => void> = [];
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const stop of stops.splice(0)) stop();
  created.length = 0;
  transport.mockClear();
});

const privateDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'bugsee-prof-rt-'));
  dirs.push(d);
  return d;
};

const body = (o: unknown): Uint8Array => new Uint8Array(Buffer.from(JSON.stringify(o)));
// Answers the upload path (session, issue, signed PUT) and records the calls.
const transport = vi.fn(async (url: string, _o?: unknown) => ({
  status: 200,
  headers: {},
  body: url.endsWith('/v2/sessions')
    ? body({ access_token: 'a' })
    : url.endsWith('/v2/issues')
      ? body({ endpoint: 'https://s3.test/put', issueId: 'i1', recordingId: 'r1' })
      : new Uint8Array(),
}));

const launched = (options: Record<string, unknown>, runtime?: Parameters<typeof launchCore>[2]) => {
  const intervals: number[] = [];
  const scheduler: Scheduler = {
    setInterval: (_cb: () => void, ms: number) => {
      intervals.push(ms);
      return intervals.length;
    },
    clearInterval: () => {},
  } as unknown as Scheduler;
  const { client } = launchCore(
    'tok',
    {
      process: {
        on() {
          return this;
        },
        off() {
          return this;
        },
        exit() {},
      } as never,
      transport: transport as never,
      systemProbe: {
        platformType: () => 'node',
        runtimeVersion: () => '1',
        osType: () => 'Linux',
        osPlatform: () => 'linux',
        osRelease: () => '1',
        osArch: () => 'x64',
        machine: () => 'x',
        cpuCount: () => 1,
        totalMemory: () => 1,
        freeMemory: () => 1,
        utcOffsetMinutes: () => 0,
        locale: () => 'en-US',
      } as never,
      systemMetricsSampler: () => [],
      captureNetwork: false,
      captureRejectionOrigins: false,
      hangWatchdogFactory: () => ({ start() {}, stop() {} }),
      dataDir: privateDir(),
      profiling: true,
      scheduler,
      ...options,
    } as never,
    runtime,
  );
  stops.push(() => void client.stop?.());
  return { intervals, client };
};

describe('launchCore runtime profiling defaults', () => {
  it('without runtime defaults: 1 ms and a 60 s chunk (Node unchanged)', () => {
    const { intervals } = launched({ maxRecordingTime: 600 });
    expect(created[0]?.samplingIntervalMicros).toBe(1000);
    expect(intervals).toContain(60_000);
  });

  it('a runtime default interval and chunk apply, and the chunk is decoupled from maxRecordingTime', () => {
    const { intervals } = launched(
      { maxRecordingTime: 60 },
      { profiling: { samplingIntervalMicros: 10_000, chunkMs: 15_000 } },
    );
    expect(created[0]?.samplingIntervalMicros).toBe(10_000);
    expect(intervals).toContain(15_000);
    expect(intervals).not.toContain(60_000);
  });

  it('an explicit application interval wins over the runtime default', () => {
    launched(
      { profilingSamplingIntervalMicros: 1000 },
      { profiling: { samplingIntervalMicros: 10_000, chunkMs: 15_000 } },
    );
    expect(created[0]?.samplingIntervalMicros).toBe(1000);
  });

  it('a window shorter than the chunk still ticks at the window', () => {
    const { intervals } = launched({ maxRecordingTime: 5 }, { profiling: { chunkMs: 15_000 } });
    expect(intervals).toContain(5000);
    expect(intervals).not.toContain(15_000);
  });

  it('the interval in effect is what the report states (wire-form sdk.options), and no other option default moves', async () => {
    const wire = async (
      over: Record<string, unknown>,
      runtime?: Parameters<typeof launchCore>[2],
    ): Promise<Record<string, unknown>> => {
      transport.mockClear();
      const { client } = launched({ carrier: {}, ...over }, runtime);
      await client.logException(new Error('x'));
      const env = (
        JSON.parse(String((transport.mock.calls[0]?.[1] as { body: string }).body)) as {
          environment: EnvironmentEnvelope;
        }
      ).environment;
      return env.sdk.options as Record<string, unknown>;
    };
    const interval = 'com.bugsee.option.profiling.sampling-interval-micros';
    const wireKey = (k: string): string => optionKeyToWire(k);
    const runtime = { profiling: { samplingIntervalMicros: 10_000, chunkMs: 15_000 } };
    const node = await wire({});
    const bun = await wire({}, runtime);
    expect(node[wireKey(interval)]).toBe(1000);
    expect(bun[wireKey(interval)]).toBe(10_000);
    expect(
      (await wire({ profilingSamplingIntervalMicros: 2000 }, runtime))[wireKey(interval)],
    ).toBe(2000);
    // only that definition's default changed
    expect({ ...bun, [wireKey(interval)]: 0 }).toEqual({ ...node, [wireKey(interval)]: 0 });
    expect(bun[wireKey(BugseeOption.MaxDataSize)]).toBe(50);
  });
});
