import process from 'node:process';
import {
  type Clock,
  createCaptureExporter,
  createMemoryCaptureStore,
  type HttpRequestOptions,
  type HttpResponse,
  type HttpTransport,
  type Scheduler,
} from '@bugsee/core';
import {
  type NodeRuntime,
  processTrackerFor,
  resetProcessTracker,
  type SystemProbe,
} from '@bugsee/node';
import { strFromU8, unzipSync } from '@bugsee/util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bunSystemProbe } from './environment';
import { launch, launchCore } from './launch';
import { relaunch } from './relaunch';

// --- fakes: no real process / network / timers --------------------------------------------------

function fakeProcess(): NodeRuntime {
  const listeners = new Map<string, Array<(...a: unknown[]) => void>>();
  const proc: NodeRuntime = {
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return proc;
    },
    off(event, listener) {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((l) => l !== listener),
      );
      return proc;
    },
    exit: vi.fn(),
  };
  return proc;
}

const jsonBody = (o: unknown): Uint8Array => new Uint8Array(Buffer.from(JSON.stringify(o)));

// A transport that satisfies the full upload path (session → issue → signed PUT) and records calls.
function uploadTransport() {
  return vi.fn<HttpTransport>(async (url: string, _o: HttpRequestOptions = {}) => {
    if (url.endsWith('/v2/sessions')) {
      return {
        status: 200,
        headers: {},
        body: jsonBody({ access_token: 'a' }),
      } satisfies HttpResponse;
    }
    if (url.endsWith('/v2/issues')) {
      return {
        status: 200,
        headers: {},
        body: jsonBody({ endpoint: 'https://s3.test/put', issueId: 'i1', recordingId: 'r1' }),
      } satisfies HttpResponse;
    }
    return { status: 200, headers: {}, body: new Uint8Array() } satisfies HttpResponse;
  });
}

const fixedClock: Clock = { wallNow: () => 1000, monotonicNow: () => 0 };
const fakeScheduler: Scheduler = { setInterval: () => 'h', clearInterval: () => {} };
const memStore = () => createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });

const base = (over: Partial<Parameters<typeof launch>[1]> = {}): Parameters<typeof launch>[1] => ({
  process: fakeProcess(),
  transport: uploadTransport(),
  clock: fixedClock,
  scheduler: fakeScheduler,
  captureNetwork: false,
  captureSystemTraces: false,
  detectHangs: false, // no real watchdog worker in unit tests
  captureStore: memStore(),
  carrier: {}, // fresh per launch → the per-process singleton guard never collides across tests
  ...over,
});

const clients: Array<{ stop: (t?: number) => Promise<boolean> }> = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  resetProcessTracker(); // the per-process ProcessTracker singleton must not carry one test's seams into the next
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});
const track = <T extends { stop: (t?: number) => Promise<boolean> }>(c: T): T => {
  clients.push(c);
  return c;
};

describe('@bugsee/bun logException of a failed import', () => {
  it("names the failed module for Bun's stackless ResolveMessage, not an empty stack", async () => {
    const transport = uploadTransport();
    const client = track(launch('tok', base({ transport })));
    // Recorded from bun 1.4.5: a missing relative module rejects with a ResolveMessage whose stack is only its header line.
    const error = new Error("Cannot find module './nope.mjs' imported from /app/main.mjs");
    error.name = 'ResolveMessage';
    error.stack = `ResolveMessage: ${error.message}`;
    Object.assign(error, {
      code: 'ERR_MODULE_NOT_FOUND',
      specifier: './nope.mjs',
      referrer: '/app/main.mjs',
      importKind: 'import-statement',
    });
    await client.logException(error);
    const put = transport.mock.calls.find(([u]) => u === 'https://s3.test/put');
    const crash = JSON.parse(
      strFromU8(
        unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array)['crash.json'] as Uint8Array,
      ),
    ) as { exception: { frames: { trace: string }[] } };
    expect(crash.exception.frames).toHaveLength(1);
    expect(crash.exception.frames[0]?.trace).toContain('import()');
    expect(crash.exception.frames[0]?.trace).toContain('nope.mjs');
  });
});

