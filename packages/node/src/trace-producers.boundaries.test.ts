import { createSystemTracesProvider } from '@bugsee/capture';
import {
  type CaptureProviderInit,
  createCaptureAggregator,
  createCaptureExporter,
  createMemoryCaptureStore,
  createOperationDispatcher,
  createOptionsContainer,
} from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import { createNodeSystemTraceProducers } from './trace-producers';

// Issue #398: a report taken in the MIDDLE of a tracker interval must still end with a real polled reading, not with the
// last tick (up to one interval earlier). These tests drive the REAL node producers, the REAL shared tracker and the REAL
// provider's report-time hook (`prepareSnapshot`) with a manual clock and a manual timer.

type Row = { timestamp: number; name: string; value: unknown };

function rig(over: { elu?: boolean } = {}) {
  const key = {};
  const clock = { t: 0 };
  const timers: Array<() => void> = [];
  const histogram = {
    count: 40,
    mean: 2e6,
    max: 9e6,
    resets: 0,
    enable() {},
    disable() {},
    reset() {
      this.resets += 1;
    },
    percentile: () => 7e6,
  };
  const elu = (a?: { idle: number; active: number }, b?: { idle: number; active: number }) => {
    if (a === undefined || b === undefined) {
      return { idle: clock.t * 0.75, active: clock.t * 0.25, utilization: 0.25 };
    }
    const idle = a.idle - b.idle;
    const active = a.active - b.active;
    return { idle, active, utilization: active / (idle + active) };
  };
  const cpu = { user: 0, system: 0 };
  const producers = createNodeSystemTraceProducers({
    key,
    memoryUsage: () => ({ rss: 10, heapTotal: 20, heapUsed: 30, external: 40, arrayBuffers: 50 }),
    systemMemory: () => ({ total: 1000, free: 400 }),
    cpuUsage: () => ({ ...cpu }),
    cpuCount: () => 2,
    monotonicNowMs: () => clock.t,
    v8Heap: () => ({ limit: 1000, used: 300, available: 700, malloced: 11, peakMalloced: 12 }),
    memoryLimit: () => 500,
    perfHooks: {
      monitorEventLoopDelay: () => histogram,
      eventLoopUtilization: (over.elu === false
        ? () => ({ idle: 0, active: 0, utilization: 0 })
        : elu) as never,
    },
    scheduler: {
      setInterval: (cb) => {
        timers.push(cb);
        return 'h';
      },
      clearInterval: () => {},
    },
  });
  const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
  const provider = createSystemTracesProvider({
    producers: producers,
    scheduler: { setInterval: () => 'p', clearInterval: () => {} },
    now: () => clock.t,
  });
  const init: CaptureProviderInit = {
    operations: createOperationDispatcher(),
    captureAggregator: createCaptureAggregator(store),
  };
  provider.init(init);
  provider.start(createOptionsContainer());
  return {
    clock,
    cpu,
    histogram,
    tick: () => {
      for (const t of timers) t();
    },
    report: (): Row[] =>
      (provider.prepareSnapshot?.({ start: 0, end: clock.t }) ?? []).map((e) => e.data as Row),
    drain: async (): Promise<Row[]> =>
      ((await createCaptureExporter(store).drain()).get('traces.system') ?? []).map(
        (e) => e.data as Row,
      ),
    stop: () => provider.stop(),
  };
}

describe('node polled traces reach the report boundary (issue #398)', () => {
  it('a report taken mid-interval carries a real reading of every honest polled family at its end', async () => {
    const r = rig();
    r.clock.t = 0;
    r.tick(); // the first tick at t=0: its window is empty, so the rates have nothing to say yet
    r.clock.t = 1000;
    r.cpu.user = 100_000;
    r.cpu.system = 50_000;
    r.tick();
    r.clock.t = 1700; // 700 ms into the next interval, no tick has fired
    r.cpu.user = 100_000 + 140_000;
    r.cpu.system = 50_000 + 70_000;
    r.report();
    const atEnd = (await r.drain()).filter((x) => x.timestamp === 1700);
    const byName = new Map(atEnd.map((x) => [x.name, x.value]));
    expect(byName.get('process_memory_rss')).toBe(10);
    expect(byName.get('ram_system_total')).toBe(1000);
    expect(byName.get('ram_js_heap_used')).toBe(300);
    expect(byName.get('v8_heap_size_limit')).toBe(1000);
    expect(byName.get('process_memory_limit')).toBe(500);
    // 210 000 us of CPU over 700 ms on 2 cores = 15 %
    expect(byName.get('cpu_usage_process')).toBe(15);
    expect(byName.get('event_loop_lag_ms')).toBe(2);
    expect(byName.get('event_loop_utilization')).toBe(25);
    r.stop();
  });

  it('a report too early in the interval (200 ms) ends only the current-reading families: a rate over a few ms is not offered', async () => {
    const r = rig();
    r.clock.t = 1000;
    r.tick();
    r.clock.t = 1200;
    r.cpu.user = 50_000;
    r.report();
    const names = new Set((await r.drain()).filter((x) => x.timestamp === 1200).map((x) => x.name));
    expect(names.has('process_memory_rss')).toBe(true);
    expect(names.has('v8_heap_size_limit')).toBe(true);
    for (const n of [
      'cpu_usage_process',
      'cpu_usage_user',
      'cpu_usage_system',
      'event_loop_lag_ms',
      'event_loop_lag_max_ms',
      'event_loop_lag_p99_ms',
      'event_loop_utilization',
    ]) {
      expect(names.has(n), n).toBe(false);
    }
    r.stop();
  });

  it('cpu ends with the share only (the per-interval deltas are not repeated), and the report does not consume the tick window', async () => {
    const r = rig();
    r.clock.t = 1000;
    r.cpu.user = 100_000;
    r.tick();
    r.clock.t = 1700;
    r.cpu.user = 240_000;
    const resets = r.histogram.resets;
    r.report();
    expect(r.histogram.resets).toBe(resets); // the report consumed nothing
    const atEnd = (await r.drain()).filter((x) => x.timestamp === 1700).map((x) => x.name);
    expect(atEnd).toContain('cpu_usage_process');
    expect(atEnd).not.toContain('cpu_usage_user');
    expect(atEnd).not.toContain('cpu_usage_system');
    r.clock.t = 2000;
    r.cpu.user = 300_000;
    r.tick(); // the tick still measures the FULL interval since 1000: 200 000 us over 1000 ms on 2 cores
    const tick = (await r.drain()).filter((x) => x.timestamp === 2000);
    expect(tick.find((x) => x.name === 'cpu_usage_user')?.value).toBe(200_000);
    expect(tick.find((x) => x.name === 'cpu_usage_process')?.value).toBe(10);
    expect(r.histogram.resets).toBe(resets + 1); // the tick (not the report) consumed the histogram
    r.stop();
  });

  it('the Bun-shaped flat-zero ELU is omitted at report time exactly as on a tick (no 0 % invented)', async () => {
    const r = rig({ elu: false });
    r.clock.t = 1000;
    r.tick();
    r.clock.t = 1700;
    r.report();
    const names = (await r.drain()).map((x) => x.name);
    expect(names).not.toContain('event_loop_utilization');
    expect(names).toContain('event_loop_lag_ms');
    r.stop();
  });

  it('after stop() the provider takes no report-time sample', async () => {
    const r = rig();
    r.clock.t = 1000;
    r.tick();
    r.stop();
    r.clock.t = 1700;
    expect(r.report()).toEqual([]);
    expect((await r.drain()).filter((x) => x.timestamp === 1700)).toEqual([]);
  });

  it('macOS: ram_system_free from the cached vm_stat figure is not written at report time, ram_system_total is', async () => {
    const key = {};
    const clock = { t: 1000 };
    const producers = createNodeSystemTraceProducers({
      key,
      platform: 'darwin',
      vmStat: { read: () => 777, peek: () => 777, stop: () => {} },
      monotonicNowMs: () => clock.t,
      scheduler: { setInterval: () => 'h', clearInterval: () => {} },
      measuresV8Heap: false,
      measuresEventLoopDelay: false,
      memoryLimit: () => undefined,
    });
    const store = createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });
    const provider = createSystemTracesProvider({
      producers,
      scheduler: { setInterval: () => 'p', clearInterval: () => {} },
      now: () => clock.t,
    });
    provider.init({
      operations: createOperationDispatcher(),
      captureAggregator: createCaptureAggregator(store),
    });
    provider.start(createOptionsContainer());
    const rows = async () =>
      ((await createCaptureExporter(store).drain()).get('traces.system') ?? []).map(
        (e) => e.data as Row,
      );
    const atStart = await rows();
    expect(atStart.find((x) => x.name === 'ram_system_free')?.value).toBe(777); // the start baseline uses the cache
    clock.t = 1700;
    provider.prepareSnapshot?.({ start: 0, end: 1700 });
    const atEnd = (await rows()).filter((x) => x.timestamp === 1700).map((x) => x.name);
    expect(atEnd).toContain('ram_system_total');
    expect(atEnd).not.toContain('ram_system_free');
    provider.stop();
  });
});