describe('@bugsee/bun launch', () => {
  it('the default node trace producers (not a legacy sampler) feed traces.system', async () => {
    const store = memStore();
    track(launchCore('tok', base({ captureStore: store, captureSystemTraces: true })).client);
    const traces = (await createCaptureExporter(store).drain()).get('traces.system') ?? [];
    const names = traces.map((e) => (e.data as { name: string }).name);
    expect(names).toContain('process_memory_rss');
    expect(names).toContain('ram_system_total');
    expect(names).not.toContain('cpu_usage_process'); // no CPU start value: it begins with the first sampled window
  });

  it('reports the Bun RUNTIME identity in the environment envelope', () => {
    const { client, internals } = launchCore('tok', base());
    track(client);
    expect(internals).toBeDefined();
    const env = internals?.getEnvironment();
    expect(env?.runtime.type).toBe('bun');
    expect(env?.runtime.version).toBe(process.versions.bun ?? process.versions.node);
  });

  it('defaults the system probe to the Bun probe but lets the caller override it', () => {
    const nodeProbe: SystemProbe = {
      ...bunSystemProbe,
      platformType: () => 'node',
      runtimeVersion: () => '20.0.0',
    };
    const { client, internals } = launchCore('tok', base({ systemProbe: nodeProbe }));
    track(client);
    // The caller-supplied probe wins over the Bun default (it spreads after it).
    expect(internals?.getEnvironment().runtime.type).toBe('node');
    expect(internals?.getEnvironment().runtime.version).toBe('20.0.0');
  });

  it('uploads a report carrying the Bun environment on the wire (end-to-end via the node composition)', async () => {
    const transport = uploadTransport();
    const client = track(launch('tok', base({ transport })));
    await client.logException(new Error('boom'));
    // The session create carries the environment …
    expect(transport.mock.calls[0]?.[0]).toMatch(/\/v2\/sessions$/);
    const session = JSON.parse(
      String((transport.mock.calls[0]?.[1] as HttpRequestOptions).body),
    ) as { environment: { runtime: { type: string } } };
    expect(session.environment.runtime.type).toBe('bun');
    // … and the actual report BUNDLE (the signed PUT zip) embeds the Bun environment in request.json.
    const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
    expect(put).toBeDefined();
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    const requestJson = JSON.parse(strFromU8(files['request.json'] as Uint8Array)) as {
      environment: { runtime: { type: string; version: string } };
    };
    expect(requestJson.environment.runtime.type).toBe('bun');
    expect(requestJson.environment.runtime.version).toBe(
      process.versions.bun ?? process.versions.node,
    );
  });

  it('detects the app version and build from the environment, and honours appIdentitySource', () => {
    vi.stubEnv('BUGSEE_APP_VERSION', '6.4.0');
    vi.stubEnv('BUGSEE_APP_BUILD', 'b-17');
    try {
      const detected = launchCore('tok', base());
      track(detected.client);
      expect(detected.internals?.getEnvironment().app).toMatchObject({
        version: '6.4.0',
        build: 'b-17',
      });
      const sourced = launchCore(
        'tok',
        base({ appIdentitySource: () => ({ version: '8.0.0' }), carrier: {} }),
      );
      track(sourced.client);
      expect(sourced.internals?.getEnvironment().app?.version).toBe('8.0.0');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('launch() returns the working public client launchCore() builds', () => {
    const client = track(launch('tok', base()));
    expect(typeof client.logException).toBe('function');
    expect(typeof client.stop).toBe('function');
  });

  it('wires the Bun.serve native wrap (patch + restore) and a wrapped request resolves the carrier client', async () => {
    type Served = { fetch?: (req: unknown) => unknown };
    type G = { Bun?: { serve: (o: Served) => unknown } };
    const served: Served[] = [];
    const realServe = vi.fn((o: Served) => {
      served.push(o);
      return { stop() {} };
    });
    (globalThis as G).Bun = { serve: realServe };
    const client = launch('tok', base({ instrumentIncomingRequests: true })); // untracked — stopped below
    try {
      expect((globalThis as G).Bun?.serve).not.toBe(realServe); // patched
      // a Bun.serve({fetch}) call gets its handler wrapped; running it resolves the carrier client
      (globalThis as G).Bun?.serve({ fetch: async () => ({ status: 200 }) });
      const wrappedFetch = served[0]?.fetch as (req: unknown) => Promise<{ status: number }>;
      const res = await wrappedFetch({ method: 'GET', url: '/x', headers: { get: () => null } });
      expect(res).toEqual({ status: 200 }); // wrap ran getClient -> the launched carrier client -> handler
      // a throwing handler re-throws through the FULL launch composition (error path, real carrier client)
      (globalThis as G).Bun?.serve({
        fetch: async () => {
          throw new Error('handler-boom');
        },
      });
      const throwingFetch = served[1]?.fetch as (req: unknown) => Promise<unknown>;
      await expect(
        throwingFetch({ method: 'GET', url: '/boom', headers: { get: () => null } }),
      ).rejects.toThrow('handler-boom');
      await client.stop();
      expect((globalThis as G).Bun?.serve).toBe(realServe); // restored on stop
    } finally {
      await client.stop(); // idempotent — guarantees teardown of the node:http + native patches
      delete (globalThis as G).Bun;
    }
  });

  it('forwards traceResponse → a wrapped Bun.serve response carries the return headers', async () => {
    type Served = { fetch?: (req: unknown) => unknown };
    type G = { Bun?: { serve: (o: Served) => unknown } };
    const served: Served[] = [];
    const realServe = vi.fn((o: Served) => {
      served.push(o);
      return { stop() {} };
    });
    (globalThis as G).Bun = { serve: realServe };
    const client = launch(
      'tok',
      base({ traceResponse: { traceresponse: true, serverTiming: true } }),
    );
    // A minimal performance ext on the carrier client so the http.server txn (hence the headers) exists.
    // getAttributes is a REQUIRED, non-throwing member of Span (server-instrument.ts's finishWith reads it
    // for the F-4 manual-rename check) — omitting it makes finishWith's getAttributes() call throw, which
    // is swallowed by finishWith's own try/catch, so setName/setAttribute/finish never run. See the
    // matching comment in express/src/middleware.test.ts's fakeTransaction.
    const txn = {
      getTraceId: () => 'trace-1',
      getSpanId: () => 'span-1',
      isSampled: () => true,
      isFinished: () => false,
      setName: vi.fn(),
      setAttribute: vi.fn(),
      getAttributes: vi.fn(() => ({})),
      finish: vi.fn(),
    };
    (client as unknown as { registerExt: (n: string, api: unknown) => void }).registerExt(
      'performance',
      { startTransaction: () => txn },
    );
    try {
      const set: Record<string, string> = {};
      (globalThis as G).Bun?.serve({
        fetch: async () => ({
          status: 200,
          headers: {
            set: (n: string, v: string) => {
              set[n] = v;
            },
          },
        }),
      });
      const wrappedFetch = served[0]?.fetch as (req: unknown) => Promise<unknown>;
      await wrappedFetch({ method: 'GET', url: '/x', headers: { get: () => null } });
      expect(set).toEqual({
        traceresponse: '00-trace-1-span-1-01',
        'Server-Timing': 'traceparent;desc="00-trace-1-span-1-01"',
      });
      // Proves finishWith actually ran end to end (not just the pre-finish header write): a
      // non-conforming double with no getAttributes() degrades finishWith silently (TypeError swallowed
      // by its own try/catch), so finish()/setName() never run.
      expect(txn.setName).toHaveBeenCalledWith('GET /x');
      expect(txn.finish).toHaveBeenCalledWith('OK');
    } finally {
      await client.stop();
      delete (globalThis as G).Bun;
    }
  });

  it('patches Bun.serve BY DEFAULT (no flag)', async () => {
    type G = { Bun?: { serve: unknown } };
    const realServe = vi.fn(() => ({ stop() {} }));
    (globalThis as G).Bun = { serve: realServe };
    const client = launch('tok', base());
    try {
      expect((globalThis as G).Bun?.serve).not.toBe(realServe); // patched without any flag (default-on)
    } finally {
      await client.stop();
      expect((globalThis as G).Bun?.serve).toBe(realServe); // restored on stop
      delete (globalThis as G).Bun;
    }
  });

  it('does NOT patch Bun.serve when instrumentIncomingRequests is false (escape hatch)', async () => {
    type G = { Bun?: { serve: unknown } };
    const realServe = vi.fn(() => ({ stop() {} }));
    (globalThis as G).Bun = { serve: realServe };
    const client = launch('tok', base({ instrumentIncomingRequests: false }));
    try {
      expect((globalThis as G).Bun?.serve).toBe(realServe); // untouched (opted out)
    } finally {
      await client.stop();
      delete (globalThis as G).Bun;
    }
  });
});

// The flood-control budgets belong to the client: `relaunch()` builds a new one, so they start over (the README says so).
describe('@bugsee/bun relaunch() and flood control', () => {
  it('starts every budget over: 5 of 8 identical rejections, then 5 of 8 again', async () => {
    const listeners = new Map<string, Array<(...a: unknown[]) => void>>();
    const proc = {
      ...fakeProcess(),
      on(event: string, listener: (...a: unknown[]) => void) {
        listeners.set(event, [...(listeners.get(event) ?? []), listener]);
        return proc;
      },
      off(event: string, listener: (...a: unknown[]) => void) {
        listeners.set(
          event,
          (listeners.get(event) ?? []).filter((l) => l !== listener),
        );
        return proc;
      },
    } as unknown as NodeRuntime;
    const transport = uploadTransport();
    const carrier = {};
    const opts = () =>
      base({
        process: proc,
        transport,
        carrier,
        captureStore: memStore(),
        unhandledRejections: 'warn',
      });
    const burst = async (client: { flush: () => Promise<boolean> }) => {
      for (let i = 0; i < 8; i++) {
        for (const listener of listeners.get('unhandledRejection') ?? [])
          listener('NS_ERROR_NOT_INITIALIZED', Promise.resolve());
      }
      await client.flush();
      return transport.mock.calls.filter(([url]) => String(url).endsWith('/v2/issues')).length;
    };
    expect(await burst(track(launch('tok', opts())))).toBe(5);
    const next = track(await relaunch(opts()));
    expect(await burst(next)).toBe(10);
  });
});

describe('@bugsee/bun — the launch scheduler / onError reach the trace tracker', () => {
  const recordingScheduler = () => {
    const calls: Array<{ cb: () => void; ms: number }> = [];
    const scheduler: Scheduler = {
      setInterval: (cb, ms) => {
        calls.push({ cb, ms });
        return `h${calls.length}`;
      },
      clearInterval: () => {},
    };
    return { calls, scheduler };
  };

  it('sampling runs on the injected scheduler: a fake tick produces a stats emit (no real timer)', async () => {
    const { calls, scheduler } = recordingScheduler();
    const store = memStore();
    track(
      launchCore('tok', base({ scheduler, captureStore: store, captureSystemTraces: true })).client,
    );
    const rss = async () =>
      ((await createCaptureExporter(store).drain()).get('traces.system') ?? []).filter(
        (e) => (e.data as { name: string }).name === 'process_memory_rss',
      ).length;
    expect(await rss()).toBe(1); // the start baseline
    for (const c of calls.filter((x) => x.ms === 1000)) c.cb();
    expect(await rss()).toBe(2);
  });

  it('a throwing reader during a poll reaches options.onError', () => {
    const { calls, scheduler } = recordingScheduler();
    const onError = vi.fn();
    track(launchCore('tok', base({ scheduler, onError, captureSystemTraces: true })).client);
    const spy = vi.spyOn(process, 'memoryUsage').mockImplementation(() => {
      throw new Error('memoryUsage boom');
    });
    try {
      for (const c of calls.filter((x) => x.ms === 1000)) c.cb();
    } finally {
      spy.mockRestore();
    }
    expect(onError.mock.calls.map((c) => (c[0] as Error).message)).toContain('memoryUsage boom');
  });
});

describe('@bugsee/bun — captureSystemTraces:false attaches no trace sampling', () => {
  it('no sampling timer, no trace entries; enabling adds exactly the provider tick + the tracker timer', async () => {
    const launchWith = (captureSystemTraces: boolean) => {
      const calls: number[] = [];
      const store = memStore();
      const scheduler: Scheduler = {
        setInterval: (_cb, ms) => {
          calls.push(ms);
          return `h${calls.length}`;
        },
        clearInterval: () => {},
      };
      track(
        launchCore('tok', base({ scheduler, captureStore: store, captureSystemTraces })).client,
      );
      return { store, oneSecond: calls.filter((ms) => ms === 1000).length };
    };
    const off = launchWith(false);
    const on = launchWith(true);
    expect(on.oneSecond - off.oneSecond).toBe(2);
    expect((await createCaptureExporter(off.store).drain()).get('traces.system')).toBeUndefined();
  });
});

describe('@bugsee/bun — the runtime gates reach the shared ProcessTracker', () => {
  it('the per-process tracker honours Bun gates end to end: no V8 heap, no gc, no available memory', () => {
    const calls: Array<() => void> = [];
    const scheduler: Scheduler = {
      setInterval: (cb) => {
        calls.push(cb);
        return `h${calls.length}`;
      },
      clearInterval: () => {},
    };
    track(launchCore('tok', base({ scheduler, captureSystemTraces: true })).client);
    const tracker = processTrackerFor(); // the launch went through the registry accessor: same `process` singleton
    expect(tracker.current('v8Heap')).toBeUndefined();
    const seen: string[] = [];
    const off = tracker.onAny((name) => void seen.push(name));
    for (const cb of calls) cb();
    off();
    expect(seen).toContain('memory');
    expect(seen).not.toContain('v8Heap');
    expect(seen).not.toContain('gc');
  });
});

describe('@bugsee/bun — the gc event is never written and arms nothing (blind observer)', () => {
  it('captureSystemTraces:false + events on: no gc event after ticks, and no extra sampling timer vs events off', async () => {
    const launchWith = (captureSystemEvents: boolean) => {
      const callbacks: Array<() => void> = [];
      const calls: number[] = [];
      const store = memStore();
      const scheduler: Scheduler = {
        setInterval: (cb, ms) => {
          callbacks.push(cb);
          calls.push(ms);
          return `h${calls.length}`;
        },
        clearInterval: () => {},
      };
      track(
        launchCore(
          'tok',
          base({ scheduler, captureStore: store, captureSystemTraces: false, captureSystemEvents }),
        ).client,
      );
      for (const cb of callbacks) cb();
      return { store, oneSecond: calls.filter((ms) => ms === 1000).length };
    };
    const off = launchWith(false);
    const on = launchWith(true);
    expect(on.oneSecond).toBe(off.oneSecond); // the gated gc stage keeps no tracker timer alive
    const names = ((await createCaptureExporter(on.store).drain()).get('events.system') ?? []).map(
      (e) => (e.data as { name: string }).name,
    );
    expect(names).toContain('process_started'); // not vacuous: events were captured
    expect(names).not.toContain('gc');
  });
});

describe('@bugsee/bun report-time end samples (issue #398)', () => {
  it('a report taken mid-interval ends cpu / lag / memory with real readings, while the Bun gates still omit ELU and the V8 heap', async () => {
    const clock = { t: 0 };
    const cpu = { user: 0, system: 0 };
    const histogram = {
      count: 30,
      mean: 3e6,
      max: 8e6,
      enable() {},
      disable() {},
      reset() {},
      percentile: () => 6e6,
    };
    // Seed the shared tracker with a manual clock and Bun-shaped perf_hooks (ELU answers flat zeros). Launch merges its own
    // gates over these seams and never drops them.
    processTrackerFor({
      monotonicNowMs: () => clock.t,
      cpuUsage: () => ({ ...cpu }),
      cpuCount: () => 2,
      perfHooks: {
        monitorEventLoopDelay: () => histogram,
        eventLoopUtilization: (() => ({ idle: 0, active: 0, utilization: 0 })) as never,
      },
      scheduler: { setInterval: () => 'tracker-timer', clearInterval: () => {} },
    });
    const transport = uploadTransport();
    const client = track(
      launch('tok', base({ transport, captureSystemTraces: true, captureStore: memStore() })),
    );
    clock.t = 800; // 800 ms into the interval; no tick has fired
    cpu.user = 160_000; // 160 ms of CPU in 800 ms on 2 cores = 10 %
    await client.logException(new Error('boom'));
    const put = transport.mock.calls.find(([u]) => u === 'https://s3.test/put');
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    const rows = JSON.parse(strFromU8(files['traces.system.json'] as Uint8Array)) as Array<{
      timestamp: number;
      name: string;
      value: unknown;
    }>;
    const byName = new Map(rows.map((r) => [r.name, r]));
    expect(byName.get('cpu_usage_process')?.value).toBe(10);
    expect(byName.get('event_loop_lag_ms')?.value).toBe(3);
    expect(byName.has('process_memory_rss')).toBe(true);
    expect(byName.has('event_loop_utilization')).toBe(false); // flat-zero ELU stays omitted
    for (const n of byName.keys()) expect(n).not.toMatch(/^(v8_heap_|ram_js_heap_)/); // Bun: heap gated off
  });
});
