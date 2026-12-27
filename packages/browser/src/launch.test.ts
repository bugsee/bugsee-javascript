import 'fake-indexeddb/auto'; // polyfills IDBKeyRange et al.; per-test `vi.stubGlobal('indexedDB', …)` still isolates
import {
  type AsyncBlobStore,
  announceWorkerSession,
  captureDatabaseName,
  coexistenceDatabaseName,
  createIdbBlobStore,
  createIdbChunkBackend,
  createIdbKeyedStore,
  createPersistentBundleStore,
  createPrefixedKeyedStore,
  createWebLockLiveness,
  instanceLockName,
  type LockManagerLike,
  markerDatabaseName,
} from '@bugsee/browser-utils';
import { createTraceSuppression } from '@bugsee/capture';
import {
  attachDisplayOnlyContext,
  BlackoutToken,
  type BundleStore,
  BundleStoreToken,
  CaptureStoreToken,
  contributeServiceManifest,
  createCaptureExporter,
  createMemoryCaptureStore,
  createReportingRequest,
  defineService,
  getCarrier,
  type HttpRequestOptions,
  type HttpResponse,
  type HttpTransport,
  isUserFrame,
  LifecycleEvents,
  parseV8Stack,
  ReportMarkerStoreToken,
  type StoredEntry,
  screenTrackerFor,
  serializeBundle,
  serviceToken,
  TransportToken,
} from '@bugsee/core';
import {
  BugseeOption,
  type EnvironmentEnvelope,
  type FileType,
  optionKeyToWire,
  type RequestJson,
  Severity,
} from '@bugsee/protocol';
import {
  applicationTrackerFor,
  connectivityTrackerFor,
  environmentTrackerFor,
  processTrackerFor,
  resetEnvironmentTracker,
  resetProcessTracker,
  resetStorageTracker,
  resetUiTracker,
  storageTrackerFor,
  uiTrackerFor,
} from '@bugsee/trackers/browser';
import { strFromU8, unzipSync } from '@bugsee/util';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pageSessionKey } from './abnormal-termination';
import { type DeviceIdLocalStorage, resetBrowserDeviceIdCache } from './device-id';
import { type BrowserProbe, BrowserProbeToken } from './environment';
import { type Bugsee, type BugseeLaunchOptions, launch, launchCore, relaunch } from './launch';

const TEST_DEVICE_ID = 'a1b2c3d4-e5f6-4789-a012-3456789abcde';

function testDeviceIdLocalStorage(): DeviceIdLocalStorage {
  const data = new Map([['bugsee.device_id', TEST_DEVICE_ID]]);
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

// Mock the lazy-loaded @bugsee/replay so replay tests don't spin up real rrweb; assert it's wired only when on.
const { registerReplay, canBuildCanvasWorker } = vi.hoisted(() => ({
  registerReplay: vi.fn(),
  canBuildCanvasWorker: vi.fn((_policy?: unknown) => true),
}));
vi.mock('@bugsee/replay', () => ({ registerReplay, canBuildCanvasWorker }));
/**
 * How long a `vi.waitFor` for the lazy replay import may poll. Its default is ONE second, and the import is a
 * condition, not a duration: under concurrent coverage runs it outlasted that second ('Timed out in waitFor',
 * `launch.visual-reset.test.ts`, the same wait). A hang guard inside the 30 s test timeout; a condition that holds
 * returns at the next poll.
 */
const REPLAY_LOADED = { timeout: 20_000, interval: 10 };
// Mock the lazy-loaded @bugsee/replay-canvas resolver (opt-in canvas add-on); assert it loads only when on.
const { createCanvasRecordConfig } = vi.hoisted(() => ({
  createCanvasRecordConfig: vi.fn(() => ({
    recordCanvas: true,
    sampling: { canvas: 2 },
    dataURLOptions: { type: 'image/webp', quality: 0.6 },
  })),
}));
vi.mock('@bugsee/replay-canvas', () => ({ createCanvasRecordConfig }));

// A test-only contributed service token (an "extension").
const DemoExtToken = serviceToken<{ storeIsRegistered: boolean }>('demoExt');

// --- fakes ---------------------------------------------------------------------------------------

function fakeWindow() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const win = {
    // A real window IS the global scope: its navigator / performance / screen are the same objects the
    // tests stub on the globals. The traces read them from THIS window (never from the host globals).
    get navigator() {
      return (globalThis as { navigator?: unknown }).navigator;
    },
    get performance() {
      return (globalThis as { performance?: unknown }).performance;
    },
    get screen() {
      return (globalThis as { screen?: unknown }).screen;
    },
    addEventListener(type: string, listener: (event: Event) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: (event: Event) => void) {
      listeners.get(type)?.delete(listener);
    },
  };
  return {
    win,
    emit: (type: string, event: unknown) => {
      for (const l of [...(listeners.get(type) ?? [])]) {
        l(event as Event);
      }
    },
    count: (type: string) => listeners.get(type)?.size ?? 0,
  };
}

// A minimal DOM element for the viewtree snapshot (tagName + the surfaces describeTarget/readRect use).
const viewEl = (tag: string, extra: Record<string, unknown> = {}) => ({
  tagName: tag.toUpperCase(),
  id: '',
  getAttribute: () => null,
  closest: () => null,
  getBoundingClientRect: () => ({ x: 0, y: 0, width: 0, height: 0 }),
  children: [] as unknown[],
  ...extra,
});

// A document fake combining the input-capture listener surface with a viewtree-snapshottable body.
const fakeDocument = (body: unknown) => ({ ...fakeWindow().win, body }) as unknown as Document;

const probe: BrowserProbe = {
  // A real Chrome-on-macOS agent: the environment builder now derives the OS and the browser from
  // this, so a synthetic string would make every environment assertion below meaningless.
  userAgent: () =>
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
  uaDataPlatform: () => 'macOS',
  locale: () => 'en-US',
  utcOffsetMinutes: () => 0,
  screenWidth: () => 1280,
  screenHeight: () => 720,
  pixelRatio: () => 1,
  deviceMemoryBytes: () => undefined,
  cpuCount: () => undefined,
};

const jsonBody = (obj: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(obj));
// A transport that satisfies the full upload path (session → issue → signed PUT) and records calls.
function uploadTransport() {
  return vi.fn<HttpTransport>(async (url: string, _options: HttpRequestOptions = {}) => {
    if (url.endsWith('/v2/sessions')) {
      return { status: 200, headers: {}, body: jsonBody({ access_token: 'access' }) };
    }
    if (url.endsWith('/v2/issues')) {
      return {
        status: 200,
        headers: {},
        body: jsonBody({ endpoint: 'https://s3.test/put', issueId: 'i1', recordingId: 'r1' }),
      };
    }
    return { status: 200, headers: {}, body: new Uint8Array() } satisfies HttpResponse;
  });
}

// --- harness -------------------------------------------------------------------------------------

const clients: Bugsee[] = [];
const clientsStop = (): Array<Promise<boolean>> => clients.splice(0).map((c) => c.stop());
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  resetBrowserDeviceIdCache();
  vi.restoreAllMocks();
  registerReplay.mockClear(); // vi.fn call history isn't cleared by restoreAllMocks
  createCanvasRecordConfig.mockClear();
  canBuildCanvasWorker.mockReset();
  canBuildCanvasWorker.mockReturnValue(true);
  vi.unstubAllGlobals();
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

const launchTracked = async (token: string, options: BugseeLaunchOptions = {}) => {
  const client = await launch(token, options);
  clients.push(client);
  return client;
};

// Common injected seams: deterministic, no real network/perf; network capture off so the real
// fetch/XMLHttpRequest globals are never patched in unit tests.
const baseOptions = (over: Partial<BugseeLaunchOptions> = {}): BugseeLaunchOptions => ({
  window: fakeWindow().win,
  transport: uploadTransport(),
  systemProbe: probe,
  systemMetricsSampler: () => [{ name: 'ram_js_heap_used', value: 42 }],
  captureNetwork: false,
  persist: false, // tests opt in; the shipped default is on wherever IndexedDB exists
  deviceIdEnv: {
    localStorage: testDeviceIdLocalStorage(),
    randomUUID: () => TEST_DEVICE_ID,
    ...(over.deviceIdEnv ?? {}),
  },
  ...over,
});

const memStore = () => createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });

// An in-memory Web Locks fake (jsdom/node has no navigator.locks). Two sets, faithful to real `ifAvailable`
// semantics: `heldForever` = a LIVE instance's holdSelf lock; `inUse` = momentarily held during a
// recoverIfDead callback. A name in neither is "dead" (acquirable); `null` is yielded for a held/busy lock.
function fakeWebLocks(): LockManagerLike {
  const heldForever = new Set<string>();
  const inUse = new Set<string>();
  return {
    request(name, options, callback) {
      if (options.ifAvailable) {
        if (heldForever.has(name) || inUse.has(name)) return Promise.resolve(callback(null));
        inUse.add(name);
        return Promise.resolve(callback({ name })).finally(() => inUse.delete(name));
      }
      heldForever.add(name);
      void callback({ name });
      return new Promise<never>(() => {});
    },
  };
}

// The summary on the FIRST /v2/issues request body (request.json) — i.e. which bundle was delivered.
const issueSummary = (transport: ReturnType<typeof uploadTransport>): string | undefined => {
  const call = transport.mock.calls.find(([url]) => url.endsWith('/v2/issues'));
  if (call === undefined) return undefined;
  return (JSON.parse(String((call[1] as HttpRequestOptions).body)) as { summary?: string }).summary;
};

const drain = async (store: ReturnType<typeof createMemoryCaptureStore>, type: FileType) =>
  (await createCaptureExporter(store).drain()).get(type);

function bundleMemStore() {
  const map = new Map<string, Uint8Array>();
  const puts: string[] = [];
  const store: BundleStore = {
    put: (id, bytes) => {
      puts.push(id);
      map.set(id, bytes);
    },
    list: () => [...map.keys()],
    read: (id) => map.get(id),
    remove: (id) => {
      map.delete(id);
    },
  };
  return { store, map, puts };
}

const pendingBundle = (summary: string, reportId?: string): Uint8Array => {
  const request: RequestJson = {
    type: 'crash',
    summary,
    severity: Severity.Blocker,
    source: { type: 'crash', mechanism: 'uncaught' },
    created_on: '2026-06-02T00:00:00Z',
    environment: {
      platform: { type: 'web', version: '1' },
      runtime: { type: 'web', version: '' },
      sdk: { version: '0', type: 'javascript' },
    },
  };
  return serializeBundle({
    request,
    body: new Uint8Array([0x50, 0x4b, 1]),
    fileName: 'recovered.zip',
    // The incident this blob IS — what the durable frame records so recovery can reconcile it against a
    // still-pending report marker instead of guessing from set sizes.
    ...(reportId !== undefined ? { reportId } : {}),
  });
};

// An IDBFactory that fails EVERY `.open(brokenDbName, …)` (via onerror) while delegating every other
// database name to `real` untouched — simulates one discovery source's IndexedDB read failing.
function brokenDbFactory(real: IDBFactory, brokenDbName: string): IDBFactory {
  return {
    open: ((name: string, version?: number) => {
      if (name !== brokenDbName) {
        return real.open(name, version);
      }
      const request: Partial<IDBOpenDBRequest> & { error: DOMException | null } = { error: null };
      queueMicrotask(() => {
        request.error = new DOMException('forced failure', 'UnknownError');
        request.onerror?.call(request as IDBOpenDBRequest, new Event('error'));
      });
      return request as IDBOpenDBRequest;
    }) as IDBFactory['open'],
  } as unknown as IDBFactory;
}

describe('launch', () => {
  it('returns a launched client', async () => {
    const client = await launchTracked('tok', baseOptions({ captureStore: memStore() }));
    expect(client.isLaunched()).toBe(true);
  });

  it('sends no user-agent header: a script-set one forces a CORS preflight the collector does not allow', async () => {
    const transport = uploadTransport();
    const client = await launchTracked('tok', baseOptions({ transport, captureStore: memStore() }));
    await client.logException(new Error('boom'));

    const session = transport.mock.calls.find(([url]) => url.endsWith('/v2/sessions'));
    const headers = (session?.[1] as HttpRequestOptions).headers as Record<string, string>;
    expect(headers['x-app-token']).toBe('tok');
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain('user-agent');
  });

  it('registers the fetch transport as a resolvable service that internal-tags requests', async () => {
    const transport = uploadTransport();
    const client = await launchTracked('tok', baseOptions({ transport, captureStore: memStore() }));
    const svc = client.getService(TransportToken);
    expect(typeof svc).toBe('function');
    await svc('https://x.test/v2/sessions', { headers: { 'x-custom': 'keep' } });
    const lastCall = transport.mock.calls.at(-1);
    const headers = (lastCall?.[1] as HttpRequestOptions).headers;
    expect(headers?.['x-bugsee-internal']).toBe('1');
    expect(headers?.['x-custom']).toBe('keep'); // caller headers are MERGED, not replaced
  });

  it('uses the default fetch transport when none is injected', async () => {
    const client = await launchTracked(
      'tok',
      baseOptions({ transport: undefined, captureStore: memStore() }),
    );
    expect(typeof client.getService(TransportToken)).toBe('function');
  });

  it('wires an injected clock + scheduler and the default store/sampler when overrides are omitted', async () => {
    const fixedClock = { wallNow: () => 1000, monotonicNow: () => 0 };
    const calls: Array<{ cb: () => void; ms: number }> = [];
    const scheduler = {
      setInterval: (cb: () => void, ms: number) => {
        calls.push({ cb, ms });
        return 'h';
      },
      clearInterval: () => {},
    };
    const client = await launchTracked(
      'tok',
      baseOptions({
        captureStore: undefined, // → default in-memory store (+ its clock spread)
        systemMetricsSampler: undefined, // → default performance.memory sampler
        clock: fixedClock,
        scheduler,
      }),
    );
    expect(client.isLaunched()).toBe(true);
    expect(calls.length).toBeGreaterThan(0); // scheduler drove the capture-store tick / traces sampling
  });

  it('falls back to the global window, realBrowserProbe, and the default store when nothing is injected', async () => {
    const w = fakeWindow();
    vi.stubGlobal('window', w.win);
    vi.stubGlobal('navigator', { userAgent: 'Real-UA' });
    vi.stubGlobal('screen', { width: 100, height: 200 });
    const client = await launchTracked(
      'tok',
      baseOptions({
        window: undefined, // → global window
        systemProbe: undefined, // → realBrowserProbe
        captureStore: undefined, // → default in-memory store (no clock spread)
        systemMetricsSampler: undefined, // → default performance.memory sampler
      }),
    );
    expect(client.isLaunched()).toBe(true);
    expect(w.count('error')).toBe(1); // detection wired to the resolved global window
  });

  it('registers the systemProbe and captureStore as resolvable services', async () => {
    const store = memStore();
    const client = await launchTracked(
      'tok',
      baseOptions({ systemProbe: probe, captureStore: store }),
    );
    expect(client.getService(BrowserProbeToken)).toBe(probe);
    expect(client.getService(CaptureStoreToken)).toBe(store);
  });

  it('registers an injected bundleStore as the resolvable service (by identity)', async () => {
    const { store } = bundleMemStore();
    const client = await launchTracked(
      'tok',
      baseOptions({ bundleStore: store, captureStore: memStore() }),
    );
    expect(client.getService(BundleStoreToken)).toBe(store);
  });

  it('does not register bundleStore in in-memory mode', async () => {
    const client = await launchTracked(
      'tok',
      baseOptions({ persist: false, captureStore: memStore() }),
    );
    expect(() => client.getService(BundleStoreToken)).toThrow();
  });

  it('runs a carrier-contributed service manifest against the launched container', async () => {
    contributeServiceManifest((internal) => {
      internal.addService(
        defineService(DemoExtToken, () => ({
          storeIsRegistered: internal.getService(CaptureStoreToken) !== undefined,
        })),
      );
    });
    const client = await launchTracked('tok', baseOptions({ captureStore: memStore() }));
    expect(client.getService(DemoExtToken)).toEqual({ storeIsRegistered: true });
  });

  it('captures console output as log entries (captureLogs default on)', async () => {
    const store = memStore();
    await launchTracked('tok', baseOptions({ captureStore: store }));
    console.log('hello-from-browser-launch');
    const logs = await drain(store, 'log');
    expect(logs?.some((e) => JSON.stringify(e.data).includes('hello-from-browser-launch'))).toBe(
      true,
    );
  });

  // The console interceptor is built with the BROWSER's dialect-dispatching `parseStack`, not core's
  // V8-only default. `Error.captureStackTrace` exists on Firefox and Safari too, so a stack IS produced
  // there — just in the `fn@loc` dialect, which the V8 parser yields ZERO frames for, silently dropping
  // exactly the thing `console.trace()` is called for. Only a non-V8 stack can tell the two parsers apart.
  it('parses a console.trace stack in the Firefox/Safari dialect (the injected stackParser)', async () => {
    // `Error.captureStackTrace` is a V8 extension the DOM lib does not declare — cast to reach it (it is
    // the same object, so vi.restoreAllMocks() puts the real one back).
    const errorCtor = Error as unknown as { captureStackTrace: (target: object) => void };
    vi.spyOn(errorCtor, 'captureStackTrace').mockImplementation((target: object) => {
      (target as { stack?: string }).stack =
        'handler@https://app.test/x.js:4:2\n@https://app.test/y.js:9:1';
    });
    const store = memStore();
    await launchTracked('tok', baseOptions({ captureStore: store }));

    console.trace('traced-in-firefox');

    const logs = await drain(store, 'log');
    const message = String((logs?.[0]?.data as { message?: string }).message);
    expect(message).toContain('traced-in-firefox');
    expect(message).toContain('at handler (https://app.test/x.js:4:2)'); // frames recovered, not dropped
    expect(message).toContain('at <anonymous> (https://app.test/y.js:9:1)');
  });

  it('applies a log filter set on the returned client', async () => {
    const store = memStore();
    const client = await launchTracked('tok', baseOptions({ captureStore: store }));
    client.setLogEventFilter((e) => ({ ...e, message: e.message.replace('secret', '***') }));
    console.log('my secret data');
    const logs = await drain(store, 'log');
    expect(logs?.some((e) => JSON.stringify(e.data).includes('***'))).toBe(true);
    expect(logs?.some((e) => JSON.stringify(e.data).includes('secret'))).toBe(false);
  });

  it('does not capture console output when captureLogs is disabled', async () => {
    const store = memStore();
    await launchTracked('tok', baseOptions({ captureStore: store, captureLogs: false }));
    console.log('not-captured-by-browser-launch');
    expect(await drain(store, 'log')).toBeUndefined();
  });

  it('records the process_started system event on launch', async () => {
    const store = memStore();
    await launchTracked('tok', baseOptions({ captureStore: store }));
    const events = await drain(store, 'events.system');
    expect(events?.map((e) => (e.data as { name: string }).name)).toContain('process_started');
  });

  it('records a canvas context loss as a graphics_context_lost system event (the graphics source is wired into launch)', async () => {
    const store = memStore();
    const w = fakeWindow();
    const onError = vi.fn();
    await launchTracked(
      'tok',
      baseOptions({ window: w.win, captureStore: store, systemMetricsSampler: undefined, onError }),
    );
    const hostile = {
      get target(): never {
        throw new Error('hostile target');
      },
      statusMessage: 'gpu reset',
    };
    w.emit('webglcontextlost', hostile);
    expect(onError.mock.calls.map((c) => String(c[0]))).toContain('Error: hostile target');
    const events = ((await drain(store, 'events.system')) ?? []).map(
      (e) => e.data as { name: string; params?: unknown },
    );
    expect(events.find((e) => e.name === 'graphics_context_lost')?.params).toEqual({
      api: 'webgl',
      statusMessage: 'gpu reset',
    });
  });

  it('a page hidden at launch does not report UIApplicationDidEnterBackgroundNotification for a duplicate hidden visibilitychange', async () => {
    const store = memStore();
    const w = fakeWindow();
    const doc = fakeWindow();
    const docWin = { ...doc.win, visibilityState: 'hidden' };
    await launchTracked(
      'tok',
      baseOptions({
        window: w.win,
        document: docWin as unknown as Document,
        captureStore: store,
        systemMetricsSampler: undefined,
      }),
    );
    doc.emit('visibilitychange', {});
    const names = ((await drain(store, 'events.system')) ?? []).map(
      (e) => (e.data as { name: string }).name,
    );
    expect(names).not.toContain('UIApplicationDidEnterBackgroundNotification');
    expect(names).toContain('process_started');
  });

  it('ONE shared lifecycle tracker serves traces and events: a single listener per type; visibility reaches events.system via the injected document', async () => {
    const store = memStore();
    const w = fakeWindow();
    const doc = fakeWindow();
    const docWin = { ...doc.win, visibilityState: 'visible' };
    const client = await launchTracked(
      'tok',
      baseOptions({
        window: w.win,
        document: docWin as unknown as Document,
        captureStore: store,
        systemMetricsSampler: undefined,
      }),
    );
    // traces (orientation) AND the events source share ONE UiTracker (a single orientationchange listener);
    // online/offline are bound ONCE, by the domain ConnectivityTracker that both the connection trace and the
    // online/offline events subscribe to (the ApplicationTracker no longer binds them).
    expect(w.count('online')).toBe(1);
    expect(w.count('offline')).toBe(1);
    expect(w.count('orientationchange')).toBe(1);
    // The page starts visible, so only a REAL change to hidden is a background transition.
    docWin.visibilityState = 'hidden';
    doc.emit('visibilitychange', {});
    const names = ((await drain(store, 'events.system')) ?? []).map(
      (e) => (e.data as { name: string }).name,
    );
    expect(names).toContain('UIApplicationDidEnterBackgroundNotification');
    await client.stop();
    expect(w.count('online') + w.count('orientationchange')).toBe(0);
    expect(doc.count('visibilitychange')).toBe(0);
  });

  describe('launch goes through the ApplicationTracker registry', () => {
    const blockedDoc = () => {
      const doc = fakeWindow();
      const boom = new Error('visibilityState blocked');
      const state = { armed: false };
      Object.defineProperty(doc.win, 'visibilityState', {
        get() {
          if (state.armed) throw boom;
          return 'visible';
        },
      });
      return { doc, boom, state, document: doc.win as unknown as Document };
    };

    it('shares ONE tracker per document: a lookup for the launched document sees the launch listeners, not a second set', async () => {
      const w = fakeWindow();
      const { document } = blockedDoc();
      await launchTracked(
        'tok',
        baseOptions({ window: w.win, document, captureStore: memStore() }),
      );
      const before = w.count('pagehide');
      expect(before).toBeGreaterThan(0);
      const shared = applicationTrackerFor({ window: w.win as never, document });
      const off = shared.on('pagehide', () => {});
      expect(w.count('pagehide')).toBe(before); // the SAME tracker: one listener serves launch and this subscriber
      off();
    });

    it("the latest launch's onError becomes the reporter; a relaunch without one keeps it", async () => {
      const w = fakeWindow();
      const { doc, boom, state, document } = blockedDoc();
      const first = vi.fn();
      const second = vi.fn();
      // The tracker's own read fails only while the event is dispatched (launch itself reads the document too).
      const fireBlocked = () => {
        state.armed = true;
        try {
          doc.emit('visibilitychange', {});
        } catch {
          /* a real DOM dispatch never propagates a listener's throw */
        } finally {
          state.armed = false;
        }
      };
      const run = async (onError?: (e: unknown) => void) => {
        const client = await launch(
          'tok',
          baseOptions({
            window: w.win,
            document,
            captureStore: memStore(),
            ...(onError !== undefined ? { onError } : {}),
          }),
        );
        return client;
      };
      await (await run(first)).stop();
      await (await run(second)).stop();
      first.mockClear();
      second.mockClear();
      const live = await run(second);
      clients.push(live);
      fireBlocked();
      expect(second).toHaveBeenCalledWith(boom);
      expect(first).not.toHaveBeenCalledWith(boom);
      await live.stop();
      second.mockClear();
      const bare = await run(); // no onError: must NOT silence the earlier launch's sink
      clients.push(bare);
      fireBlocked();
      expect(second).toHaveBeenCalledWith(boom);
    });
  });

  describe('dark mode, freeze and resume events (from the injected window + document)', () => {
    const mkMedia = () => {
      const l = new Set<(e: { matches: boolean }) => void>();
      const thisSeen: unknown[] = [];
      return {
        thisSeen,
        l,
        matchMedia(this: unknown, _q: string) {
          thisSeen.push(this);
          return {
            matches: false,
            addEventListener: (_t: string, f: (e: { matches: boolean }) => void) => void l.add(f),
            removeEventListener: (_t: string, f: (e: { matches: boolean }) => void) =>
              void l.delete(f),
          };
        },
      };
    };
    const names = async (store: ReturnType<typeof memStore>) =>
      ((await drain(store, 'events.system')) ?? []).map(
        (e) => e.data as { name: string; params?: unknown },
      );

    it('records display_mode_changed from the injected window matchMedia, with the previous mode', async () => {
      const w = fakeWindow();
      const listeners = new Set<(e: { matches: boolean }) => void>();
      let standalone = false;
      Object.assign(w.win, {
        matchMedia(q: string) {
          return {
            get matches() {
              return standalone && q === '(display-mode: standalone)';
            },
            addEventListener: (_t: string, f: (e: { matches: boolean }) => void) =>
              void listeners.add(f),
            removeEventListener: (_t: string, f: (e: { matches: boolean }) => void) =>
              void listeners.delete(f),
          };
        },
      });
      const store = memStore();
      const client = await launchTracked(
        'tok',
        baseOptions({ window: w.win, captureStore: store }),
      );
      standalone = true;
      for (const f of [...listeners]) f({ matches: true });
      expect((await names(store)).filter((e) => e.name === 'display_mode_changed')).toEqual([
        expect.objectContaining({
          name: 'display_mode_changed',
          params: { mode: 'standalone', previousMode: 'browser' },
        }),
      ]);
      await client.stop();
      expect(listeners.size).toBe(0);
    });

    it('records DarkModeChanged from the injected window matchMedia (bound to it), and removes the listener on stop', async () => {
      const w = fakeWindow();
      const m = mkMedia();
      Object.assign(w.win, { matchMedia: m.matchMedia });
      const store = memStore();
      const client = await launchTracked(
        'tok',
        baseOptions({ window: w.win, captureStore: store }),
      );
      expect(m.thisSeen).toHaveLength(12); // dark: baseline read + watch (2); display mode: 3 queries x (baseline read + watch + previous-mode read) (9); displays: the (pointer: coarse) watch (1)
      expect(m.thisSeen.every((t) => t === w.win)).toBe(true); // always called as a method of ITS window
      for (const f of [...m.l]) f({ matches: true });
      expect((await names(store)).filter((e) => e.name === 'DarkModeChanged')).toEqual([
        expect.objectContaining({ name: 'DarkModeChanged', params: { dark: true } }),
      ]);
      await client.stop();
      expect(m.l.size).toBe(0);
    });

    it('a window without matchMedia emits no dark-mode event (silently), never falls back to the host global, and still starts input', async () => {
      const hostCalls: string[] = [];
      vi.stubGlobal('matchMedia', (q: string) => {
        hostCalls.push(q);
        return {};
      });
      try {
        const store = memStore();
        const doc = fakeWindow();
        const onError = vi.fn();
        const client = await launchTracked(
          'tok',
          baseOptions({
            document: doc.win as unknown as Document,
            captureStore: store,
            onError,
          }),
        );
        expect(hostCalls).toEqual([]); // the host's matchMedia is never consulted
        expect(onError).not.toHaveBeenCalled(); // absence is not a failure
        expect(doc.count('pointerdown')).toBeGreaterThan(0); // input capture started (document-bound)
        expect((await names(store)).map((e) => e.name)).not.toContain('DarkModeChanged');
        await client.stop();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('a window whose matchMedia getter or call throws never fails launch (reported)', async () => {
      for (const kind of ['getter', 'call']) {
        const w = fakeWindow();
        if (kind === 'getter') {
          Object.defineProperty(w.win, 'matchMedia', {
            get(): never {
              throw new Error('matchMedia blocked');
            },
          });
        } else {
          Object.assign(w.win, {
            matchMedia() {
              throw new Error('matchMedia blocked');
            },
          });
        }
        const onError = vi.fn();
        const store = memStore();
        const client = await launchTracked(
          'tok',
          baseOptions({ window: w.win, captureStore: store, onError }),
        );
        expect(
          onError.mock.calls.map((c) => (c[0] as Error).message),
          kind,
        ).toContain('matchMedia blocked');
        // the other signals still started despite the failure
        expect(
          (await names(store)).map((e) => e.name),
          kind,
        ).toContain('process_started');
        await client.stop(); // one launch per process: release it before the next iteration
      }
    });

    it('records freeze and resume from the injected DOCUMENT (a window listener never sees them)', async () => {
      const w = fakeWindow();
      const doc = fakeWindow();
      const store = memStore();
      await launchTracked(
        'tok',
        baseOptions({
          window: w.win,
          document: doc.win as unknown as Document,
          captureStore: store,
        }),
      );
      w.emit('freeze', {});
      expect((await names(store)).map((e) => e.name)).not.toContain('freeze');
      doc.emit('freeze', {});
      doc.emit('resume', {});
      const got = (await names(store)).map((e) => e.name);
      expect(got).toEqual(expect.arrayContaining(['freeze', 'resume']));
    });
  });

  // Re-pointed from "captures a document interaction (click) as an events.user entry". What that test
  // was really protecting: launch() actually WIRES the DOM input source into the client, so a real
  // document interaction lands in the bundle. That still matters — but the stream it lands in was the
  // defect: `events.user` is the app's own `client.event()` stream and SDK capture must stay out of it.
  it('captures a document interaction (pointer press) as an `input` entry', async () => {
    const store = memStore();
    const doc = fakeWindow();
    await launchTracked(
      'tok',
      baseOptions({ captureStore: store, document: doc.win as unknown as Document }),
    );
    doc.emit('pointerdown', {
      pointerId: 1,
      pointerType: 'mouse',
      target: {
        tagName: 'BUTTON',
        getAttribute: () => null,
        closest: () => null,
        matches: () => false,
        textContent: 'Buy',
      },
      clientX: 3,
      clientY: 4,
      button: 0,
      pressure: 0.5,
    });
    const events = await drain(store, 'input');
    expect(events).toHaveLength(1);
    const data = events?.[0]?.data as Record<string, unknown>;
    expect(data).toMatchObject({
      type: 'begin',
      x: 3,
      y: 4,
      tool: 2, // mouse
      button: 0,
      view_tag: 'button',
      target: { text: 'Buy', selector: 'button' },
    });
    expect(typeof data.timestamp).toBe('number');
  });

  // THE SEPARATION, end to end through launch(): after this change `events.user.json` may contain
  // client.event() output and NOTHING else. A regression here is the whole bug coming back.
  it('keeps events.user for client.event() ONLY — captured interactions never land there', async () => {
    const store = memStore();
    const doc = fakeWindow();
    const client = await launchTracked(
      'tok',
      baseOptions({ captureStore: store, document: doc.win as unknown as Document }),
    );
    const el = {
      tagName: 'BUTTON',
      getAttribute: () => null,
      closest: () => null,
      matches: () => false,
    };
    doc.emit('pointerdown', {
      pointerId: 1,
      pointerType: 'touch',
      target: el,
      clientX: 1,
      clientY: 2,
      button: 0,
      pressure: 1,
    });
    doc.emit('pointerup', {
      pointerId: 1,
      pointerType: 'touch',
      target: el,
      clientX: 1,
      clientY: 2,
      button: 0,
      pressure: 0,
    });
    doc.emit('keydown', { target: el, key: 'Enter' });
    client.event('checkout_started', { total: 42 });

    const userEvents = await drain(store, 'events.user');
    expect(userEvents?.map((e) => e.data)).toMatchObject([
      { name: 'checkout_started', params: { total: 42 } },
    ]);
    // Nothing SDK-captured leaked in: no interaction vocabulary anywhere in the user stream.
    const asJson = JSON.stringify(userEvents?.map((e) => e.data));
    for (const marker of ['begin', 'end', 'change', 'view_tag', 'tool', 'Enter']) {
      expect(asJson).not.toContain(marker);
    }
    // ...and the interactions are all present on the input stream instead.
    const input = await drain(store, 'input');
    expect(input?.map((e) => (e.data as { type: string }).type)).toStrictEqual([
      'begin',
      'end',
      'keydown', // the keydown
    ]);
  });

  // THE SECOND SEPARATION: `change`/`submit`/`focus` are STATE-CHANGE signals, not device input. They
  // are not (and cannot be) members of Android's InputEventStage, every consumer discarded them off the
  // input stream, and Android routes its own recognised-interaction breadcrumbs through the gesture
  // dispatcher → BreadcrumbInputGesture. They now land on `breadcrumbs`, in that producer's shape.
  it('routes change / submit / focus to ui.* breadcrumbs, never to the input stream', async () => {
    const store = memStore();
    const doc = fakeWindow();
    await launchTracked(
      'tok',
      baseOptions({ captureStore: store, document: doc.win as unknown as Document }),
    );
    const field = {
      tagName: 'INPUT',
      id: 'qty',
      type: 'number',
      getAttribute: (n: string) => (n === 'class' ? 'field' : null),
      closest: () => null,
      matches: () => false,
    };
    const form = {
      tagName: 'FORM',
      id: 'checkout',
      getAttribute: () => null,
      closest: () => null,
      matches: () => false,
    };
    doc.emit('focusin', { target: field });
    doc.emit('change', { target: field });
    doc.emit('submit', { target: form });

    const crumbs = await drain(store, 'breadcrumbs');
    expect(crumbs?.map((e) => e.data)).toStrictEqual([
      {
        type: 'user',
        category: 'ui.focus',
        level: 'info',
        timestamp: expect.any(Number),
        data: { 'view.id': 'qty', 'view.class': 'field', 'view.tag': 'input' },
      },
      {
        type: 'user',
        category: 'ui.change',
        level: 'info',
        timestamp: expect.any(Number),
        data: { 'view.id': 'qty', 'view.class': 'field', 'view.tag': 'input' },
      },
      {
        type: 'user',
        category: 'ui.submit',
        level: 'info',
        timestamp: expect.any(Number),
        data: { 'view.id': 'checkout', 'view.tag': 'form' },
      },
    ]);
    // Not on the input stream, and not on the application's own user streams.
    expect(await drain(store, 'input')).toBeUndefined();
    expect(await drain(store, 'events.user')).toBeUndefined();
  });

  it('records a CSP violation as a sanitized csp.violation breadcrumb, never its sample', async () => {
    const store = memStore();
    const doc = fakeWindow();
    await launchTracked(
      'tok',
      baseOptions({ captureStore: store, document: doc.win as unknown as Document }),
    );
    const violation = {
      effectiveDirective: 'script-src-elem',
      blockedURI: 'https://cdn.example.com/lib.js?token=abc',
      disposition: 'enforce',
      sourceFile: 'https://app.example.com/main.js',
      lineNumber: 3,
      columnNumber: 9,
      statusCode: 200,
      sample: 'secret inline code',
    };
    doc.emit('securitypolicyviolation', violation);
    doc.emit('securitypolicyviolation', violation); // the same violation again: deduped
    const crumbs = await drain(store, 'breadcrumbs');
    expect(crumbs?.map((e) => e.data)).toStrictEqual([
      expect.objectContaining({
        category: 'csp.violation',
        level: 'error',
        data: {
          effectiveDirective: 'script-src-elem',
          blockedURI: 'https://cdn.example.com/lib.js?token=%3Credacted%3E',
          disposition: 'enforce',
          sourceFile: 'https://app.example.com/main.js',
          lineNumber: 3,
          columnNumber: 9,
          statusCode: 200,
        },
      }),
    ]);
    expect(JSON.stringify(crumbs)).not.toContain('secret inline code');
  });

  describe('service worker events', () => {
    it('records a window messageerror (origin only) and a controller change as events.system, and honours captureSystemEvents', async () => {
      const sw = fakeWindow();
      const store = memStore();
      const win = fakeWindow();
      Object.defineProperty(win.win, 'navigator', { get: () => ({ serviceWorker: sw.win }) });
      await launchTracked(
        'tok',
        baseOptions({ captureStore: store, window: win.win as unknown as Window }),
      );
      win.emit('messageerror', { isTrusted: true, origin: 'https://x.test', data: 'SECRET' });
      sw.emit('controllerchange', {});
      const events = (await drain(store, 'events.system'))?.map((e) => e.data) as Array<{
        name: string;
        params?: unknown;
      }>;
      expect(
        events.filter((e) => e.name.startsWith('sw_') || e.name.startsWith('message_')),
      ).toEqual([
        {
          timestamp: expect.any(Number),
          name: 'message_deserialize_failed',
          params: { target: 'window', origin: 'https://x.test' },
        },
        { timestamp: expect.any(Number), name: 'sw_controller_changed', params: {} },
      ]);
      expect(JSON.stringify(events)).not.toContain('SECRET');
    });

    it('records nothing, and installs no listener, with captureSystemEvents off', async () => {
      const store = memStore();
      const win = fakeWindow();
      await launchTracked(
        'tok',
        baseOptions({
          captureStore: store,
          window: win.win as unknown as Window,
          captureSystemEvents: false,
        }),
      );
      expect(win.count('messageerror')).toBe(0);
    });

    it('forwards the source errors to the launch onError', async () => {
      const sw = Object.assign(fakeWindow().win, {
        getRegistrations: () => Promise.reject(new Error('sw-boom')),
      });
      const win = fakeWindow();
      Object.defineProperty(win.win, 'navigator', { get: () => ({ serviceWorker: sw }) });
      const onError = vi.fn();
      await launchTracked(
        'tok',
        baseOptions({ captureStore: memStore(), window: win.win as unknown as Window, onError }),
      );
      await new Promise((r) => setTimeout(r, 0));
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'sw-boom' }));
    });
  });

  it('records print, picture-in-picture, fullscreen and screen state as breadcrumbs, and none during a blackout', async () => {
    const store = memStore();
    const doc = fakeWindow();
    const win = fakeWindow();
    const screenFake = fakeWindow();
    const screen = Object.assign(screenFake.win, { isExtended: false });
    Object.defineProperty(win.win, 'screen', { get: () => screen });
    const client = await launchTracked(
      'tok',
      baseOptions({
        captureStore: store,
        document: doc.win as unknown as Document,
        window: win.win as unknown as Window,
      }),
    );
    win.emit('beforeprint', {});
    const el = { tagName: 'VIDEO', id: 'player' };
    doc.emit('enterpictureinpicture', { target: el });
    (doc.win as unknown as { fullscreenElement: unknown }).fullscreenElement = el;
    doc.emit('fullscreenchange', { target: el });
    screen.isExtended = true;
    screenFake.emit('change', {});
    client.startBlackout();
    win.emit('afterprint', {});
    doc.emit('leavepictureinpicture', { target: el });
    client.endBlackout();
    const crumbs = await drain(store, 'breadcrumbs');
    const cats = crumbs?.map((e) => (e.data as { category: string }).category);
    expect(cats).toEqual(
      expect.arrayContaining(['ui.print', 'ui.pip', 'ui.fullscreen', 'display.extended']),
    );
    expect(cats?.filter((c) => c === 'ui.print')).toHaveLength(1); // the blackout one is dropped
    expect(cats?.filter((c) => c === 'ui.pip')).toHaveLength(1);
    expect(JSON.stringify(crumbs)).toContain('"view.id":"player"');
  });

  it('with captureInteractions:false the element-bearing UI-state crumbs (pip, fullscreen) are dropped but print and display.extended stay', async () => {
    const store = memStore();
    const doc = fakeWindow();
    const win = fakeWindow();
    const screenFake = fakeWindow();
    const screen = Object.assign(screenFake.win, { isExtended: false });
    Object.defineProperty(win.win, 'screen', { get: () => screen });
    await launchTracked(
      'tok',
      baseOptions({
        captureStore: store,
        captureInteractions: false,
        document: doc.win as unknown as Document,
        window: win.win as unknown as Window,
      }),
    );
    const el = { tagName: 'VIDEO', id: 'player' };
    win.emit('beforeprint', {});
    doc.emit('enterpictureinpicture', { target: el });
    (doc.win as unknown as { fullscreenElement: unknown }).fullscreenElement = el;
    doc.emit('fullscreenchange', { target: el });
    screen.isExtended = true;
    screenFake.emit('change', {});
    const crumbs = await drain(store, 'breadcrumbs');
    expect(crumbs?.map((e) => (e.data as { category: string }).category)).toEqual([
      'ui.print',
      'display.extended',
    ]);
    expect(JSON.stringify(crumbs)).not.toContain('player');
  });

  it('reports a window whose screen read throws through onError, and still launches', async () => {
    const win = fakeWindow();
    Object.defineProperty(win.win, 'screen', {
      get() {
        throw new Error('blocked screen');
      },
    });
    const onError = vi.fn();
    await launchTracked(
      'tok',
      baseOptions({ captureStore: memStore(), window: win.win as unknown as Window, onError }),
    );
    expect(
      onError.mock.calls.filter((c) => (c[0] as Error)?.message === 'blocked screen').length,
    ).toBe(3); // the UI-state source's own report is one of them (other readers of window.screen report too)
  });

  describe('captureCookieChanges (opt-in)', () => {
    const cookieStoreOn = () => {
      const listeners = new Set<(event: unknown) => void>();
      return {
        store: {
          addEventListener: (_t: string, l: (event: unknown) => void) => listeners.add(l),
          removeEventListener: (_t: string, l: (event: unknown) => void) => listeners.delete(l),
        },
        fire: (event: unknown) => {
          for (const l of [...listeners]) l(event);
        },
        count: () => listeners.size,
      };
    };
    const change = {
      changed: [{ name: 'theme', value: 'LEAKY-VALUE', path: '/', expires: null }],
      deleted: [],
    };

    it('records cookie names (never values) when on', async () => {
      const store = memStore();
      const w = fakeWindow();
      const cs = cookieStoreOn();
      Object.assign(w.win, { cookieStore: cs.store });
      await launchTracked(
        'tok',
        baseOptions({
          captureStore: store,
          carrier: {},
          window: w.win as never,
          captureCookieChanges: true,
        }),
      );
      cs.fire(change);
      const crumbs = await drain(store, 'breadcrumbs');
      expect(crumbs?.map((e) => (e.data as { category: string }).category)).toContain(
        'cookie.change',
      );
      expect(JSON.stringify(crumbs)).toContain('theme');
      expect(JSON.stringify(crumbs)).not.toContain('LEAKY-VALUE');
    });

    it('shares the source on the launch carrier and reports a throwing cookieStore through onError', async () => {
      const carrier = {};
      const w = fakeWindow();
      const cs = cookieStoreOn();
      Object.assign(w.win, { cookieStore: cs.store });
      await launchTracked(
        'tok',
        baseOptions({
          captureStore: memStore(),
          carrier,
          window: w.win as never,
          captureCookieChanges: true,
        }),
      );
      expect(getCarrier(carrier).interceptors.get('browser-cookie-changes')).toBeDefined();
      const onError = vi.fn();
      const hostile = fakeWindow();
      Object.defineProperty(hostile.win, 'cookieStore', {
        get() {
          throw new Error('blocked');
        },
      });
      await launchTracked(
        'tok',
        baseOptions({
          captureStore: memStore(),
          carrier: {},
          window: hostile.win as never,
          captureCookieChanges: true,
          onError,
        }),
      );
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'blocked' }));
    });

    it('is off by default, and for a non-boolean value', async () => {
      for (const extra of [{}, { captureCookieChanges: 'yes' as unknown as boolean }]) {
        const w = fakeWindow();
        const cs = cookieStoreOn();
        Object.assign(w.win, { cookieStore: cs.store });
        await launchTracked(
          'tok',
          baseOptions({ captureStore: memStore(), window: w.win as never, ...extra }),
        );
        expect(cs.count()).toBe(0);
      }
    });

    it('self-skips on a window without cookieStore', async () => {
      const w = fakeWindow();
      const onError = vi.fn();
      await expect(
        launchTracked(
          'tok',
          baseOptions({
            captureStore: memStore(),
            window: w.win as never,
            captureCookieChanges: true,
            onError,
          }),
        ),
      ).resolves.toBeDefined();
      expect(onError).not.toHaveBeenCalled();
    });
  });

  describe('captureMediaHealth (opt-in)', () => {
    const fakeDocument = () => {
      const w = fakeWindow();
      return { w, doc: w.win as unknown as Document };
    };
    const emitOn = (w: ReturnType<typeof fakeWindow>, type: string) =>
      w.emit(type, {
        isTrusted: true,
        target: {
          tagName: 'VIDEO',
          id: 'hero',
          currentSrc: 'https://cdn.example.com/v.mp4?token=LEAKYTOKEN123456',
          getAttribute: () => null,
          closest: () => null,
        },
      });

    it('records media stalls with a sanitized source when on', async () => {
      const store = memStore();
      const { w, doc } = fakeDocument();
      const carrier = {};
      await launchTracked(
        'tok',
        baseOptions({ captureStore: store, carrier, document: doc, captureMediaHealth: true }),
      );
      expect(getCarrier(carrier).interceptors.get('browser-media-health')).toBeDefined();
      emitOn(w, 'stalled');
      const crumbs = await drain(store, 'breadcrumbs');
      const json = JSON.stringify(crumbs);
      expect(json).toContain('media.stall');
      // the test launch has `captureNetwork` off, so the address is hidden along with it (the veto covers media addresses)
      expect(json).not.toContain('cdn.example.com');
      expect(json).not.toContain('LEAKYTOKEN123456');
    });

    it('is off by default, and for a non-boolean value', async () => {
      for (const extra of [{}, { captureMediaHealth: 'yes' as unknown as boolean }]) {
        const { w, doc } = fakeDocument();
        const store = memStore();
        await launchTracked(
          'tok',
          baseOptions({ captureStore: store, document: doc, carrier: {}, ...extra }),
        );
        emitOn(w, 'stalled');
        expect(JSON.stringify((await drain(store, 'breadcrumbs')) ?? [])).not.toContain(
          'media.stall',
        );
      }
    });

    it('honours the network veto: captureNetwork false and a filter hide the media address and the error text', async () => {
      const launchWith = async (extra: Partial<BugseeLaunchOptions>) => {
        const store = memStore();
        const { w, doc } = fakeDocument();
        const client = await launchTracked(
          'tok',
          baseOptions({
            captureStore: store,
            document: doc,
            carrier: {},
            captureMediaHealth: true,
            ...extra,
          }),
        );
        return { store, w, client };
      };
      const fire = (w: ReturnType<typeof fakeWindow>) =>
        w.emit('error', {
          isTrusted: true,
          target: {
            tagName: 'VIDEO',
            currentSrc: 'https://payroll.corp.internal/v.mp4',
            error: { code: 4, message: 'cannot load https://payroll.corp.internal/v.mp4' },
            getAttribute: () => null,
            closest: () => null,
          },
        });
      const off = await launchWith({ captureNetwork: false });
      fire(off.w);
      const offText = JSON.stringify(await drain(off.store, 'breadcrumbs'));
      expect(offText).toContain('media.error');
      expect(offText).not.toContain('payroll.corp.internal');

      const open = await launchWith({ captureNetwork: true }); // no filter: the address is reported (sanitized)
      fire(open.w);
      expect(JSON.stringify(await drain(open.store, 'breadcrumbs'))).toContain(
        'payroll.corp.internal',
      );

      const probes: Array<Record<string, unknown>> = [];
      const probed = await launchWith({ captureNetwork: true });
      probed.client.setNetworkEventFilter((e) => {
        probes.push(e as unknown as Record<string, unknown>);
        return e;
      });
      fire(probed.w);
      fire(probed.w);
      expect(probes).toHaveLength(2);
      expect(probes[0]).toMatchObject({
        mechanism: 'fetch',
        method: 'GET',
        type: 'error',
        customError: 'media playback',
        custom: { error: 'media' },
        url: 'https://payroll.corp.internal/v.mp4',
      });
      expect(probes[0]?.id).not.toBe(probes[1]?.id); // unique per address, so a filter that remembers vetoed ids cannot over-hide
      probed.client.setNetworkEventFilter(null as never);

      const vetoed = await launchWith({ captureNetwork: true });
      vetoed.client.setNetworkEventFilter((e) =>
        String((e as { url?: unknown }).url).includes('payroll') ? null : e,
      );
      fire(vetoed.w);
      const vetoText = JSON.stringify(await drain(vetoed.store, 'breadcrumbs'));
      expect(vetoText).toContain('media.error');
      expect(vetoText).not.toContain('payroll.corp.internal');

      const rewritten = await launchWith({ captureNetwork: true });
      rewritten.client.setNetworkEventFilter((e) => ({ ...e, url: 'https://redacted.example/x' }));
      fire(rewritten.w);
      const rewrittenText = JSON.stringify(await drain(rewritten.store, 'breadcrumbs'));
      expect(rewrittenText).toContain('redacted.example');
      expect(rewrittenText).not.toContain('payroll.corp.internal'); // not even in the quoted error text
      rewritten.client.setNetworkEventFilter(null as never);
    });

    it('self-skips without a document', async () => {
      const onError = vi.fn();
      const carrier = {};
      await expect(
        launchTracked(
          'tok',
          baseOptions({ captureStore: memStore(), carrier, captureMediaHealth: true, onError }),
        ),
      ).resolves.toBeDefined();
      expect(onError).not.toHaveBeenCalled();
      expect(getCarrier(carrier).interceptors.get('browser-media-health')).toBeUndefined();
    });
  });

  describe('captureWebRtc (opt-in, #515)', () => {
    class FakePc {
      connectionState = 'new';
      iceConnectionState = 'new';
      readonly listeners = new Map<string, Array<(event: unknown) => void>>();
      addEventListener(type: string, l: (event: unknown) => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), l]);
      }
      removeEventListener() {}
      fire(type: string, event: unknown = {}) {
        for (const l of this.listeners.get(type) ?? []) l(event);
      }
      getStats() {
        return Promise.resolve(
          new Map<string, unknown>([
            [
              'p',
              {
                type: 'candidate-pair',
                state: 'succeeded',
                nominated: true,
                currentRoundTripTime: 0.05,
                availableOutgoingBitrate: 2000,
                localCandidateId: '192.168.1.9',
              },
            ],
          ]),
        );
      }
    }
    const withPc = () => {
      const w = fakeWindow();
      Object.assign(w.win, { RTCPeerConnection: FakePc });
      return w;
    };
    const makePc = (win: object) =>
      new (win as { RTCPeerConnection: typeof FakePc }).RTCPeerConnection();

    it('records breadcrumbs without addresses and the webrtc_* traces when on', async () => {
      const store = memStore();
      const w = withPc();
      await launchTracked(
        'tok',
        baseOptions({
          captureStore: store,
          systemMetricsSampler: undefined,
          carrier: {},
          window: w.win as never,
          captureWebRtc: true,
        }),
      );
      const pc = makePc(w.win);
      pc.fire('icecandidateerror', {
        errorCode: 701,
        url: 'turn:203.0.113.9:3478',
        address: '192.168.1.9',
        port: 5000,
      });
      pc.connectionState = 'connected';
      pc.fire('connectionstatechange');
      await new Promise((r) => setTimeout(r, 0));
      const crumbs = await drain(store, 'breadcrumbs');
      const categories = crumbs?.map((e) => (e.data as { category: string }).category);
      expect(categories).toContain('webrtc.ice_error');
      expect(categories).toContain('webrtc.connection');
      // Match the port as a whole number (`\b`): the crumb's wall-clock `timestamp` is digits too and can
      // contain "5000" (#676).
      expect(JSON.stringify(crumbs)).not.toMatch(/192\.168|203\.0\.113|\b5000\b/);
      const traces = (await drain(store, 'traces.system'))?.map(
        (e) => e.data as { name: string; value: unknown },
      );
      expect(traces).toContainEqual(expect.objectContaining({ name: 'webrtc_rtt_ms', value: 50 }));
      expect(traces).toContainEqual(
        expect.objectContaining({ name: 'webrtc_outgoing_bitrate_bps', value: 2000 }),
      );
    });

    it('is off by default and for a non-boolean value: the constructor is untouched', async () => {
      for (const extra of [{}, { captureWebRtc: 'yes' as unknown as boolean }]) {
        const w = withPc();
        await launchTracked(
          'tok',
          baseOptions({ captureStore: memStore(), window: w.win as never, ...extra }),
        );
        expect((w.win as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection).toBe(FakePc);
      }
    });

    it('breadcrumbs alone (no system traces) still observe the connections', async () => {
      const store = memStore();
      const w = withPc();
      await launchTracked(
        'tok',
        baseOptions({
          captureStore: store,
          window: w.win as never,
          captureWebRtc: true,
          captureSystemTraces: false,
        }),
      );
      expect((w.win as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection).not.toBe(
        FakePc,
      );
      const pc = makePc(w.win);
      pc.connectionState = 'failed';
      pc.fire('connectionstatechange');
      const crumbs = await drain(store, 'breadcrumbs');
      expect(crumbs?.map((e) => (e.data as { category: string }).category)).toContain(
        'webrtc.connection',
      );
    });

    it('does not wrap the constructor when neither breadcrumbs nor system traces are captured', async () => {
      const w = withPc();
      await launchTracked(
        'tok',
        baseOptions({
          captureStore: memStore(),
          window: w.win as never,
          captureWebRtc: true,
          captureBreadcrumbs: false,
          captureSystemTraces: false,
        }),
      );
      expect((w.win as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection).toBe(FakePc);
    });

    it('shares the source on the carrier, skips the traces under a systemMetricsSampler, and self-skips without RTCPeerConnection', async () => {
      const carrier = {};
      const w = withPc();
      const store = memStore();
      await launchTracked(
        'tok',
        baseOptions({
          captureStore: store,
          carrier,
          window: w.win as never,
          systemMetricsSampler: () => [{ name: 'ram_js_heap_used', value: 1 }],
          captureWebRtc: true,
        }),
      );
      expect(getCarrier(carrier).interceptors.get('browser-webrtc')).toBeDefined();
      const pc = makePc(w.win);
      pc.connectionState = 'connected';
      pc.fire('connectionstatechange');
      await new Promise((r) => setTimeout(r, 0));
      const names = ((await drain(store, 'traces.system')) ?? []).map(
        (e) => (e.data as { name: string }).name,
      );
      expect(names.length).toBeGreaterThan(0); // the sampler's own trace is there
      expect(names.filter((n) => n.startsWith('webrtc_'))).toEqual([]);
      const bare = fakeWindow();
      const onError = vi.fn();
      await launchTracked(
        'tok',
        baseOptions({
          captureStore: memStore(),
          carrier: {},
          window: bare.win as never,
          captureWebRtc: true,
          onError,
        }),
      );
      expect(onError).not.toHaveBeenCalled();
    });
  });

  it('records buffered deprecation/intervention reports as breadcrumbs, and leaves csp-violation reports to the DOM source', async () => {
    const instances: Array<{ cb: (reports: unknown[]) => void; disconnect: () => void }> = [];
    class FakeObserver {
      cb: (reports: unknown[]) => void;
      constructor(cb: (reports: unknown[]) => void) {
        this.cb = cb;
        instances.push(this);
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ReportingObserver', FakeObserver);
    const store = memStore();
    await launchTracked('tok', baseOptions({ captureStore: store }));
    instances[0]?.cb([
      {
        type: 'deprecation',
        body: {
          id: 'Old',
          message: 'old api',
          sourceFile: 'https://a.example.com/x.js?token=abc',
          lineNumber: 1,
          columnNumber: 2,
        },
      },
      { type: 'intervention', body: { id: 'NoAlert', message: 'alert blocked' } },
      { type: 'csp-violation', body: { message: 'csp' } },
    ]);
    const crumbs = await drain(store, 'breadcrumbs');
    expect(crumbs?.map((e) => (e.data as { category?: string }).category)).toStrictEqual([
      'browser.deprecation',
      'browser.intervention',
    ]);
    expect(JSON.stringify(crumbs)).not.toContain('abc');
  });

  it('disconnects the ReportingObserver when the client stops', async () => {
    const disconnect = vi.fn();
    class FakeObserver {
      observe() {}
      disconnect = disconnect;
    }
    vi.stubGlobal('ReportingObserver', FakeObserver);
    const client = await launchTracked('tok', baseOptions({ captureStore: memStore() }));
    expect(disconnect).not.toHaveBeenCalled();
    await client.stop();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('records no browser report when captureBreadcrumbs is off', async () => {
    const instances: Array<{ cb: (reports: unknown[]) => void }> = [];
    class FakeObserver {
      cb: (reports: unknown[]) => void;
      constructor(cb: (reports: unknown[]) => void) {
        this.cb = cb;
        instances.push(this);
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ReportingObserver', FakeObserver);
    const store = memStore();
    await launchTracked('tok', baseOptions({ captureStore: store, captureBreadcrumbs: false }));
    expect(instances).toHaveLength(0); // the gate: no observer is built at all
    expect(await drain(store, 'breadcrumbs')).toBeUndefined();
  });

  it('records the page activation and a failed Navigation API navigation as sanitized breadcrumbs', async () => {
    const store = memStore();
    const w = fakeWindow();
    const navListeners = new Map<string, Array<(event: unknown) => void>>();
    const navigation = {
      activation: {
        navigationType: 'reload',
        from: { url: 'https://app.example.com/a?token=abc123' },
        entry: { url: 'https://app.example.com/b' },
      },
      addEventListener(type: string, l: (event: unknown) => void) {
        navListeners.set(type, [...(navListeners.get(type) ?? []), l]);
      },
      removeEventListener() {},
    };
    const carrier = {};
    await launchTracked(
      'tok',
      baseOptions({
        captureStore: store,
        carrier,
        window: { ...w.win, navigation } as unknown as Window,
      }),
    );
    // shared on the launch's carrier, not the process default
    expect(getCarrier(carrier).interceptors.get('browser-navigation-api')).toBeDefined();
    for (const l of navListeners.get('navigate') ?? []) {
      l({ destination: { url: 'https://app.example.com/pay?code=sekret' } });
    }
    for (const l of navListeners.get('navigateerror') ?? []) {
      l({ error: new TypeError('route handler rejected') });
    }
    const crumbs = await drain(store, 'breadcrumbs');
    const nav = crumbs
      ?.map((e) => e.data)
      .filter((d) => String((d as { category?: string }).category).startsWith('navigation.'));
    expect(nav).toStrictEqual([
      expect.objectContaining({
        category: 'navigation.activation',
        data: {
          navigationType: 'reload',
          from: 'https://app.example.com/a?token=%3Credacted%3E',
          entry: 'https://app.example.com/b',
        },
      }),
      expect.objectContaining({
        category: 'navigation.error',
        data: {
          destination: 'https://app.example.com/pay?code=%3Credacted%3E',
          errorName: 'TypeError',
          message: 'route handler rejected',
        },
      }),
    ]);
    expect(JSON.stringify(crumbs)).not.toContain('sekret');
    expect(JSON.stringify(crumbs)).not.toContain('abc123');
  });

  it('records no navigation breadcrumbs when captureBreadcrumbs is off', async () => {
    const store = memStore();
    const w = fakeWindow();
    const navigation = {
      activation: {
        navigationType: 'reload',
        from: null,
        entry: { url: 'https://app.example.com/' },
      },
      addEventListener() {},
      removeEventListener() {},
    };
    await launchTracked(
      'tok',
      baseOptions({
        captureStore: store,
        captureBreadcrumbs: false,
        window: { ...w.win, navigation } as unknown as Window,
      }),
    );
    expect(await drain(store, 'breadcrumbs')).toBeUndefined();
  });

  it('records no CSP violation when captureBreadcrumbs is off', async () => {
    const store = memStore();
    const doc = fakeWindow();
    await launchTracked(
      'tok',
      baseOptions({
        captureStore: store,
        captureBreadcrumbs: false,
        document: doc.win as unknown as Document,
      }),
    );
    doc.emit('securitypolicyviolation', { effectiveDirective: 'img-src', blockedURI: 'inline' });
    expect(await drain(store, 'breadcrumbs')).toBeUndefined();
  });

  it('runs the app breadcrumb filter over a ui.* breadcrumb (it goes through addBreadcrumb)', async () => {
    const store = memStore();
    const doc = fakeWindow();
    const client = await launchTracked(
      'tok',
      baseOptions({ captureStore: store, document: doc.win as unknown as Document }),
    );
    client.setBreadcrumbFilter((c) => (c.category === 'ui.focus' ? null : c));
    const field = {
      tagName: 'INPUT',
      id: 'qty',
      getAttribute: () => null,
      closest: () => null,
      matches: () => false,
    };
    doc.emit('focusin', { target: field }); // dropped by the filter
    doc.emit('change', { target: field });
    const crumbs = await drain(store, 'breadcrumbs');
    expect(crumbs?.map((e) => (e.data as { category: string }).category)).toStrictEqual([
      'ui.change',
    ]);
  });

  it('withholds a ui.* breadcrumb for a sensitive field (the secure-field exclusion)', async () => {
    const store = memStore();
    const doc = fakeWindow();
    await launchTracked(
      'tok',
      baseOptions({ captureStore: store, document: doc.win as unknown as Document }),
    );
    doc.emit('focusin', {
      target: {
        tagName: 'INPUT',
        id: 'login-pw',
        type: 'password',
        getAttribute: () => null,
        closest: () => null,
        matches: () => false,
      },
    });
    expect(await drain(store, 'breadcrumbs')).toBeUndefined();
  });

  it('does not capture interactions when captureInteractions is disabled', async () => {
    const store = memStore();
    const doc = fakeWindow();
    await launchTracked(
      'tok',
      baseOptions({
        captureStore: store,
        captureInteractions: false,
        document: doc.win as unknown as Document,
      }),
    );
    doc.emit('pointerdown', {
      pointerId: 1,
      pointerType: 'mouse',
      target: {
        tagName: 'BUTTON',
        getAttribute: () => null,
        closest: () => null,
        matches: () => false,
      },
      clientX: 0,
      clientY: 0,
      button: 0,
      pressure: 0.5,
    });
    // The gate means "the SDK does not watch what I click and type" — which must hold whatever stream
    // the observation lands on, so it covers the ui.* breadcrumb trail too.
    doc.emit('change', {
      target: {
        tagName: 'INPUT',
        id: 'qty',
        getAttribute: () => null,
        closest: () => null,
        matches: () => false,
      },
    });
    expect(await drain(store, 'input')).toBeUndefined();
    expect(await drain(store, 'events.user')).toBeUndefined();
    expect(await drain(store, 'breadcrumbs')).toBeUndefined();
  });

  it('captures a DOM viewtree into the report bundle at report time', async () => {
    const transport = uploadTransport();
    const doc = fakeDocument(viewEl('body', { children: [viewEl('main')] }));
    const client = await launchTracked(
      'tok',
      baseOptions({ transport, captureStore: memStore(), document: doc }),
    );
    await client.logException(new Error('boom'));
    const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    const viewtree = JSON.parse(strFromU8(files['viewtree.json'] as Uint8Array));
    expect(viewtree).toEqual([
      {
        tag: 'body',
        rect: { x: 0, y: 0, width: 0, height: 0 },
        children: [{ tag: 'main', rect: { x: 0, y: 0, width: 0, height: 0 } }],
      },
    ]);
  });

  it('adds report-time web_locks and user_activation traces, without the SDK own locks', async () => {
    const realNavigator = (globalThis as { navigator?: object }).navigator ?? {};
    vi.stubGlobal('navigator', {
      ...realNavigator,
      userActivation: { hasBeenActive: true, isActive: false },
      locks: {
        query: async () => ({
          held: [
            { name: 'app-sync', mode: 'exclusive', clientId: 'c1' },
            { name: 'bugsee/abcd1234/inst', mode: 'exclusive' },
          ],
          pending: [],
        }),
      },
    });
    try {
      const transport = uploadTransport();
      const client = await launchTracked(
        'tok',
        baseOptions({
          transport,
          captureStore: memStore(),
          document: fakeDocument(viewEl('body')),
        }),
      );
      await client.logException(new Error('boom'));
      const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
      const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
      const traces = JSON.parse(strFromU8(files['traces.system.json'] as Uint8Array)) as Array<{
        name: string;
        value: unknown;
      }>;
      expect(traces.find((t) => t.name === 'web_locks')?.value).toEqual({
        held: [{ name: 'app-sync', mode: 'exclusive', client_id: 'c1' }],
        pending: [],
      });
      expect(traces.find((t) => t.name === 'user_activation')?.value).toEqual({
        has_been_active: true,
        is_active: false,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reads web state from the injected window's own navigator, never the host's", async () => {
    vi.stubGlobal('navigator', { userActivation: { hasBeenActive: false, isActive: false } });
    try {
      const transport = uploadTransport();
      const win = fakeWindow().win;
      Object.defineProperty(win, 'navigator', {
        get: () => ({ userActivation: { hasBeenActive: true, isActive: true } }),
      });
      const client = await launchTracked(
        'tok',
        baseOptions({ transport, captureStore: memStore(), window: win as never }),
      );
      await client.logException(new Error('boom'));
      const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
      const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
      const traces = JSON.parse(strFromU8(files['traces.system.json'] as Uint8Array)) as Array<{
        name: string;
        value: unknown;
      }>;
      expect(traces.find((t) => t.name === 'user_activation')?.value).toEqual({
        has_been_active: true,
        is_active: true,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("an injected window whose navigator getter throws never lends the host's navigator to the report", async () => {
    vi.stubGlobal('navigator', { userActivation: { hasBeenActive: true, isActive: true } });
    try {
      const transport = uploadTransport();
      const win = fakeWindow().win;
      Object.defineProperty(win, 'navigator', {
        get: () => {
          throw new Error('sandboxed');
        },
      });
      const client = await launchTracked(
        'tok',
        baseOptions({
          transport,
          captureStore: memStore(),
          window: win as never,
          onError: () => undefined,
        }),
      );
      await client.logException(new Error('boom'));
      const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
      const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
      const raw = files['traces.system.json'];
      expect(raw === undefined ? '' : strFromU8(raw as Uint8Array)).not.toContain(
        'user_activation',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hostOwnedTraces drops user_activation from the report, and only that', async () => {
    vi.stubGlobal('navigator', {
      userActivation: { hasBeenActive: true, isActive: true },
      locks: { query: async () => ({ held: [{ name: 'app', mode: 'exclusive' }], pending: [] }) },
    });
    try {
      const transport = uploadTransport();
      const client = await launchTracked(
        'tok',
        baseOptions({
          transport,
          captureStore: memStore(),
          hostOwnedTraces: ['user_activation'],
        }),
      );
      await client.logException(new Error('boom'));
      const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
      const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
      const names = (
        JSON.parse(strFromU8(files['traces.system.json'] as Uint8Array)) as Array<{ name: string }>
      ).map((t) => t.name);
      expect(names).not.toContain('user_activation');
      expect(names).toContain('web_locks');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('captureSystemTraces: false leaves web_locks and user_activation out of the report', async () => {
    vi.stubGlobal('navigator', { userActivation: { hasBeenActive: true, isActive: true } });
    try {
      const transport = uploadTransport();
      const client = await launchTracked(
        'tok',
        baseOptions({ transport, captureStore: memStore(), captureSystemTraces: false }),
      );
      await client.logException(new Error('boom'));
      const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
      const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
      const raw = files['traces.system.json'];
      expect(raw === undefined ? '' : strFromU8(raw as Uint8Array)).not.toContain(
        'user_activation',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe('CPU profiling (JS Self-Profiling API, opt-in)', () => {
    const made: Array<{
      init: { sampleInterval: number; maxBufferSize: number };
      stop: ReturnType<typeof vi.fn>;
    }> = [];
    class FakeProfiler {
      stop = vi.fn(async () => ({
        resources: ['https://app.example/main.js?token=SECRET123'],
        frames: [{ name: 'work', resourceId: 0, line: 2, column: 5 }],
        stacks: [{ frameId: 0 }],
        samples: [{ timestamp: performance.now(), stackId: 0 }],
      }));
      constructor(public init: { sampleInterval: number; maxBufferSize: number }) {
        made.push(this);
      }
    }
    const profileOf = (
      transport: ReturnType<typeof uploadTransport>,
    ): Record<string, unknown> | undefined => {
      const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
      const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
      const raw = files['profile.json'];
      return raw === undefined ? undefined : JSON.parse(strFromU8(raw as Uint8Array));
    };
    afterEach(() => {
      made.length = 0;
      vi.unstubAllGlobals();
    });

    it('is off by default: no Profiler is constructed and no profile.json is attached', async () => {
      vi.stubGlobal('Profiler', FakeProfiler);
      const transport = uploadTransport();
      const client = await launchTracked(
        'tok',
        baseOptions({ transport, captureStore: memStore() }),
      );
      await client.logException(new Error('boom'));
      expect(made).toHaveLength(0);
      expect(profileOf(transport)).toBeUndefined();
    });

    it('attaches the rolling profile as profile.json (sanitized URLs) and samples at the configured interval', async () => {
      vi.stubGlobal('Profiler', FakeProfiler);
      const transport = uploadTransport();
      const client = await launchTracked(
        'tok',
        baseOptions({
          transport,
          captureStore: memStore(),
          profiling: true,
          profilingSamplingIntervalMicros: 25_000,
        }),
      );
      expect(made[0]?.init.sampleInterval).toBe(25);
      await client.logException(new Error('boom'));
      const profile = profileOf(transport) as {
        nodes: Array<{ callFrame: { url: string; functionName: string } }>;
        samples: number[];
      };
      expect(profile.samples).toEqual([2]);
      expect(profile.nodes[1]?.callFrame.functionName).toBe('work');
      expect(profile.nodes[1]?.callFrame.url).toContain('https://app.example/main.js');
      expect(profile.nodes[1]?.callFrame.url).not.toContain('SECRET123');
    });

    it('a launch that throws after the profiler started stops it (#787)', async () => {
      vi.stubGlobal('Profiler', FakeProfiler);
      const scheduler = {
        setInterval: () => {
          throw new Error('scheduler refused');
        },
        clearInterval: () => {},
      };
      await expect(
        launch(
          'tok',
          baseOptions({
            transport: uploadTransport(),
            captureStore: memStore(),
            profiling: true,
            scheduler,
          }),
        ),
      ).rejects.toThrow('scheduler refused');
      expect(made[0]?.stop).toHaveBeenCalledTimes(1);
    });

    it('defaults to a 10 ms interval and stops the profiler with the client', async () => {
      vi.stubGlobal('Profiler', FakeProfiler);
      const client = await launchTracked(
        'tok',
        baseOptions({ transport: uploadTransport(), captureStore: memStore(), profiling: true }),
      );
      // The buffer holds 1.5 chunks (60 s each) of 10 ms samples.
      expect(made[0]?.init).toEqual({ sampleInterval: 10, maxBufferSize: 9000 });
      await client.stop();
      expect(made[0]?.stop).toHaveBeenCalledTimes(1);
    });

    it('rolls the profiler on the injected scheduler in 60 s chunks, whatever maxRecordingTime is', async () => {
      vi.stubGlobal('Profiler', FakeProfiler);
      const setInterval = vi.fn((_cb: () => void, _ms: number) => 1);
      const clearInterval = vi.fn();
      const client = await launchTracked(
        'tok',
        baseOptions({
          transport: uploadTransport(),
          captureStore: memStore(),
          profiling: true,
          maxRecordingTime: 30,
          scheduler: { setInterval, clearInterval },
        }),
      );
      expect(setInterval.mock.calls.some(([, ms]) => ms === 60_000)).toBe(true);
      expect(setInterval.mock.calls.some(([, ms]) => ms === 30_000)).toBe(false);
      await client.stop();
    });

    it('pauses the profiler while the document is hidden and starts a new chunk when visible', async () => {
      vi.stubGlobal('Profiler', FakeProfiler);
      const doc = fakeDocument(undefined) as unknown as {
        visibilityState: string;
        addEventListener: (t: string, l: () => void) => void;
        removeEventListener: (t: string, l: () => void) => void;
      };
      const listeners: Array<() => void> = [];
      doc.visibilityState = 'visible';
      doc.addEventListener = (t, l) => {
        if (t === 'visibilitychange') listeners.push(l);
      };
      doc.removeEventListener = () => undefined;
      const client = await launchTracked(
        'tok',
        baseOptions({
          transport: uploadTransport(),
          captureStore: memStore(),
          document: doc as never,
          profiling: true,
        }),
      );
      expect(made).toHaveLength(1);
      doc.visibilityState = 'hidden';
      for (const l of listeners) l();
      await vi.waitFor(() => expect(made[0]?.stop).toHaveBeenCalledTimes(1));
      expect(made).toHaveLength(1);
      doc.visibilityState = 'visible';
      for (const l of listeners) l();
      await vi.waitFor(() => expect(made).toHaveLength(2));
      await client.stop();
    });

    it('takes the view tree before it waits for the profiler to stop', async () => {
      const order: string[] = [];
      class OrderedProfiler extends FakeProfiler {
        constructor(init: { sampleInterval: number; maxBufferSize: number }) {
          super(init);
          const real = this.stop;
          this.stop = vi.fn(async () => {
            order.push('profiler-stop');
            return real();
          });
        }
      }
      vi.stubGlobal('Profiler', OrderedProfiler);
      const body = viewEl('body');
      const doc = fakeDocument(undefined);
      Object.defineProperty(doc, 'body', {
        get() {
          order.push('viewtree');
          return body;
        },
      });
      const client = await launchTracked(
        'tok',
        baseOptions({
          transport: uploadTransport(),
          captureStore: memStore(),
          document: doc,
          profiling: true,
        }),
      );
      await client.logException(new Error('boom'));
      expect(order.indexOf('viewtree')).toBeGreaterThanOrEqual(0);
      expect(order.indexOf('viewtree')).toBeLessThan(order.indexOf('profiler-stop'));
    });

    it('sizes the profiler buffer from the 60 s chunk, not maxRecordingTime', async () => {
      vi.stubGlobal('Profiler', FakeProfiler);
      await launchTracked(
        'tok',
        baseOptions({
          transport: uploadTransport(),
          captureStore: memStore(),
          profiling: true,
          maxRecordingTime: 30,
        }),
      );
      expect(made[0]?.init).toEqual({ sampleInterval: 10, maxBufferSize: 9000 });
    });

    it('a KILL_SDK verdict stops the profiler and nothing restarts it; a later stop() is idempotent', async () => {
      vi.stubGlobal('Profiler', FakeProfiler);
      const transport = vi.fn<HttpTransport>(async (url: string) => {
        if (url.endsWith('/v2/sessions')) {
          return { status: 200, headers: {}, body: jsonBody({ access_token: 'access' }) };
        }
        return {
          status: 200,
          headers: {},
          body: jsonBody({
            ok: false,
            error: { type: 'KillSdk', message: 'switched off', code: 99099 },
          }),
        } satisfies HttpResponse;
      });
      const client = await launchTracked(
        'tok',
        baseOptions({ transport, captureStore: memStore(), profiling: true }),
      );
      expect(made).toHaveLength(1);
      expect(made[0]?.stop).not.toHaveBeenCalled();
      await client.logException(new Error('trips the kill verdict'));
      // The failed report's own snapshot rotated a fresh profiler in: EVERY profiler ever built is stopped now,
      // before any stop() (a rolling profiler left running is the bug).
      expect(made.length).toBeGreaterThanOrEqual(1);
      for (const profiler of made) {
        expect(profiler.stop).toHaveBeenCalledTimes(1);
      }
      const constructedAtKill = made.length;
      const stoppedAtKill = made.map((profiler) => profiler.stop.mock.calls.length);
      await client.stop();
      await client.stop();
      // No profile is assembled and no fresh profiler started after the kill, and stop() adds nothing.
      expect(made).toHaveLength(constructedAtKill);
      expect(made.map((profiler) => profiler.stop.mock.calls.length)).toEqual(stoppedAtKill);
    });

    it('keeps the profile on a report that is still being assembled when stop() is called', async () => {
      vi.stubGlobal('Profiler', FakeProfiler);
      const transport = uploadTransport();
      const client = await launchTracked(
        'tok',
        baseOptions({ transport, captureStore: memStore(), profiling: true }),
      );
      const logged = client.logException(new Error('boom'));
      await client.stop();
      await logged;
      expect(profileOf(transport)).toBeDefined();
    });

    it('reports once, not twice, when reading the Profiler global throws', async () => {
      Object.defineProperty(globalThis, 'Profiler', {
        configurable: true,
        get() {
          throw new Error('hostile getter');
        },
      });
      const onError = vi.fn();
      try {
        await launchTracked(
          'tok',
          baseOptions({ captureStore: memStore(), profiling: true, onError }),
        );
        expect(
          onError.mock.calls.filter(([e]) => String((e as Error).message).includes('js-profiling')),
        ).toHaveLength(1);
        expect(
          onError.mock.calls.filter(([e]) => String(e).includes('hostile getter')),
        ).toHaveLength(0);
      } finally {
        Reflect.deleteProperty(globalThis, 'Profiler');
      }
    });

    it('reports once through onError and attaches nothing where the Profiler API is absent', async () => {
      const onError = vi.fn();
      const transport = uploadTransport();
      const client = await launchTracked(
        'tok',
        baseOptions({ transport, captureStore: memStore(), profiling: true, onError }),
      );
      await client.logException(new Error('boom'));
      await client.logException(new Error('boom2'));
      const policy = onError.mock.calls.filter(([e]) =>
        String((e as Error).message).includes('js-profiling'),
      );
      expect(policy).toHaveLength(1);
      expect(profileOf(transport)).toBeUndefined();
    });
  });

  describe('blackout', () => {
    const press = (doc: ReturnType<typeof fakeWindow>, id: number): void =>
      doc.emit('pointerdown', {
        pointerId: id,
        pointerType: 'mouse',
        target: {
          tagName: 'BUTTON',
          getAttribute: () => null,
          closest: () => null,
          matches: () => false,
        },
        clientX: id,
        clientY: id,
        button: 0,
        pressure: 0.5,
      });
    const field = {
      tagName: 'INPUT',
      id: 'qty',
      type: 'number',
      getAttribute: () => null,
      closest: () => null,
      matches: () => false,
    };

    it('exposes startBlackout / endBlackout / isBlackout on the launched client', async () => {
      const client = await launchTracked('tok', baseOptions({ captureStore: memStore() }));
      expect(client.isBlackout()).toBe(false);
      client.startBlackout();
      expect(client.isBlackout()).toBe(true);
      client.endBlackout();
      expect(client.isBlackout()).toBe(false);
    });

    it('suppresses input presses and ui.* breadcrumbs for the blackout window only', async () => {
      const store = memStore();
      const doc = fakeWindow();
      const client = await launchTracked(
        'tok',
        baseOptions({ captureStore: store, document: doc.win as unknown as Document }),
      );
      press(doc, 1);
      doc.emit('focusin', { target: field });
      client.startBlackout();
      press(doc, 2);
      doc.emit('change', { target: field });
      doc.emit('submit', { target: field });
      client.endBlackout();
      press(doc, 3);
      doc.emit('change', { target: field });

      const input = await drain(store, 'input');
      expect(input?.map((e) => (e.data as { x: number }).x)).toEqual([1, 3]);
      const crumbs = await drain(store, 'breadcrumbs');
      expect(crumbs?.map((e) => (e.data as { category: string }).category)).toEqual([
        'ui.focus',
        'ui.change',
      ]);
    });

    it('a wheel turn made DURING a blackout is never emitted, even if the frame flushes after it ended', async () => {
      const store = memStore();
      const doc = fakeWindow();
      const client = await launchTracked(
        'tok',
        baseOptions({ captureStore: store, document: doc.win as unknown as Document }),
      );
      doc.emit('wheel', {
        deltaX: 0,
        deltaY: 11,
        deltaMode: 0,
        clientX: 1,
        clientY: 1,
        buttons: 0,
      });
      client.startBlackout();
      doc.emit('wheel', {
        deltaX: 0,
        deltaY: 22,
        deltaMode: 0,
        clientX: 1,
        clientY: 1,
        buttons: 0,
      });
      client.endBlackout();
      await new Promise((resolve) => setTimeout(resolve, 60)); // the frame (16ms fallback) flushes
      expect(await drain(store, 'input')).toBeUndefined();
    });

    it('does NOT suppress non-visual capture: logs, events and app breadcrumbs continue', async () => {
      const store = memStore();
      const client = await launchTracked('tok', baseOptions({ captureStore: store }));
      client.startBlackout();
      client.log('kept');
      client.event('kept-event');
      client.addBreadcrumb({ category: 'app.step', message: 'kept' });
      expect(await drain(store, 'log')).toHaveLength(1);
      expect(await drain(store, 'events.user')).toHaveLength(1);
      expect(
        (await drain(store, 'breadcrumbs'))?.map((e) => (e.data as { category: string }).category),
      ).toEqual(['app.step']);
    });

    it('a report built DURING a blackout carries no viewtree; one built after it does', async () => {
      const transport = uploadTransport();
      const doc = fakeDocument(viewEl('body', { children: [viewEl('main')] }));
      const client = await launchTracked(
        'tok',
        baseOptions({ transport, captureStore: memStore(), document: doc }),
      );
      const bundleFiles = (n: number): Record<string, Uint8Array> => {
        const puts = transport.mock.calls.filter(([url]) => url === 'https://s3.test/put');
        return unzipSync((puts[n]?.[1] as HttpRequestOptions).body as Uint8Array);
      };
      client.startBlackout();
      await client.upload({ summary: 'during' });
      expect(bundleFiles(0)['viewtree.json']).toBeUndefined();
      client.endBlackout();
      await client.upload({ summary: 'after' });
      expect(bundleFiles(1)['viewtree.json']).toBeDefined();
    });

    describe('startInBlackout: a page that loads already blacked out', () => {
      it('defaults to NOT blacked out', async () => {
        const client = await launchTracked('tok', baseOptions({ captureStore: memStore() }));
        expect(client.isBlackout()).toBe(false);
      });

      it('launches with the blackout already in force, so isBlackout() is true from the first tick', async () => {
        const client = await launchTracked(
          'tok',
          baseOptions({ captureStore: memStore(), startInBlackout: true }),
        );
        expect(client.isBlackout()).toBe(true);
        client.endBlackout();
        expect(client.isBlackout()).toBe(false);
      });

      it('captures NO input / ui breadcrumbs / wheel between launch and endBlackout()', async () => {
        const store = memStore();
        const doc = fakeWindow();
        const client = await launchTracked(
          'tok',
          baseOptions({
            captureStore: store,
            document: doc.win as unknown as Document,
            startInBlackout: true,
          }),
        );
        press(doc, 1);
        doc.emit('focusin', { target: field });
        doc.emit('change', { target: field });
        client.endBlackout();
        press(doc, 2);
        const input = await drain(store, 'input');
        expect(input?.map((e) => (e.data as { x: number }).x)).toEqual([2]);
        expect(await drain(store, 'breadcrumbs')).toBeUndefined();
      });

      it('a report built before endBlackout() carries no viewtree', async () => {
        const transport = uploadTransport();
        const doc = fakeDocument(viewEl('body', { children: [viewEl('main')] }));
        const client = await launchTracked(
          'tok',
          baseOptions({
            transport,
            captureStore: memStore(),
            document: doc,
            startInBlackout: true,
          }),
        );
        await client.upload({ summary: 'dark' });
        const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
        const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
        expect(files['viewtree.json']).toBeUndefined();
      });

      it('the replay recorder is handed a gate that is ALREADY active when it is registered', async () => {
        await launchTracked(
          'tok',
          baseOptions({ document: fakeDocument(viewEl('body')), startInBlackout: true }),
        );
        await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
        const options = registerReplay.mock.calls[0]?.[2] as { blackout: { isActive(): boolean } };
        expect(options.blackout.isActive()).toBe(true);
      });

      it('the canonical key `com.bugsee.option.capture.start-in-blackout` is reported in sdk.options', async () => {
        const client = await launchTracked(
          'tok',
          baseOptions({ captureStore: memStore(), startInBlackout: true }),
        );
        expect(client.getLaunchOptions()).toMatchObject({
          'com.bugsee.option.capture.start-in-blackout': true,
        });
      });

      it('the blackout is already in force when the FIRST provider starts', async () => {
        const carrier = {};
        const atStart: boolean[] = [];
        contributeServiceManifest((registrar) => {
          // The manifest is handed the client itself at runtime (typed narrowly as a registrar).
          const internal = registrar as unknown as {
            addCaptureProvider(provider: unknown): void;
            isBlackout(): boolean;
          };
          internal.addCaptureProvider({
            name: 'probe',
            init: () => {},
            start: () => atStart.push(internal.isBlackout()),
            stop: () => {},
          });
        }, carrier);
        await launchTracked(
          'tok',
          baseOptions({ captureStore: memStore(), startInBlackout: true, carrier }),
        );
        expect(atStart).toEqual([true]);
      });

      it('BlackoutStarted comes AFTER Launching, exactly once, never before it', async () => {
        const seen: string[] = [];
        await launchTracked(
          'tok',
          baseOptions({
            captureStore: memStore(),
            startInBlackout: true,
            lifecycleEventsListener: (type) => seen.push(type),
          }),
        );
        const names = seen
          .filter((t) => /Launching|Launched|Blackout/.test(t))
          .map((t) => t.split('.').at(-1));
        expect(names).toEqual(['Launching', 'Launched', 'BlackoutStarted']);
      });

      it('an internal launch HOLD is dark but silent: no event on hold, none on its release', async () => {
        const seen: string[] = [];
        const client = await launchTracked(
          'tok',
          baseOptions({
            captureStore: memStore(),
            holdBlackout: true,
            lifecycleEventsListener: (type) => seen.push(type.split('.').at(-1) as string),
          }),
        );
        expect(client.isBlackout()).toBe(true);
        client.getService(BlackoutToken).end({ silent: true });
        expect(client.isBlackout()).toBe(false);
        expect(seen.filter((t) => t.startsWith('Blackout'))).toEqual([]);
      });

      it('a non-true value does not black the page out', async () => {
        const client = await launchTracked(
          'tok',
          baseOptions({ captureStore: memStore(), startInBlackout: false }),
        );
        expect(client.isBlackout()).toBe(false);
      });
    });

    it('hands the replay recorder the client blackout gate so it follows the blackout', async () => {
      const client = await launchTracked(
        'tok',
        baseOptions({ document: fakeDocument(viewEl('body')) }),
      );
      await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
      const options = registerReplay.mock.calls[0]?.[2] as {
        blackout: { isActive(): boolean };
      };
      expect(options.blackout.isActive()).toBe(false);
      client.startBlackout();
      expect(options.blackout.isActive()).toBe(true);
    });
  });

  it('omits the viewtree when captureViewHierarchy is disabled', async () => {
    const transport = uploadTransport();
    const doc = fakeDocument(viewEl('body'));
    const client = await launchTracked(
      'tok',
      baseOptions({
        transport,
        captureStore: memStore(),
        captureViewHierarchy: false,
        document: doc,
      }),
    );
    await client.logException(new Error('boom'));
    const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    expect(files['viewtree.json']).toBeUndefined();
  });

  it('takes an initial system-traces sample from the injected sampler', async () => {
    const store = memStore();
    await launchTracked('tok', baseOptions({ captureStore: store }));
    const traces = await drain(store, 'traces.system');
    expect(traces?.map((e) => (e.data as { name: string }).name)).toContain('ram_js_heap_used');
  });

  it('does not capture system traces when disabled', async () => {
    const store = memStore();
    await launchTracked('tok', baseOptions({ captureStore: store, captureSystemTraces: false }));
    expect(await drain(store, 'traces.system')).toBeUndefined();
  });

  const batteryManager = () => ({
    level: 0.5,
    charging: true,
    addEventListener() {},
    removeEventListener() {},
  });

  it('drives battery/charging through the real provider: getBattery is called and traces are stored', async () => {
    const getBattery = vi.fn(() => Promise.resolve(batteryManager()));
    vi.stubGlobal('navigator', { getBattery });
    const store = memStore();
    await launchTracked('tok', baseOptions({ captureStore: store }));
    await new Promise((r) => setTimeout(r, 0));
    expect(getBattery).toHaveBeenCalledTimes(1);
    const traces = (await drain(store, 'traces.system'))?.map(
      (e) => e.data as { name: string; value: unknown },
    );
    expect(traces).toContainEqual(expect.objectContaining({ name: 'battery', value: 50 }));
    expect(traces).toContainEqual(
      expect.objectContaining({ name: 'charging', value: { state: 2 } }),
    );
  });

  const pressureObserver = () => {
    const instances: Array<(r: unknown[]) => void> = [];
    class FakePressureObserver {
      constructor(cb: (r: unknown[]) => void) {
        instances.push(cb);
      }
      observe(): Promise<void> {
        return Promise.resolve();
      }
      disconnect(): void {}
    }
    return { FakePressureObserver, instances };
  };

  it('writes cpu_pressure (never thermal_state) from the window PressureObserver through the real provider, when opted in (#571)', async () => {
    const { FakePressureObserver, instances } = pressureObserver();
    const store = memStore();
    const { win } = fakeWindow();
    await launchTracked(
      'tok',
      baseOptions({
        captureStore: store,
        systemMetricsSampler: undefined, // the default sensor producers, not a caller sampler
        captureCpuPressure: true,
        window: Object.assign(win, { PressureObserver: FakePressureObserver }),
      }),
    );
    expect(instances).toHaveLength(1);
    instances[0]?.([{ source: 'cpu', state: 'serious', time: 1 }]);
    const traces = (await drain(store, 'traces.system'))?.map(
      (e) => e.data as { name: string; value: unknown },
    );
    expect(traces).toContainEqual(
      expect.objectContaining({ name: 'cpu_pressure', value: 'serious' }),
    );
    expect((traces ?? []).some((t) => t.name === 'thermal_state')).toBe(false);
  });

  it('hands the launch document to the pressure tracker: a report re-states the pressure only while visible and focused (#509)', async () => {
    const { FakePressureObserver, instances } = pressureObserver();
    const { win } = fakeWindow();
    const document = {
      visibilityState: 'visible',
      hasFocus: (): boolean => true,
      addEventListener() {},
      removeEventListener() {},
    };
    const store = memStore();
    const client = await launchTracked(
      'tok',
      baseOptions({
        captureStore: store,
        systemMetricsSampler: undefined,
        captureCpuPressure: true,
        window: Object.assign(win, { PressureObserver: FakePressureObserver }),
        document: document as never,
      }),
    );
    instances[0]?.([{ source: 'cpu', state: 'serious', time: 1 }]);
    await client.logException(new Error('boom')); // the report-time sample
    const traces = ((await drain(store, 'traces.system')) ?? []).map(
      (e) => e.data as { name: string; value: unknown },
    );
    expect(traces.filter((t) => t.name === 'cpu_pressure').map((t) => t.value)).toEqual([
      'serious',
      'serious',
    ]);
  });

  it('hands the launch error reporter to the pressure tracker (#509)', async () => {
    const onError = vi.fn();
    const hostile = Object.defineProperty(fakeWindow().win, 'PressureObserver', {
      get() {
        throw new Error('torn down');
      },
    });
    await launchTracked(
      'tok',
      baseOptions({
        captureStore: memStore(),
        systemMetricsSampler: undefined,
        captureCpuPressure: true,
        window: hostile,
        onError,
      }),
    );
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'torn down' }));
  });

  it('a caller sampler replaces the sensor traces, so no PressureObserver is started (#509)', async () => {
    const { FakePressureObserver, instances } = pressureObserver();
    const { win } = fakeWindow();
    await launchTracked(
      'tok',
      baseOptions({
        window: Object.assign(win, { PressureObserver: FakePressureObserver }),
        captureStore: memStore(),
        systemMetricsSampler: () => [{ name: 'ram_js_heap_used', value: 42 }],
        captureCpuPressure: true,
      }),
    );
    expect(instances).toHaveLength(0);
  });

  it('cpu_pressure is OFF by default: no PressureObserver is created (#571)', async () => {
    const { FakePressureObserver, instances } = pressureObserver();
    const { win } = fakeWindow();
    await launchTracked(
      'tok',
      baseOptions({
        window: Object.assign(win, { PressureObserver: FakePressureObserver }),
        captureStore: memStore(),
        systemMetricsSampler: undefined,
      }),
    );
    expect(instances).toHaveLength(0);
  });

  it.each([
    ['the string "true"', 'true'],
    ['the number 1', 1],
    ['an object', {}],
    ['null', null],
  ])('only boolean true opts in to cpu_pressure: %s stays off and is reported (#571)', async (_label, bad) => {
    const { FakePressureObserver, instances } = pressureObserver();
    const onError = vi.fn();
    const { win } = fakeWindow();
    await launchTracked(
      'tok',
      baseOptions({
        window: Object.assign(win, { PressureObserver: FakePressureObserver }),
        captureStore: memStore(),
        systemMetricsSampler: undefined,
        captureCpuPressure: bad as never,
        onError,
      }),
    );
    expect(instances).toHaveLength(0);
    const msgs = onError.mock.calls.map((c) => String((c[0] as Error).message));
    expect(
      msgs.some((m) => /captureCpuPressure/.test(m)),
      msgs.join('|'),
    ).toBe(true);
  });

  it('a caller sampler returning battery/charging does not duplicate the battery producer (one writer per name)', async () => {
    vi.stubGlobal('navigator', { getBattery: () => Promise.resolve(batteryManager()) });
    const store = memStore();
    await launchTracked(
      'tok',
      baseOptions({
        captureStore: store,
        systemMetricsSampler: () => [
          { name: 'ram_js_heap_used', value: 42 },
          { name: 'battery', value: 7 },
          { name: 'charging', value: { state: 1 } },
          { name: 'battery_charging_time_s', value: 111 },
          { name: 'battery_discharging_time_s', value: 222 },
          { name: 'route', value: 'sampler-route' },
          { name: 'view', value: 'sampler-view' },
          { name: 'url', value: 'sampler-url' },
        ],
      }),
    );
    await new Promise((r) => setTimeout(r, 0));
    const traces = ((await drain(store, 'traces.system')) ?? []).map(
      (e) => e.data as { name: string; value: unknown },
    );
    // the producer owns the names: the sampler's rows are dropped, its other rows are kept
    expect(traces.filter((t) => t.name === 'battery').map((t) => t.value)).toEqual([50]);
    expect(traces.filter((t) => t.name === 'charging').map((t) => t.value)).toEqual([{ state: 2 }]);
    expect(traces).toContainEqual(expect.objectContaining({ name: 'ram_js_heap_used', value: 42 }));
    const values = traces.map((t) => t.value);
    for (const leaked of [111, 222, 'sampler-route', 'sampler-view', 'sampler-url']) {
      expect(values).not.toContain(leaked);
    }
  });

  it('a caller sampler may still write url when URL capture is off', async () => {
    const store = memStore();
    await launchTracked(
      'tok',
      baseOptions({
        captureStore: store,
        captureUrl: false,
        systemMetricsSampler: () => [{ name: 'url', value: 'sampler-url' }],
      }),
    );
    const traces = ((await drain(store, 'traces.system')) ?? []).map(
      (e) => e.data as { name: string; value: unknown },
    );
    expect(traces).toContainEqual(expect.objectContaining({ name: 'url', value: 'sampler-url' }));
  });

  it('a battery manager that throws after getBattery resolves reaches options.onError', async () => {
    const getBattery = vi.fn(() =>
      Promise.resolve({
        ...batteryManager(),
        addEventListener() {
          throw new Error('battery add refused');
        },
      }),
    );
    vi.stubGlobal('navigator', { getBattery });
    const onError = vi.fn();
    await launchTracked('tok', baseOptions({ captureStore: memStore(), onError }));
    await new Promise((r) => setTimeout(r, 0));
    expect(onError.mock.calls.map((c) => (c[0] as Error).message)).toContain('battery add refused');
  });

  it.each([
    { maxRecordingTime: 20, refreshMs: 5000 }, // 20s/4 = 5s
    { maxRecordingTime: 8, refreshMs: 2000 }, // 8s/4 = 2s, exactly the floor
    { maxRecordingTime: 2, refreshMs: 2000 }, // 0.5s clamped up to the 2s floor (2 x the 1s interval)
    { maxRecordingTime: 600, refreshMs: 10_000 }, // 150s clamped down to 10s
  ])('refreshes the held battery trace after $refreshMs ms (recording window $maxRecordingTime s)', async ({
    maxRecordingTime,
    refreshMs,
  }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(0);
      vi.stubGlobal('navigator', { getBattery: () => Promise.resolve(batteryManager()) });
      const ticks: Array<{ cb: () => void; ms: number }> = [];
      const store = memStore();
      await launchTracked(
        'tok',
        baseOptions({
          captureStore: store,
          maxRecordingTime,
          scheduler: {
            setInterval: (cb, ms) => {
              ticks.push({ cb, ms });
              return `h${ticks.length}`;
            },
            clearInterval: () => {},
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 0)); // getBattery resolves: the held baseline at t=0
      const battery = async () =>
        ((await drain(store, 'traces.system')) ?? []).filter(
          (e) => (e.data as { name: string }).name === 'battery',
        ).length;
      const tick = () => {
        for (const t of ticks.filter((x) => x.ms === 1000)) t.cb();
      };
      expect(await battery()).toBe(1);
      vi.setSystemTime(refreshMs - 1);
      tick();
      expect(await battery()).toBe(1);
      vi.setSystemTime(refreshMs);
      tick();
      expect(await battery()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never calls getBattery when captureSystemTraces is false', async () => {
    const getBattery = vi.fn(() => Promise.resolve(batteryManager()));
    vi.stubGlobal('navigator', { getBattery });
    await launchTracked(
      'tok',
      baseOptions({ captureStore: memStore(), captureSystemTraces: false }),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(getBattery).not.toHaveBeenCalled();
  });

  describe('default sensor traces (tracker-backed producers, no sampler override)', () => {
    // The shipped path: no `systemMetricsSampler`, so heap / connection / orientation come from the
    // trackers over the injected window + the live globals.
    const noSampler = (over: Partial<BugseeLaunchOptions> = {}): BugseeLaunchOptions => {
      const { systemMetricsSampler: _legacy, ...rest } = baseOptions(over);
      return rest;
    };
    const stubSensors = (): void => {
      vi.stubGlobal('navigator', {
        onLine: true,
        deviceMemory: 4,
        connection: { type: 'wifi', effectiveType: '4g' },
      });
      vi.stubGlobal('performance', {
        memory: { usedJSHeapSize: 10, totalJSHeapSize: 20, jsHeapSizeLimit: 100 },
      });
      vi.stubGlobal('screen', { orientation: { type: 'portrait-primary', angle: 0 } });
    };

    it('captures heap, advertised RAM, connection and orientation from the real globals', async () => {
      stubSensors();
      const store = memStore();
      await launchTracked('tok', noSampler({ captureStore: store }));
      const rows = new Map(
        ((await drain(store, 'traces.system')) ?? []).map((e) => {
          const d = e.data as { name: string; value: unknown };
          return [d.name, d.value];
        }),
      );
      expect(rows.get('ram_js_heap_total')).toBe(100);
      expect(rows.get('ram_js_heap_free')).toBe(90);
      expect(rows.get('ram_js_heap_used')).toBe(10);
      expect(rows.get('ram_system_advertised')).toBe(4 * 1024 ** 3);
      expect(rows.get('connection')).toMatchObject({ type: 'wifi', effective_type: '4g' });
      expect(rows.get('orientation')).toBe(1);
    });

    it('captures storage_estimate (integer MB) through the per-window StorageTracker singleton', async () => {
      stubSensors();
      vi.stubGlobal('navigator', {
        storage: {
          estimate: () => Promise.resolve({ usage: 5 * 1024 * 1024 + 7, quota: 2 * 1024 ** 3 }),
          persisted: () => Promise.resolve(true),
        },
      });
      const w = fakeWindow();
      try {
        const store = memStore();
        await launchTracked('tok', noSampler({ window: w.win, captureStore: store }));
        await new Promise((r) => setTimeout(r, 0));
        const rows = new Map(
          ((await drain(store, 'traces.system')) ?? []).map((e) => {
            const d = e.data as { name: string; value: unknown };
            return [d.name, d.value];
          }),
        );
        expect(rows.get('storage_estimate')).toEqual({ usage: 5, quota: 2048 });
        // launch used the registry: the singleton for this window already holds the estimate
        expect(storageTrackerFor({ window: w.win }).current()).toEqual({
          usageBytes: 5 * 1024 * 1024 + 7,
          quotaBytes: 2 * 1024 ** 3,
          persisted: true,
        });
      } finally {
        resetStorageTracker({ window: w.win });
      }
    });

    it('captures the heap through the per-window ProcessTracker singleton (launch uses the registry)', async () => {
      stubSensors();
      const w = fakeWindow();
      try {
        const store = memStore();
        await launchTracked('tok', noSampler({ window: w.win, captureStore: store }));
        const rows = new Map(
          ((await drain(store, 'traces.system')) ?? []).map((e) => {
            const d = e.data as { name: string; value: unknown };
            return [d.name, d.value];
          }),
        );
        expect(rows.get('ram_js_heap_used')).toBe(10);
        // launch used the registry: the singleton for this window already has launch's performance seam, so it can read
        // the heap (a tracker built with `new` would be a different instance with no seams)
        expect(processTrackerFor({ window: w.win }).currentHeap()).toEqual({
          used: 10,
          limit: 100,
        });
      } finally {
        resetProcessTracker({ window: w.win });
      }
    });

    describe('user_idle_state is opt-in (captureUserIdle) and needs an already-granted permission', () => {
      const launchIdle = async (over: Partial<BugseeLaunchOptions>, permission: string) => {
        stubSensors();
        const query = vi.fn(() => Promise.resolve({ state: permission }));
        vi.stubGlobal('navigator', { onLine: true, permissions: { query } });
        const w = fakeWindow();
        class FakeDetector {
          userState = 'idle';
          screenState = 'unlocked';
          start = () => Promise.resolve(undefined);
          addEventListener = () => {};
          removeEventListener = () => {};
        }
        Object.assign(w.win, {
          IdleDetector: FakeDetector,
          AbortController: class {
            signal = {};
            abort() {}
          },
        });
        try {
          const store = memStore();
          await launchTracked('tok', noSampler({ window: w.win, captureStore: store, ...over }));
          await new Promise((r) => setTimeout(r, 0));
          const rows = new Map(
            ((await drain(store, 'traces.system')) ?? []).map((e) => {
              const d = e.data as { name: string; value: unknown };
              return [d.name, d.value];
            }),
          );
          return { rows, query };
        } finally {
          resetProcessTracker({ window: w.win });
        }
      };

      it('default: no user_idle_state and the permission is never even queried, though it is granted', async () => {
        const { rows, query } = await launchIdle({}, 'granted');
        expect(rows.has('user_idle_state')).toBe(false);
        expect(query).not.toHaveBeenCalled();
      });

      it('captureUserIdle:true + permission already granted: user_idle_state is captured', async () => {
        const { rows } = await launchIdle({ captureUserIdle: true }, 'granted');
        expect(rows.get('user_idle_state')).toBe('idle');
      });

      it('captureUserIdle:true but permission not granted: no trace (the SDK never prompts)', async () => {
        const { rows, query } = await launchIdle({ captureUserIdle: true }, 'prompt');
        expect(query).toHaveBeenCalled();
        expect(rows.has('user_idle_state')).toBe(false);
      });
    });

    it('options.scheduler drives the environment tracker slow timer: a time-zone shift becomes a timezone_changed event', async () => {
      stubSensors();
      vi.stubGlobal('navigator', { language: 'en-US' });
      const w = fakeWindow();
      const ticks: Array<{ cb: () => void; ms: number }> = [];
      try {
        const store = memStore();
        await launchTracked(
          'tok',
          noSampler({
            window: w.win,
            captureStore: store,
            scheduler: {
              setInterval: (cb, ms) => {
                ticks.push({ cb, ms });
                return `h${ticks.length}`;
              },
              clearInterval: () => {},
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 0));
        const slow = ticks.filter((t) => t.ms === 60_000); // the tracker's default cadence
        expect(slow).toHaveLength(1);
        const real = new Date().getTimezoneOffset();
        vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(real - 120);
        slow[0]?.cb();
        const events = ((await drain(store, 'events.system')) ?? []).map(
          (e) => e.data as { name: string; params?: { utcOffsetMinutes?: number } },
        );
        expect(
          events
            .filter((e) => e.name === 'timezone_changed')
            .map((e) => e.params?.utcOffsetMinutes),
        ).toEqual([-(real - 120) + 0]);
      } finally {
        vi.restoreAllMocks();
        resetEnvironmentTracker({ window: w.win });
      }
    });

    it('the launch document reaches the environment tracker: its visibility gates the slow tick and a return to visible re-reads', async () => {
      stubSensors();
      vi.stubGlobal('navigator', { language: 'en-US' });
      const w = fakeWindow();
      const d = fakeWindow();
      const vis = { state: 'visible' };
      const document = Object.defineProperty({ ...d.win, body: {} }, 'visibilityState', {
        get: () => vis.state,
      }) as unknown as Document;
      const ticks: Array<{ cb: () => void; ms: number }> = [];
      try {
        await launchTracked(
          'tok',
          noSampler({
            window: w.win,
            document,
            captureStore: memStore(),
            scheduler: {
              setInterval: (cb, ms) => {
                ticks.push({ cb, ms });
                return `h${ticks.length}`;
              },
              clearInterval: () => {},
            },
          }),
        );
        const tracker = environmentTrackerFor({ window: w.win });
        const slow = ticks.filter((t) => t.ms === 60_000);
        expect(slow).toHaveLength(1);
        const real = new Date().getTimezoneOffset();
        expect(tracker.current().timeZone?.utcOffsetMinutes).toBe(-real + 0);
        vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(real - 45);
        vis.state = 'hidden';
        slow[0]?.cb();
        d.emit('visibilitychange', {});
        expect(tracker.current().timeZone?.utcOffsetMinutes).toBe(-real + 0); // hidden: nothing re-read
        vis.state = 'visible';
        d.emit('visibilitychange', {});
        expect(tracker.current().timeZone?.utcOffsetMinutes).toBe(-(real - 45) + 0);
      } finally {
        vi.restoreAllMocks();
        environmentTrackerFor({ window: w.win }).reset();
      }
    });

    it('launch goes through the per-window EnvironmentTracker singleton (language/timezone and private mode on by default, no hints/permissions)', async () => {
      stubSensors();
      const estimate = vi.fn(() => Promise.resolve({ usage: 1, quota: 10 * 1024 * 1024 }));
      const query = vi.fn(() => Promise.resolve({ state: 'granted' }));
      vi.stubGlobal('navigator', {
        language: 'en-US',
        languages: ['en-US', 'en'],
        cookieEnabled: true,
        permissions: { query },
        storage: { estimate },
      });
      const w = fakeWindow();
      try {
        const store = memStore();
        await launchTracked('tok', noSampler({ window: w.win, captureStore: store }));
        await new Promise((r) => setTimeout(r, 0));
        const snapshot = environmentTrackerFor({ window: w.win }).current();
        expect(snapshot.language).toEqual({ language: 'en-US', languages: ['en-US', 'en'] });
        expect(snapshot.timeZone?.utcOffsetMinutes).toBeTypeOf('number');
        expect(snapshot.privateMode).toEqual({ private: 'yes', method: 'storage-quota' }); // on by default
        expect(snapshot.hints).toBeUndefined(); // nothing consumes hints / permissions: never read
        expect(snapshot.permissions).toBeUndefined();
        expect(query).not.toHaveBeenCalled();
        expect(w.count('languagechange')).toBe(1);
        const events = ((await drain(store, 'events.system')) ?? []).map(
          (e) => e.data as { name: string; params?: unknown },
        );
        expect(events.find((e) => e.name === 'private_mode_detected')?.params).toEqual({
          method: 'storage-quota',
        });
      } finally {
        resetEnvironmentTracker({ window: w.win });
      }
    });

    it('captureEnvironmentHints: false opts out of the private-mode heuristic (no probe, no event)', async () => {
      stubSensors();
      const estimate = vi.fn(() => Promise.resolve({ usage: 1, quota: 10 }));
      vi.stubGlobal('navigator', { language: 'en-US', storage: { estimate } });
      const w = fakeWindow();
      try {
        const store = memStore();
        await launchTracked(
          'tok',
          noSampler({ window: w.win, captureStore: store, captureEnvironmentHints: false }),
        );
        await new Promise((r) => setTimeout(r, 0));
        // (the storage trace tracker calls estimate() too, so the proof is the missing answer and event)
        expect(environmentTrackerFor({ window: w.win }).current().privateMode).toBeUndefined();
        const names = ((await drain(store, 'events.system')) ?? []).map(
          (e) => (e.data as { name: string }).name,
        );
        expect(names).not.toContain('private_mode_detected');
      } finally {
        resetEnvironmentTracker({ window: w.win });
      }
    });

    it('a rejected storage.estimate() reaches options.onError and never fails launch', async () => {
      stubSensors();
      const boom = new Error('estimate refused');
      vi.stubGlobal('navigator', { storage: { estimate: () => Promise.reject(boom) } });
      const onError = vi.fn();
      const w = fakeWindow();
      try {
        await launchTracked('tok', noSampler({ window: w.win, captureStore: memStore(), onError }));
        await new Promise((r) => setTimeout(r, 0));
        expect(onError).toHaveBeenCalledWith(boom);
      } finally {
        resetStorageTracker({ window: w.win });
      }
    });

    it('listens on the INJECTED window for connectivity only while capturing, and releases it on stop', async () => {
      stubSensors();
      const w = fakeWindow();
      const client = await launchTracked(
        'tok',
        // the system-events source listens on the same window, so isolate the trace trackers
        noSampler({ window: w.win, captureStore: memStore(), captureSystemEvents: false }),
      );
      // online/offline: bound ONCE, by the ConnectivityTracker (the lifecycle tracker no longer binds them)
      expect(w.count('online')).toBe(1);
      expect(w.count('offline')).toBe(1);
      expect(w.count('orientationchange')).toBe(1);
      await client.stop();
      expect(w.count('online')).toBe(0);
      expect(w.count('offline')).toBe(0);
      expect(w.count('orientationchange')).toBe(0);
    });

    it('goes through the per-window UiTracker singleton (orientation/displays/fps/events share ONE set of listeners)', async () => {
      stubSensors();
      const w = fakeWindow();
      const client = await launchTracked(
        'tok',
        noSampler({ window: w.win, captureStore: memStore() }),
      );
      const before = w.count('orientationchange');
      expect(before).toBe(1); // traces' orientation + the events source's OrientationChanged: one listener
      // Asking for the window's tracker returns the SAME one: subscribing adds no new window listener.
      const ui = uiTrackerFor({ window: w.win });
      const seen: unknown[] = [];
      const off = ui.on('orientation', (s) => seen.push(s));
      expect(w.count('orientationchange')).toBe(before);
      off();
      await client.stop();
      expect(w.count('orientationchange')).toBe(0);
      resetUiTracker({ window: w.win });
    });

    it('the video.aux viewport source goes through the per-window UiTracker: no listener of its own, and its events are unchanged', async () => {
      stubSensors();
      const w = fakeWindow();
      Object.assign(w.win, { innerWidth: 390, innerHeight: 844, devicePixelRatio: 3 });
      const store = memStore();
      const client = await launchTracked(
        'tok',
        // isolate: nothing but the viewport source touches this window
        noSampler({
          window: w.win,
          captureStore: store,
          captureSystemTraces: false,
          captureSystemEvents: false,
        }),
      );
      // ONE resize and ONE orientationchange listener, owned by the shared tracker (no own `resize` binding).
      expect(w.count('resize')).toBe(1);
      expect(w.count('orientationchange')).toBe(1);
      // The window's tracker IS the one launch subscribed through: another consumer adds no window listener.
      const ui = uiTrackerFor({ window: w.win });
      const off = ui.on('viewport', () => {});
      expect(w.count('resize')).toBe(1);
      expect(w.count('orientationchange')).toBe(1);
      off();
      expect(w.count('resize')).toBe(1); // still held by the viewport source
      Object.assign(w.win, { innerWidth: 800, innerHeight: 600 });
      w.emit('resize', {});
      await new Promise((r) => setTimeout(r, 50)); // the source coalesces onto an animation frame / timer
      const rows = ((await drain(store, 'video.aux')) ?? []).map((e) => e.data);
      expect(rows).toMatchObject([
        { frameW: 390, frameH: 844, density: 3 },
        { frameW: 800, frameH: 600, density: 3 },
      ]);
      await client.stop();
      expect(w.count('resize')).toBe(0);
      expect(w.count('orientationchange')).toBe(0);
      resetUiTracker({ window: w.win });
    });

    it("after a relaunch the shared UiTracker reports to the LATEST launch (the carrier-shared viewport source must not pin the first launch's onError)", async () => {
      const armed = { on: false };
      vi.stubGlobal('screen', {
        get width(): number {
          if (armed.on) throw new Error('screen.width blocked');
          return 390;
        },
        height: 844,
      });
      stubSensors();
      vi.stubGlobal('screen', {
        get width(): number {
          if (armed.on) throw new Error('screen.width blocked');
          return 390;
        },
        height: 844,
      });
      const w = fakeWindow();
      Object.assign(w.win, { innerWidth: 390, innerHeight: 844, devicePixelRatio: 2 });
      const carrier = {};
      const errA = vi.fn();
      const errB = vi.fn();
      const common = {
        window: w.win,
        carrier,
        captureStore: memStore(),
        captureSystemTraces: false,
        captureSystemEvents: false,
      };
      const a = await launchTracked('tok', noSampler({ ...common, onError: errA }));
      await a.stop();
      await launchTracked('tok', noSampler({ ...common, captureStore: memStore(), onError: errB }));
      armed.on = true;
      w.emit('resize', {});
      expect(errB).toHaveBeenCalled();
      expect(errA).not.toHaveBeenCalled();
      armed.on = false;
      resetUiTracker({ window: w.win });
    });

    it('launch goes through the per-window ConnectivityTracker singleton: a second consumer shares its listeners, and downlinkMax reaches the trace', async () => {
      vi.stubGlobal('navigator', {
        onLine: true,
        connection: { type: 'wifi', downlink: 10, downlinkMax: 100 },
      });
      const w = fakeWindow();
      const store = memStore();
      const client = await launchTracked(
        'tok',
        noSampler({ window: w.win, captureStore: store, captureSystemEvents: false }),
      );
      const before = w.count('online'); // the connectivity tracker's alone
      // The singleton for this window is the one launch subscribed through: a new `ConnectivityTracker` would add
      // another pair of window listeners here instead of sharing the first.
      const off = connectivityTrackerFor({ window: w.win }).on('online', () => {});
      expect(w.count('online')).toBe(before);
      off();
      expect(w.count('online')).toBe(before); // launch's own subscription still holds it
      const rows = new Map(
        ((await drain(store, 'traces.system')) ?? []).map((e) => {
          const d = e.data as { name: string; value: unknown };
          return [d.name, d.value];
        }),
      );
      expect(rows.get('connection')).toMatchObject({
        type: 'wifi',
        link_downstream_kbps: 10_000,
        link_downstream_max_kbps: 100_000,
      });
      await client.stop();
      expect(w.count('online')).toBe(0);
    });

    it('with captureSystemTraces:false no sensor listener is attached and no timer is started', async () => {
      stubSensors();
      const w = fakeWindow();
      const timers = vi.fn(() => 'h');
      await launchTracked(
        'tok',
        noSampler({
          window: w.win,
          captureStore: memStore(),
          captureSystemTraces: false,
          captureSystemEvents: false, // the events source listens on the same window
          scheduler: { setInterval: timers, clearInterval: () => {} },
        }),
      );
      expect(w.count('online') + w.count('offline')).toBe(0);
      // The video.aux viewport source is the lone window consumer left; its one orientationchange is the UiTracker's.
      expect(w.count('orientationchange')).toBe(1);
      // the capture-store tick may use the scheduler; the heap poll must not add its own 1 s timer
      const heapTimers = timers.mock.calls.length;
      expect(heapTimers).toBeLessThanOrEqual(1);
    });

    it('drives the heap poll through the launch scheduler (one extra interval only where the engine has performance.memory)', async () => {
      const intervals = async (withHeap: boolean): Promise<number> => {
        stubSensors();
        if (!withHeap) vi.stubGlobal('performance', {});
        const timers = vi.fn((_cb: () => void, _ms: number) => 'h');
        await launchTracked(
          'tok',
          noSampler({
            captureStore: memStore(),
            scheduler: { setInterval: timers, clearInterval: () => {} },
          }),
        );
        return timers.mock.calls.filter(([, ms]) => ms === 1000).length;
      };
      const without = await intervals(false);
      await Promise.all(clientsStop());
      const withHeap = await intervals(true);
      expect(withHeap).toBe(without + 1);
    });

    it('reads every surface from the INJECTED window: a window without performance.memory omits the heap even when the host global has one', async () => {
      stubSensors(); // the HOST global has a heap
      const w = fakeWindow();
      Object.defineProperty(w.win, 'performance', { value: {}, configurable: true });
      const store = memStore();
      await launchTracked('tok', noSampler({ window: w.win, captureStore: store }));
      const names = ((await drain(store, 'traces.system')) ?? []).map(
        (e) => (e.data as { name: string }).name,
      );
      expect(names).not.toContain('ram_js_heap_used');
      expect(names).toContain('orientation'); // the other surfaces still come from the window
    });

    it('a window whose getters throw never fails launch: each surface is omitted and reported, the rest still record', async () => {
      stubSensors();
      const w = fakeWindow();
      const hostile = (key: string): void =>
        void Object.defineProperty(w.win, key, {
          get(): never {
            throw new Error(`${key} blocked`);
          },
          configurable: true,
        });
      for (const key of [
        'navigator',
        'performance',
        'screen',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'visualViewport',
      ]) {
        hostile(key);
      }
      const onError = vi.fn();
      const store = memStore();
      const client = await launchTracked(
        'tok',
        noSampler({ window: w.win, captureStore: store, onError }),
      );
      const names = ((await drain(store, 'traces.system')) ?? []).map(
        (e) => (e.data as { name: string }).name,
      );
      expect(names).not.toContain('ram_js_heap_used');
      expect(names).not.toContain('orientation');
      const blocked = onError.mock.calls
        .map((c) => (c[0] as Error).message)
        .filter((m) => m.endsWith(' blocked'));
      expect(blocked).toEqual(
        expect.arrayContaining([
          'navigator blocked',
          'performance blocked',
          'screen blocked',
          'requestAnimationFrame blocked',
          'cancelAnimationFrame blocked',
        ]),
      );
      await client.stop();
    });

    it('a window whose document getter throws never fails launch (reported, no document-bound capture)', async () => {
      stubSensors();
      const w = fakeWindow();
      Object.defineProperty(w.win, 'document', {
        get(): never {
          throw new Error('document blocked');
        },
        configurable: true,
      });
      const onError = vi.fn();
      const client = await launchTracked(
        'tok',
        noSampler({ window: w.win, captureStore: memStore(), onError }),
      );
      expect(onError.mock.calls.map((c) => (c[0] as Error).message)).toContain('document blocked');
      await client.stop();
    });

    describe('app_state and fps (visibility-gated, from the injected window + document)', () => {
      const mkDoc = (visible: boolean) => {
        const l = new Map<string, Set<(e: Event) => void>>();
        const doc = {
          visibilityState: visible ? 'visible' : 'hidden',
          addEventListener: (t: string, f: (e: Event) => void) => {
            const set = l.get(t) ?? new Set();
            set.add(f);
            l.set(t, set);
          },
          removeEventListener: (t: string, f: (e: Event) => void) => void l.get(t)?.delete(f),
        };
        return {
          doc,
          setVisible: (v: boolean) => {
            doc.visibilityState = v ? 'visible' : 'hidden';
            for (const f of [...(l.get('visibilitychange') ?? [])]) f({} as Event);
          },
        };
      };
      const rowsOf = async (store: ReturnType<typeof memStore>, name: string) =>
        ((await drain(store, 'traces.system')) ?? [])
          .map((e) => e.data as { name: string; value: unknown })
          .filter((d) => d.name === name)
          .map((d) => d.value);

      it('records app_state from the injected document in the Android vocabulary and follows it', async () => {
        stubSensors();
        const d = mkDoc(true);
        const store = memStore();
        await launchTracked(
          'tok',
          noSampler({ document: d.doc as unknown as Document, captureStore: store }),
        );
        d.setVisible(false);
        d.setVisible(true);
        expect(await rowsOf(store, 'app_state')).toEqual([
          'foreground',
          'background',
          'foreground',
        ]);
      });

      it('runs the rAF loop on the INJECTED window only while visible and records the measured fps', async () => {
        stubSensors();
        const d = mkDoc(true);
        const w = fakeWindow();
        let clock = 0;
        Object.defineProperty(w.win, 'performance', {
          value: { now: () => clock },
          configurable: true,
        });
        const frames: Array<() => void> = [];
        const cancelled: number[] = [];
        Object.assign(w.win, {
          requestAnimationFrame(cb: (t: number) => void) {
            frames.push(() => cb(0));
            return frames.length;
          },
          cancelAnimationFrame(id: number) {
            cancelled.push(id);
          },
        });
        const ticks: Array<() => void> = [];
        const store = memStore();
        await launchTracked(
          'tok',
          noSampler({
            window: w.win,
            document: d.doc as unknown as Document,
            captureStore: store,
            scheduler: {
              setInterval: (cb, ms) => {
                if (ms === 500) ticks.push(cb);
                return 'h';
              },
              clearInterval: () => {},
            },
          }),
        );
        expect(frames).toHaveLength(1); // visible: loop armed on the injected window
        [100, 200, 300, 600].forEach((at, i) => {
          clock = at;
          frames[i]?.(); // each frame re-arms
        });
        for (const t of ticks) t();
        expect(await rowsOf(store, 'fps')).toEqual([6]); // three frame intervals in 500 ms
        d.setVisible(false);
        expect(cancelled).toHaveLength(1); // hidden: the pending frame is cancelled
      });

      it('a hidden injected document never starts a frame loop', async () => {
        stubSensors();
        const d = mkDoc(false);
        const w = fakeWindow();
        let armed = 0;
        Object.assign(w.win, {
          requestAnimationFrame() {
            armed += 1;
            return armed;
          },
        });
        await launchTracked(
          'tok',
          noSampler({
            window: w.win,
            document: d.doc as unknown as Document,
            captureStore: memStore(),
          }),
        );
        expect(armed).toBe(0);
      });

      it('records the displays list from the INJECTED window (device pixels, scale) and follows its resize', async () => {
        stubSensors();
        vi.stubGlobal('screen', { width: 390, height: 844 });
        const w = fakeWindow();
        Object.assign(w.win, { devicePixelRatio: 2 });
        const store = memStore();
        const settle: Array<() => void> = [];
        const scheduler = {
          setInterval: (cb: () => void, ms: number) => {
            if (ms === 250) settle.push(cb); // the displays settle timer (never cleared in this test)
            return settle.length;
          },
          clearInterval: () => {},
        };
        await launchTracked('tok', noSampler({ window: w.win, captureStore: store, scheduler }));
        Object.assign(w.win, { devicePixelRatio: 3 });
        w.emit('resize', {});
        expect(settle).toHaveLength(1); // settled, not written immediately
        settle[0]?.();
        expect(await rowsOf(store, 'displays')).toEqual([
          [{ id: 0, state: 'on', width: 780, height: 1688, scale: 2 }],
          [{ id: 0, state: 'on', width: 1170, height: 2532, scale: 3 }],
        ]);
      });

      it('hostOwnedTraces: [displays] (an Electron renderer) writes no displays trace even with a readable screen', async () => {
        stubSensors();
        vi.stubGlobal('screen', { width: 390, height: 844 });
        const w = fakeWindow();
        Object.assign(w.win, { devicePixelRatio: 2 });
        const store = memStore();
        await launchTracked(
          'tok',
          noSampler({ window: w.win, captureStore: store, hostOwnedTraces: ['displays'] }),
        );
        expect(await rowsOf(store, 'displays')).toEqual([]);
      });

      it('a non-string element in hostOwnedTraces is dropped and reported; the valid names still apply', async () => {
        stubSensors();
        vi.stubGlobal('screen', { width: 390, height: 844 });
        const w = fakeWindow();
        Object.assign(w.win, { devicePixelRatio: 2 });
        const store = memStore();
        const onError = vi.fn();
        await launchTracked(
          'tok',
          noSampler({
            window: w.win,
            captureStore: store,
            onError,
            hostOwnedTraces: [123, 'displays'] as never,
          }),
        );
        expect(await rowsOf(store, 'displays')).toEqual([]);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(String(onError.mock.calls[0]?.[0])).toMatch(/hostOwnedTraces/);
      });

      it('a clean hostOwnedTraces reports nothing', async () => {
        stubSensors();
        vi.stubGlobal('screen', { width: 390, height: 844 });
        const w = fakeWindow();
        Object.assign(w.win, { devicePixelRatio: 2 });
        const onError = vi.fn();
        await launchTracked(
          'tok',
          noSampler({
            window: w.win,
            captureStore: memStore(),
            onError,
            hostOwnedTraces: ['displays'],
          }),
        );
        expect(onError).not.toHaveBeenCalled();
      });

      it('hostOwnedTraces suppresses EVERY listed name the launch would write (not only displays), and every unlisted one still flows', async () => {
        stubSensors();
        const store = memStore();
        await launchTracked(
          'tok',
          noSampler({
            captureStore: store,
            hostOwnedTraces: [
              'ram_js_heap_total',
              'ram_js_heap_used',
              'ram_js_heap_free',
              'orientation',
            ],
          }),
        );
        const names = ((await drain(store, 'traces.system')) ?? []).map(
          (e) => (e.data as { name: string }).name,
        );
        for (const owned of [
          'ram_js_heap_total',
          'ram_js_heap_used',
          'ram_js_heap_free',
          'orientation',
        ]) {
          expect(names).not.toContain(owned);
        }
        expect(names).toContain('connection');
        expect(names).toContain('ram_system_advertised');
      });

      it('`displays` can be HANDED BACK: a live suppression that releases it makes the next display change write the list', async () => {
        stubSensors();
        vi.stubGlobal('screen', { width: 390, height: 844 });
        const w = fakeWindow();
        Object.assign(w.win, { devicePixelRatio: 2 });
        const store = memStore();
        const settle: Array<() => void> = [];
        const scheduler = {
          setInterval: (cb: () => void, ms: number) => {
            if (ms === 250) settle.push(cb);
            return settle.length;
          },
          clearInterval: () => {},
        };
        const suppression = createTraceSuppression({ host: ['displays'] });
        await launchTracked(
          'tok',
          noSampler({
            window: w.win,
            captureStore: store,
            scheduler,
            hostOwnedTraces: suppression,
          }),
        );
        suppression.setLayer('host', []); // the host says it owns nothing
        Object.assign(w.win, { devicePixelRatio: 3 });
        w.emit('resize', {});
        settle[0]?.();
        // the owned baseline was held and is re-recorded on release, then the change follows
        expect(await rowsOf(store, 'displays')).toEqual([
          [{ id: 0, state: 'on', width: 780, height: 1688, scale: 2 }],
          [{ id: 0, state: 'on', width: 1170, height: 2532, scale: 3 }],
        ]);
      });

      it('a LIVE trace suppression (hostOwnedTraces: object) applies a layer change made after launch, and its initial names skip the producers', async () => {
        stubSensors();
        vi.stubGlobal('screen', { width: 390, height: 844 });
        const w = fakeWindow();
        Object.assign(w.win, { devicePixelRatio: 2 });
        const store = memStore();
        const onError = vi.fn();
        const suppression = createTraceSuppression({ host: ['displays'] });
        await launchTracked(
          'tok',
          noSampler({ window: w.win, captureStore: store, onError, hostOwnedTraces: suppression }),
        );
        expect(onError).not.toHaveBeenCalled(); // a live suppression is NOT an invalid option
        suppression.setLayer('host', ['displays', 'connection']); // e.g. the host's handshake reply
        vi.stubGlobal('navigator', { onLine: false, connection: { type: 'wifi' } });
        w.emit('offline', {});
        const rows = ((await drain(store, 'traces.system')) ?? []).map(
          (e) => (e.data as { name: string; value: unknown }).name,
        );
        expect(rows).not.toContain('displays');
        expect(rows.filter((n) => n === 'connection')).toHaveLength(1); // the baseline only: the offline change was dropped
      });

      it.each([
        ['a string', 'displays'],
        ['a number', 7],
        ['an object', { includes: 1 }],
      ])('a non-array hostOwnedTraces (%s) is ignored and reported (displays stays on), never a failed launch', async (_n, bad) => {
        stubSensors();
        vi.stubGlobal('screen', { width: 390, height: 844 });
        const w = fakeWindow();
        Object.assign(w.win, { devicePixelRatio: 2 });
        const store = memStore();
        const onError = vi.fn();
        await launchTracked(
          'tok',
          noSampler({ window: w.win, captureStore: store, onError, hostOwnedTraces: bad as never }),
        );
        expect(await rowsOf(store, 'displays')).toEqual([
          [{ id: 0, state: 'on', width: 780, height: 1688, scale: 2 }],
        ]);
        expect(onError).toHaveBeenCalledTimes(1);
        expect(String(onError.mock.calls[0]?.[0])).toMatch(/hostOwnedTraces/);
      });

      describe('the route and view traces (client.setRoute / client.setView)', () => {
        it('writes what the application reports, held and sanitized, through the carrier-shared tracker', async () => {
          stubSensors();
          const store = memStore();
          const client = await launchTracked(
            'tok',
            noSampler({ window: fakeWindow().win, captureStore: store, carrier: {} }),
          );
          expect(await rowsOf(store, 'route')).toEqual([]); // never fabricated: nothing until the app reports one
          expect(await rowsOf(store, 'view')).toEqual([]);
          client.setRoute('/orders/:id?token=abc');
          client.setRoute('/orders/:id'); // equal once the query is gone: not written again
          client.setRoute('/cart');
          client.setView({ name: 'OrderDetail', type: 'react' });
          client.setView(null);
          expect(await rowsOf(store, 'route')).toEqual(['/orders/:id', '/cart']);
          expect(await rowsOf(store, 'view')).toEqual([
            { name: 'OrderDetail', type: 'react' },
            '$$none',
          ]);
        });

        it('writes a route set BEFORE launch at launch (an adapter wires at app start), and survives a systemMetricsSampler', async () => {
          stubSensors();
          const carrier = {};
          screenTrackerFor(carrier).setRoute('/early');
          const store = memStore();
          await launchTracked(
            'tok',
            baseOptions({ window: fakeWindow().win, captureStore: store, carrier }),
          );
          expect(await rowsOf(store, 'route')).toEqual(['/early']);
        });
      });

      describe('the url trace (captureUrl / urlSanitizer)', () => {
        // A window with a location and a real-shaped History: pushState moves the location, as a browser does.
        const urlWindow = (href: string) => {
          const w = fakeWindow();
          const location = { pathname: new URL(href).pathname, href };
          const history = {
            pushState(_s: unknown, _t: string, next: string) {
              const u = new URL(next, location.href);
              location.href = u.href;
              location.pathname = u.pathname;
            },
            replaceState() {},
          };
          Object.assign(w.win, { location, history });
          return { ...w, history };
        };

        it('records the SANITIZED location at start and on every navigation, held, from the injected window', async () => {
          stubSensors();
          const w = urlWindow('https://a.com/a?token=abc&tab=1');
          const store = memStore();
          await launchTracked('tok', noSampler({ window: w.win, captureStore: store }));
          w.history.pushState({}, '', '/b?api_key=zzz');
          w.history.pushState({}, '', '/b?api_key=yyy'); // equal once sanitized: not written again
          w.history.pushState({}, '', '/c');
          expect(await rowsOf(store, 'url')).toEqual([
            'https://a.com/a?token=%3Credacted%3E&tab=1',
            'https://a.com/b?api_key=%3Credacted%3E',
            'https://a.com/c',
          ]);
        });

        it('survives a systemMetricsSampler (the url trace is not a sensor)', async () => {
          stubSensors();
          const w = urlWindow('https://a.com/x');
          const store = memStore();
          await launchTracked('tok', baseOptions({ window: w.win, captureStore: store }));
          expect(await rowsOf(store, 'url')).toEqual(['https://a.com/x']);
        });

        it('captureUrl:false writes no url trace and never patches the window history', async () => {
          stubSensors();
          const w = urlWindow('https://a.com/x');
          const patched = w.history.pushState;
          const store = memStore();
          await launchTracked(
            'tok',
            noSampler({ window: w.win, captureStore: store, captureUrl: false }),
          );
          expect(w.history.pushState).toBe(patched);
          expect(await rowsOf(store, 'url')).toEqual([]);
        });

        it('urlSanitizer runs after the default and its result is written as given', async () => {
          stubSensors();
          const w = urlWindow('https://u:pw@a.com/orders/42?token=abc');
          const seen: string[] = [];
          const store = memStore();
          await launchTracked(
            'tok',
            noSampler({
              window: w.win,
              captureStore: store,
              urlSanitizer: (u) => {
                seen.push(u);
                return u.replace('/orders/42', '/orders/:id');
              },
            }),
          );
          expect(seen).toEqual(['https://u:%3Credacted%3E@a.com/orders/42?token=%3Credacted%3E']);
          expect(await rowsOf(store, 'url')).toEqual([
            'https://u:%3Credacted%3E@a.com/orders/:id?token=%3Credacted%3E',
          ]);
        });

        it('a throwing urlSanitizer is reported, writes nothing, and never fails the launch', async () => {
          stubSensors();
          const w = urlWindow('https://a.com/x');
          const onError = vi.fn();
          const store = memStore();
          await launchTracked(
            'tok',
            noSampler({
              window: w.win,
              captureStore: store,
              onError,
              urlSanitizer: () => {
                throw new Error('hook');
              },
            }),
          );
          expect(await rowsOf(store, 'url')).toEqual([]);
          expect(onError).toHaveBeenCalledTimes(1);
        });

        it('a non-function urlSanitizer is ignored and reported; the default still writes', async () => {
          stubSensors();
          const w = urlWindow('https://a.com/x?token=1');
          const onError = vi.fn();
          const store = memStore();
          await launchTracked(
            'tok',
            noSampler({
              window: w.win,
              captureStore: store,
              onError,
              urlSanitizer: 'nope' as never,
            }),
          );
          expect(await rowsOf(store, 'url')).toEqual(['https://a.com/x?token=%3Credacted%3E']);
          expect(onError).toHaveBeenCalledTimes(1);
          expect(String(onError.mock.calls[0]?.[0])).toMatch(/urlSanitizer must be a function/);
        });

        it('a window without a location writes no url and reports nothing', async () => {
          stubSensors();
          const onError = vi.fn();
          const store = memStore();
          await launchTracked(
            'tok',
            noSampler({ window: fakeWindow().win, captureStore: store, onError }),
          );
          expect(await rowsOf(store, 'url')).toEqual([]);
          expect(onError).not.toHaveBeenCalled();
        });
      });

      it('displays is omitted (not 0) when the window has no readable screen or pixel ratio', async () => {
        stubSensors(); // the stubbed screen has no width/height
        const w = fakeWindow();
        Object.assign(w.win, { devicePixelRatio: 2 });
        const store = memStore();
        await launchTracked('tok', noSampler({ window: w.win, captureStore: store }));
        expect(await rowsOf(store, 'displays')).toEqual([]);
      });

      it('records main_thread_lag_ms as timer drift on the INJECTED window clock, visible only, with a fresh baseline after a hide', async () => {
        stubSensors();
        const d = mkDoc(true);
        const w = fakeWindow();
        let clock = 5_000;
        Object.defineProperty(w.win, 'performance', {
          value: { now: () => clock },
          configurable: true,
        });
        const live = new Map<number, () => void>();
        let nextHandle = 1;
        const store = memStore();
        await launchTracked(
          'tok',
          noSampler({
            window: w.win,
            document: d.doc as unknown as Document,
            captureStore: store,
            scheduler: {
              setInterval: (cb, ms) => {
                if (ms !== 1000) return 'other';
                const h = nextHandle++;
                live.set(h, cb);
                return h;
              },
              clearInterval: (h) => void live.delete(h as number),
            },
          }),
        );
        const runTicks = (): void => {
          for (const cb of [...live.values()]) cb();
        };
        clock += 1000;
        runTicks(); // on time
        clock += 1000 + 300; // a 300 ms block spans the next tick
        runTicks();
        const before = live.size;
        d.setVisible(false);
        const hiddenTimers = live.size;
        clock += 60_000;
        d.setVisible(true); // a fresh baseline: the hidden minute is not lag
        clock += 1000;
        runTicks();
        // fps shares the 1 s cadence but emits its own name; only the lag rows are read here
        expect(await rowsOf(store, 'main_thread_lag_ms')).toEqual([0, 300, 0]);
        expect(hiddenTimers).toBeLessThan(before); // hiding tore the sampling timer(s) down
      });

      it('a hidden injected document never reads the clock for lag (no timer is started)', async () => {
        stubSensors();
        const d = mkDoc(false);
        const w = fakeWindow();
        let reads = 0;
        Object.defineProperty(w.win, 'performance', {
          value: {
            now: () => {
              reads += 1;
              return 0;
            },
          },
          configurable: true,
        });
        await launchTracked(
          'tok',
          noSampler({
            window: w.win,
            document: d.doc as unknown as Document,
            captureStore: memStore(),
          }),
        );
        expect(reads).toBe(0);
      });

      it('a hostile devicePixelRatio getter never fails launch and is reported', async () => {
        stubSensors();
        vi.stubGlobal('screen', { width: 390, height: 844 });
        const w = fakeWindow();
        Object.defineProperty(w.win, 'devicePixelRatio', {
          get(): never {
            throw new Error('devicePixelRatio blocked');
          },
          configurable: true,
        });
        const onError = vi.fn();
        const store = memStore();
        const client = await launchTracked(
          'tok',
          noSampler({ window: w.win, captureStore: store, onError }),
        );
        const messages = onError.mock.calls.map((c) => (c[0] as Error).message);
        expect(messages).toContain('devicePixelRatio blocked');
        expect(await rowsOf(store, 'displays')).toEqual([]);
        await client.stop();
      });

      it('a systemMetricsSampler override builds neither displays nor the lag timer', async () => {
        stubSensors();
        vi.stubGlobal('screen', { width: 390, height: 844 });
        const d = mkDoc(true);
        const w = fakeWindow();
        let reads = 0;
        Object.assign(w.win, { devicePixelRatio: 2 });
        Object.defineProperty(w.win, 'performance', {
          value: {
            now: () => {
              reads += 1;
              return 0;
            },
          },
          configurable: true,
        });
        const store = memStore();
        await launchTracked(
          'tok',
          baseOptions({
            window: w.win,
            document: d.doc as unknown as Document,
            captureStore: store,
          }),
        );
        expect(await rowsOf(store, 'displays')).toEqual([]);
        expect(reads).toBe(0); // no lag timer was even built
      });

      it('a systemMetricsSampler override omits app_state and fps with the other sensor traces', async () => {
        stubSensors();
        const d = mkDoc(true);
        const w = fakeWindow();
        let armed = 0;
        Object.assign(w.win, {
          requestAnimationFrame() {
            armed += 1;
            return armed;
          },
        });
        const store = memStore();
        await launchTracked(
          'tok',
          baseOptions({
            window: w.win,
            document: d.doc as unknown as Document,
            captureStore: store,
          }),
        );
        expect(await rowsOf(store, 'app_state')).toEqual([]);
        expect(armed).toBe(0); // no frame loop was even built
      });
    });

    it('a systemMetricsSampler REPLACES the sensor traces (no duplicate heap rows, no sensor listeners); battery still runs', async () => {
      stubSensors();
      const w = fakeWindow();
      const store = memStore();
      await launchTracked(
        'tok',
        baseOptions({
          window: w.win,
          captureStore: store,
          captureSystemEvents: false,
          systemMetricsSampler: () => [{ name: 'ram_js_heap_used', value: 42 }],
        }),
      );
      const names = ((await drain(store, 'traces.system')) ?? []).map(
        (e) => (e.data as { name: string; value: unknown }).name,
      );
      expect(names.filter((n) => n === 'ram_js_heap_used')).toHaveLength(1);
      expect(names).not.toContain('connection');
      expect(names).not.toContain('orientation');
      expect(w.count('online') + w.count('offline')).toBe(0);
      expect(w.count('orientationchange')).toBe(1); // the video.aux viewport source, via the UiTracker
    });

    it('an offline event is captured as a not_reachable connection row', async () => {
      stubSensors();
      const nav = (globalThis as { navigator: { onLine: boolean } }).navigator;
      const w = fakeWindow();
      const store = memStore();
      await launchTracked('tok', noSampler({ window: w.win, captureStore: store }));
      nav.onLine = false;
      w.emit('offline', {});
      const types = ((await drain(store, 'traces.system')) ?? [])
        .map((e) => e.data as { name: string; value: { type?: string } })
        .filter((d) => d.name === 'connection')
        .map((d) => d.value.type);
      expect(types).toEqual(['wifi', 'not_reachable']);
    });
  });

  it('wires the network capture provider (captureNetwork on): a fetch yields a network entry', async () => {
    const slot = globalThis as unknown as {
      fetch?: (i: unknown, init?: unknown) => Promise<unknown>;
    };
    const real = slot.fetch;
    slot.fetch = async () => ({
      status: 200,
      statusText: 'OK',
      redirected: false,
      headers: { forEach: () => {} },
      clone: () => ({ body: null }),
    });
    const store = memStore();
    try {
      await launchTracked('tok', baseOptions({ captureNetwork: true, captureStore: store }));
      await (slot.fetch as (i: unknown) => Promise<unknown>)('https://x.test/');
      await new Promise((r) => setTimeout(r, 0));
      const net = await drain(store, 'network');
      expect(net?.length ?? 0).toBeGreaterThan(0); // provider wired → the fetch was captured
    } finally {
      slot.fetch = real;
    }
  });

  describe('failed resource loads (#492)', () => {
    const brokenImg = (src: string) => ({ nodeType: 1, tagName: 'IMG', src, currentSrc: src });

    it('a failed <img> load becomes a failed network entry with the URL redacted by the shared network sanitizer', async () => {
      const w = fakeWindow();
      const store = memStore();
      await launchTracked(
        'tok',
        baseOptions({ window: w.win, captureNetwork: true, captureStore: store }),
      );
      w.emit('error', { target: brokenImg('https://cdn.test/a.png?token=sekret123&w=2') });
      const net = ((await drain(store, 'network')) ?? []).map(
        (e) => e.data as Record<string, unknown>,
      );
      expect(net.map((e) => e.type)).toEqual(['before', 'error']);
      expect(net[1]).toMatchObject({
        mechanism: 'fetch',
        method: 'GET',
        customError: 'img load failed',
      });
      expect(String(net[1]?.url)).toContain('https://cdn.test/a.png');
      expect(JSON.stringify(net)).not.toContain('sekret123');
    });

    it('a web font that fails to load (document.fonts loadingerror) becomes a failed network entry (#505)', async () => {
      const w = fakeWindow();
      const store = memStore();
      const fontListeners: Array<(e: Event) => void> = [];
      (w.win as unknown as { document: unknown }).document = {
        fonts: {
          addEventListener: (_t: string, l: (e: Event) => void) => fontListeners.push(l),
          removeEventListener: () => undefined,
        },
      };
      await launchTracked(
        'tok',
        baseOptions({ window: w.win, captureNetwork: true, captureStore: store }),
      );
      expect(fontListeners).toHaveLength(1);
      fontListeners[0]?.({
        fontfaces: [{ family: 'Inter', style: 'normal', weight: '400' }],
      } as unknown as Event);
      const net = ((await drain(store, 'network')) ?? []).map(
        (e) => e.data as Record<string, unknown>,
      );
      expect(net[1]).toMatchObject({ type: 'error', customError: 'font load failed' });
      expect(String(net[1]?.url)).toContain('font-face:Inter');
    });

    it('a failure that fires while launch() is still running is reported once the provider starts', async () => {
      const w = fakeWindow();
      const store = memStore();
      const launching = launchTracked(
        'tok',
        baseOptions({ window: w.win, captureNetwork: true, captureStore: store }),
      );
      w.emit('error', { target: brokenImg('https://cdn.test/early.png') }); // nobody is listening yet
      await launching;
      const net = ((await drain(store, 'network')) ?? []).map(
        (e) => e.data as { url: string; type: string },
      );
      expect(net.map((e) => [e.type, e.url])).toEqual([
        ['before', 'https://cdn.test/early.png'],
        ['error', 'https://cdn.test/early.png'],
      ]);
    });

    it('with captureResourceTiming on, a failure from before launch() still reaches the failed-resource provider (#831)', async () => {
      const w = fakeWindow();
      const store = memStore();
      class PO {
        static supportedEntryTypes = ['resource'];
        observe(): void {}
        disconnect(): void {}
      }
      // The sub-resource source reads the BOUND window's observer, never the host's (#849).
      Object.defineProperty(w.win, 'PerformanceObserver', { value: PO });
      const launching = launchTracked(
        'tok',
        baseOptions({
          window: w.win,
          captureNetwork: true,
          captureResourceTiming: true,
          captureStore: store,
        }),
      );
      w.emit('error', { target: brokenImg('https://cdn.test/early.png') });
      await launching;
      const net = ((await drain(store, 'network')) ?? []).map(
        (e) => e.data as { url: string; type: string },
      );
      expect(net.map((e) => [e.type, e.url])).toEqual([
        ['before', 'https://cdn.test/early.png'],
        ['error', 'https://cdn.test/early.png'],
      ]);
    });

    it('an early failure is reported as it was when it failed, even if an onerror fallback rewrote the element', async () => {
      const w = fakeWindow();
      const store = memStore();
      const launching = launchTracked(
        'tok',
        baseOptions({ window: w.win, captureNetwork: true, captureStore: store }),
      );
      const img = {
        ...brokenImg('https://cdn.test/broken.png'),
        getAttribute: () => 'https://cdn.test/broken.png',
      };
      w.emit('error', { target: img });
      img.src = 'https://cdn.test/fallback.png';
      img.currentSrc = 'https://cdn.test/fallback.png';
      img.getAttribute = () => 'https://cdn.test/fallback.png';
      await launching;
      const urls = ((await drain(store, 'network')) ?? []).map(
        (e) => (e.data as { url: string }).url,
      );
      expect(urls).toEqual(['https://cdn.test/broken.png', 'https://cdn.test/broken.png']);
    });

    it('with crash detection off an early failure is still reported, and the window-error buffer stays off', async () => {
      const w = fakeWindow();
      const store = memStore();
      const launching = launchTracked(
        'tok',
        baseOptions({
          window: w.win,
          captureNetwork: true,
          detectCrashes: false,
          captureStore: store,
        }),
      );
      expect(w.count('unhandledrejection')).toBe(0);
      w.emit('error', { target: brokenImg('https://cdn.test/early2.png') });
      await launching;
      const types = ((await drain(store, 'network')) ?? []).map(
        (e) => (e.data as { type: string }).type,
      );
      expect(types).toEqual(['before', 'error']);
    });

    it('with captureNetwork off no early resource buffer is installed', async () => {
      const w = fakeWindow();
      const launching = launchTracked('tok', baseOptions({ window: w.win, captureNetwork: false }));
      expect(w.count('error')).toBe(1); // only the window-error detector's early buffer
      await launching;
    });

    it('is off with captureNetwork: false (no listener, no entry)', async () => {
      const w = fakeWindow();
      const store = memStore();
      await launchTracked(
        'tok',
        baseOptions({ window: w.win, captureNetwork: false, captureStore: store }),
      );
      w.emit('error', { target: brokenImg('https://cdn.test/a.png') });
      expect(await drain(store, 'network')).toBeUndefined();
    });

    it('listens in the CAPTURE phase and removes that same listener on stop()', async () => {
      const calls: Array<['add' | 'remove', string, unknown, unknown]> = [];
      const w = fakeWindow();
      const win = w.win;
      const add = win.addEventListener.bind(win);
      const remove = win.removeEventListener.bind(win);
      (win as { addEventListener: unknown }).addEventListener = (
        type: string,
        l: (e: Event) => void,
        o?: unknown,
      ) => {
        calls.push(['add', type, l, o]);
        add(type, l);
      };
      (win as { removeEventListener: unknown }).removeEventListener = (
        type: string,
        l: (e: Event) => void,
        o?: unknown,
      ) => {
        calls.push(['remove', type, l, o]);
        remove(type, l);
      };
      const client = await launchTracked(
        'tok',
        baseOptions({ window: win, captureNetwork: true, captureStore: memStore() }),
      );
      // Two capture-phase `error` listeners: the early buffer's (released once launched) and the source's own.
      const added = calls.filter(([k, t, , o]) => k === 'add' && t === 'error' && o === true);
      expect(added).toHaveLength(2);
      const afterLaunch = calls.filter(
        ([k, t, , o]) => k === 'remove' && t === 'error' && o === true,
      );
      expect(afterLaunch).toHaveLength(1); // the early buffer's, released as soon as the providers took over
      await client.stop();
      const removed = calls.filter(([k, t, , o]) => k === 'remove' && t === 'error' && o === true);
      for (const [, , listener] of added) {
        expect(removed.map(([, , l]) => l)).toContain(listener);
      }
    });

    it('with captureNetwork on it listens on the window; with it off it does not', async () => {
      const on = fakeWindow();
      const off = fakeWindow();
      await launchTracked('tok', baseOptions({ window: on.win, captureNetwork: true }));
      const onCount = on.count('error');
      vi.unstubAllGlobals();
      await launchTracked(
        'tok',
        baseOptions({ window: off.win, captureNetwork: false, carrier: {} }),
      );
      expect(onCount - off.count('error')).toBe(1);
    });

    it('a failed 5xx image never reaches the HTTP-error detector (it is not a fetch request)', async () => {
      const w = fakeWindow();
      const transport = uploadTransport();
      const perf = { getEntriesByName: () => [{ responseStatus: 503 }] };
      Object.defineProperty(w.win, 'performance', { value: perf });
      const store = memStore();
      await launchTracked(
        'tok',
        baseOptions({
          window: w.win,
          transport,
          captureNetwork: true,
          detectHttpErrors: true,
          captureStore: store,
        }),
      );
      w.emit('error', { target: brokenImg('https://cdn.test/a.png') });
      await new Promise((r) => setTimeout(r, 20));
      const net = ((await drain(store, 'network')) ?? []).map((e) => e.data as { status?: number });
      expect(net.map((e) => e.status)).toEqual([undefined, 503]);
      // (The fake window has no capture/bubble split, so the window error detector also sees this event as a bare
      // `Error`; a real browser never bubbles it. What must be absent is an http-error report.)
      expect(issueSummary(transport) ?? '').not.toMatch(/503|HTTP|cdn\.test/);
    });

    it('a launch with no window at all (a bare runtime) launches without the source', async () => {
      vi.stubGlobal('window', undefined);
      const store = memStore();
      const { window: _omit, ...rest } = baseOptions({ captureNetwork: true, captureStore: store });
      await launchTracked('tok', rest);
      expect(await drain(store, 'network')).toBeUndefined();
    });

    it('a window whose addEventListener getter throws does not fail the launch (reported, source skipped)', async () => {
      const onError = vi.fn();
      const win = fakeWindow().win;
      Object.defineProperty(win, 'addEventListener', {
        get() {
          throw new Error('hostile');
        },
      });
      const store = memStore();
      const client = await launchTracked(
        'tok',
        baseOptions({ window: win as never, captureNetwork: true, captureStore: store, onError }),
      );
      expect(client.isLaunched()).toBe(true);
      expect(onError.mock.calls.some(([e]) => String(e).includes('hostile'))).toBe(true);
    });

    it('a window without an event surface launches without the source', async () => {
      const store = memStore();
      const win = {
        ...fakeWindow().win,
        addEventListener: undefined,
        removeEventListener: undefined,
      };
      await launchTracked(
        'tok',
        baseOptions({ window: win as never, captureNetwork: true, captureStore: store }),
      );
      expect(await drain(store, 'network')).toBeUndefined();
    });
  });

  it('a host the application vetoed with setNetworkEventFilter never appears in a rejection description', async () => {
    const slot = globalThis as unknown as {
      fetch?: (i: unknown, init?: unknown) => Promise<unknown>;
    };
    const real = slot.fetch;
    slot.fetch = async () => ({
      status: 503,
      statusText: 'Unavailable',
      redirected: false,
      headers: { forEach: () => {} },
      clone: () => ({ body: null }),
    });
    const w = fakeWindow();
    const transport = uploadTransport();
    try {
      const client = await launchTracked(
        'tok',
        baseOptions({ window: w.win, transport, captureNetwork: true, captureStore: memStore() }),
      );
      client.setNetworkEventFilter((event) =>
        String((event as { url?: unknown }).url).includes('payroll.corp.internal') ? null : event,
      );
      const call = slot.fetch as (i: unknown) => Promise<unknown>;
      await call('https://payroll.corp.internal/salaries');
      await call('https://shop.test/cart');
      await new Promise((r) => setTimeout(r, 0));
      w.emit('unhandledrejection', { reason: 'denied' });
      await vi.waitFor(() => {
        expect(transport.mock.calls.some(([url]) => String(url).endsWith('/v2/issues'))).toBe(true);
      });
      const issue = transport.mock.calls.find(([url]) => String(url).endsWith('/v2/issues'));
      const text = String((issue?.[1] as HttpRequestOptions).body);
      expect(text).toContain('shop.test'); // the allowed host is still named
      expect(text).not.toContain('payroll.corp.internal');
      // …and the same through the window `error` provider (an opaque cross-origin "Script error." names the failed request hosts too)
      transport.mockClear();
      w.emit('error', { message: 'Script error.', filename: '', lineno: 0, colno: 0, error: null });
      await vi.waitFor(() => {
        expect(transport.mock.calls.some(([url]) => String(url).endsWith('/v2/issues'))).toBe(true);
      });
      const second = transport.mock.calls.find(([url]) => String(url).endsWith('/v2/issues'));
      const secondText = String((second?.[1] as HttpRequestOptions).body);
      expect(secondText).toContain('shop.test');
      expect(secondText).not.toContain('payroll.corp.internal');
    } finally {
      slot.fetch = real;
    }
  });

  // An application REUSES error instances (a module-level `offline`). The component stack a boundary attached belongs to ITS report. The
  // same instance thrown again inside the dedup window is the same incident (no second report to leak onto; the display-only context's
  // one-report scope itself is pinned in core). With PR #324 the rejection of the same instance is a dedup hit (one propagation), and since #659 so is the window `error` (an
  // unhandled error, no longer a crash filed beside it): the boundary's report is the ONE report.
  it('a reused error reported by a boundary, then thrown uncaught and rejected: ONE report, with the component stack', async () => {
    const w = fakeWindow();
    const transport = uploadTransport();
    const client = await launchTracked(
      'tok',
      baseOptions({
        window: w.win,
        transport,
        captureStore: memStore(),
        limitDetectedReports: false,
      }),
    );
    const crashes = (): string[] =>
      transport.mock.calls
        .filter(([url]) => url === 'https://s3.test/put')
        .map(([, options]) => {
          const files = unzipSync((options as HttpRequestOptions).body as Uint8Array);
          return strFromU8(files['crash.json'] as Uint8Array);
        });
    const reused = new Error('offline');
    // what @bugsee/react's boundary does: attach the component stack, then report
    attachDisplayOnlyContext(
      reused,
      Object.assign(new Error('React component stack:'), {
        stack: 'React component stack:\n    in Checkout',
      }),
    );
    await client.logException(reused);
    // A page-alive uncaught error is an unhandled ERROR (#659), so it is the same incident as the logged one (deduped), not a crash
    // filed beside it: a single report, and no later report of the same instance (the rejection) either.
    w.emit('error', { message: 'offline', filename: '', lineno: 0, colno: 0, error: reused });
    w.emit('unhandledrejection', { reason: reused });
    await client.flush();
    expect(crashes()).toHaveLength(1);
    expect(crashes()[0]).toContain('React component stack');
  });

  it('passes onError to the client (a throwing log filter routes its error to onError)', async () => {
    const store = memStore();
    const onError = vi.fn();
    const client = await launchTracked('tok', baseOptions({ captureStore: store, onError }));
    client.setLogEventFilter(() => {
      throw new Error('filter boom');
    });
    console.log('triggers the throwing filter');
    await drain(store, 'log');
    expect(onError).toHaveBeenCalled(); // the client received launch's onError sink
  });

  it('registers window error + unhandledrejection detection providers on the window', async () => {
    const w = fakeWindow();
    await launchTracked('tok', baseOptions({ window: w.win, captureStore: memStore() }));
    expect(w.count('error')).toBe(1);
    expect(w.count('unhandledrejection')).toBe(1);
  });

  it('records a late-handled rejection (rejectionhandled) as a breadcrumb', async () => {
    const w = fakeWindow();
    const store = memStore();
    await launchTracked(
      'tok',
      baseOptions({ window: w.win, transport: uploadTransport(), captureStore: store }),
    );
    expect(w.count('rejectionhandled')).toBe(1);
    const promise = Promise.resolve();
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(5_000);
    w.emit('unhandledrejection', { promise, reason: new Error('late one') });
    now.mockReturnValue(5_250);
    w.emit('rejectionhandled', { promise });
    now.mockRestore();
    const crumbs = await drain(store, 'breadcrumbs');
    expect(crumbs?.map((e) => e.data)).toStrictEqual([
      expect.objectContaining({
        category: 'unhandledrejection.handled',
        message: 'A rejection that had been flagged unhandled was handled late',
        data: { delayMs: 250 },
      }),
    ]);
  });

  describe('flood control of detected errors (limitDetectedReports)', () => {
    const flood = async (limitDetectedReports: unknown) => {
      const w = fakeWindow();
      const transport = uploadTransport();
      const client = await launchTracked(
        'tok',
        baseOptions({
          window: w.win,
          transport,
          captureStore: memStore(),
          ...(limitDetectedReports !== undefined
            ? { limitDetectedReports: limitDetectedReports as boolean }
            : {}),
        }),
      );
      const thrown = 'NS_ERROR_NOT_INITIALIZED';
      for (let i = 0; i < 8; i++) {
        w.emit('error', { message: thrown, filename: '', lineno: 0, colno: 0, error: thrown });
      }
      await client.flush();
      return transport.mock.calls.filter(([url]) => String(url).endsWith('/v2/issues')).length;
    };

    it('forwards the bag to the client: perSignature 2 sends 2 of 8 identical errors', async () => {
      expect(await flood({ perSignature: 2 })).toBe(2);
    });

    it('is ON by default: 5 of 8', async () => {
      expect(await flood(undefined)).toBe(5);
    });

    it('`false` sends all 8', async () => {
      expect(await flood(false)).toBe(8);
    });

    // The budgets belong to the client: `relaunch()` builds a new one, so they start over (the README says so).
    it('relaunch() starts every budget over: 5 of 8, then 5 of 8 again', async () => {
      const w = fakeWindow();
      const transport = uploadTransport();
      const carrier = {};
      const opts = () =>
        baseOptions({ window: w.win, transport, carrier, captureStore: memStore() });
      const burst = async (client: Bugsee) => {
        const thrown = 'NS_ERROR_NOT_INITIALIZED';
        for (let i = 0; i < 8; i++) {
          w.emit('error', { message: thrown, filename: '', lineno: 0, colno: 0, error: thrown });
        }
        await client.flush();
        return transport.mock.calls.filter(([url]) => String(url).endsWith('/v2/issues')).length;
      };
      expect(await burst(await launchTracked('tok', opts()))).toBe(5);
      const next = await relaunch(opts());
      clients.push(next);
      expect(await burst(next)).toBe(10);
    });
  });

  describe('window errors raised before launch() settles (issue #253)', () => {
    const summaryOf = async (transport: ReturnType<typeof uploadTransport>) => {
      await vi.waitFor(() => {
        expect(transport.mock.calls.some(([url]) => url === 'https://s3.test/put')).toBe(true);
      });
      const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
      const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
      return JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as {
        exception: { reason?: string; name?: string };
      };
    };

    it('reports an error event that fired synchronously after an un-awaited launch()', async () => {
      const w = fakeWindow();
      const transport = uploadTransport();
      const pending = launch(
        'tok',
        baseOptions({ window: w.win, transport, captureStore: memStore() }),
      );
      // The page throws 0 ms after launch() (a top-level throw in the bundle): no listener of the SDK's own exists yet.
      w.emit('error', { error: new Error('top-level boom'), message: 'top-level boom' });
      clients.push(await pending);
      const crash = await summaryOf(transport);
      expect(crash.exception.reason).toBe('top-level boom');
      // The buffering listeners are gone once the real providers took over.
      expect(w.count('error')).toBe(1);
      expect(w.count('unhandledrejection')).toBe(1);
    });

    it('reports a rejection that fired before the launch settled', async () => {
      const w = fakeWindow();
      const transport = uploadTransport();
      const pending = launch(
        'tok',
        baseOptions({ window: w.win, transport, captureStore: memStore() }),
      );
      w.emit('unhandledrejection', { reason: new Error('early rejection') });
      clients.push(await pending);
      expect((await summaryOf(transport)).exception.reason).toBe('early rejection');
    });

    it('does not buffer (and registers nothing) when detectCrashes is false', async () => {
      const w = fakeWindow();
      const pending = launch(
        'tok',
        baseOptions({ window: w.win, captureStore: memStore(), detectCrashes: false }),
      );
      expect(w.count('error')).toBe(0);
      clients.push(await pending);
      expect(w.count('error')).toBe(0);
    });

    it('releases the buffering listeners when the launch itself fails', async () => {
      const w = fakeWindow();
      await expect(
        launch(
          'tok',
          baseOptions({
            window: w.win,
            transport: () => Promise.reject(new Error('x')),
            captureStore: undefined,
            clock: {
              now: () => {
                throw new Error('boom');
              },
            } as never,
          }),
        ),
      ).rejects.toBeDefined();
      expect(w.count('error')).toBe(0);
      expect(w.count('unhandledrejection')).toBe(0);
    });

    it('releases the early resource buffer too when the launch fails (captureNetwork on)', async () => {
      const w = fakeWindow();
      await expect(
        launch(
          'tok',
          baseOptions({
            window: w.win,
            captureNetwork: true,
            transport: () => Promise.reject(new Error('x')),
            captureStore: undefined,
            clock: {
              now: () => {
                throw new Error('boom');
              },
            } as never,
          }),
        ),
      ).rejects.toBeDefined();
      expect(w.count('error')).toBe(0);
    });

    it('releases the early resource buffer of a repeat launch (captureNetwork on)', async () => {
      const w = fakeWindow();
      await launchTracked(
        'tok',
        baseOptions({ window: fakeWindow().win, captureNetwork: true, captureStore: memStore() }),
      );
      await launch(
        'tok',
        baseOptions({ window: w.win, captureNetwork: true, captureStore: memStore() }),
      );
      expect(w.count('error')).toBe(0);
    });

    it('a launch that waits for one in flight buffers from its own call: when that launch fails, it reports what was raised meanwhile', async () => {
      const w = fakeWindow();
      const failing = launch(
        'tok',
        baseOptions({
          window: w.win,
          transport: () => Promise.reject(new Error('x')),
          captureStore: undefined,
          clock: {
            now: () => {
              throw new Error('boom');
            },
          } as never,
        }),
      );
      const transport = uploadTransport();
      const waiting = launch(
        'tok',
        baseOptions({ window: w.win, transport, captureStore: memStore() }),
      );
      // Raised while the first launch is still in flight: the failed launch drops what it buffered, the waiter must not.
      w.emit('error', { error: new Error('raised in flight'), message: 'raised in flight' });
      await expect(failing).rejects.toBeDefined();
      clients.push(await waiting);
      expect((await summaryOf(transport)).exception.reason).toBe('raised in flight');
    });

    it('releases the buffering listeners when the launch fails or is a repeat', async () => {
      const w = fakeWindow();
      const first = await launchTracked(
        'tok',
        baseOptions({ window: fakeWindow().win, captureStore: memStore() }),
      );
      expect(first.isLaunched()).toBe(true);
      await launch('tok', baseOptions({ window: w.win, captureStore: memStore() }));
      expect(w.count('error')).toBe(0);
      expect(w.count('unhandledrejection')).toBe(0);
    });
  });

  it('registers no detection listeners when detectCrashes is false', async () => {
    const w = fakeWindow();
    await launchTracked(
      'tok',
      baseOptions({ window: w.win, captureStore: memStore(), detectCrashes: false }),
    );
    expect(w.count('error')).toBe(0);
    expect(w.count('unhandledrejection')).toBe(0);
  });

  describe('rejection origin capture (captureRejectionOrigins)', () => {
    const pageWindow = () => {
      const w = fakeWindow();
      const win = Object.assign(w.win, { Promise, Error });
      return { w, win };
    };
    const crashFrom = async (put: unknown) => {
      const files = unzipSync(
        ((put as [string, HttpRequestOptions])[1] as HttpRequestOptions).body as Uint8Array,
      );
      return JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as {
        exception: {
          name: string;
          frames: { trace: string; function?: string; origin?: string }[];
        };
      };
    };

    it('wraps the page window Promise by default and restores it on stop', async () => {
      const p = pageWindow();
      const client = await launch('tok', baseOptions({ window: p.win, captureStore: memStore() }));
      expect(p.win.Promise).not.toBe(Promise);
      await client.stop();
      expect(p.win.Promise).toBe(Promise);
    });

    it("registers the hook's own frames: a TypeError it raises for a non-callable executor is not the user's there", async () => {
      const p = pageWindow();
      const client = await launch('tok', baseOptions({ window: p.win, captureStore: memStore() }));
      const caught = await new p.win.Promise(class NotCallable {} as unknown as () => void).catch(
        (e: unknown) => e,
      );
      const frames = parseV8Stack(String((caught as Error).stack));
      const hook = frames.filter((f) => f.function === 'instrumented');
      expect(hook.length).toBeGreaterThan(0);
      expect(hook.every((f) => !isUserFrame(f))).toBe(true);
      await client.stop();
    });

    it('leaves the Promise untouched when captureRejectionOrigins is false', async () => {
      const p = pageWindow();
      await launchTracked(
        'tok',
        baseOptions({ window: p.win, captureStore: memStore(), captureRejectionOrigins: false }),
      );
      expect(p.win.Promise).toBe(Promise);
    });

    it('reports an unhandled string rejection at the call that rejected it, not as an unlocated string', async () => {
      const p = pageWindow();
      const transport = uploadTransport();
      await launchTracked(
        'tok',
        baseOptions({ window: p.win, transport, captureStore: memStore() }),
      );
      function loadRecord(): Promise<never> {
        return p.win.Promise.reject('Object Not Found Matching Id:2');
      }
      const promise = loadRecord();
      promise.catch(() => undefined);
      p.w.emit('unhandledrejection', { reason: 'Object Not Found Matching Id:2', promise });
      await vi.waitFor(() => {
        expect(transport.mock.calls.some(([url]) => url === 'https://s3.test/put')).toBe(true);
      });
      const crash = await crashFrom(
        transport.mock.calls.find(([url]) => url === 'https://s3.test/put'),
      );
      expect(crash.exception.frames.length).toBeGreaterThan(0);
      expect(crash.exception.frames[0]?.origin).toBe('call');
      expect(crash.exception.frames.some((f) => f.trace.includes('loadRecord'))).toBe(true);
    });

    it('does the same for an executor reject, and finds it again by the promise when the event reason differs', async () => {
      const p = pageWindow();
      const transport = uploadTransport();
      await launchTracked(
        'tok',
        baseOptions({ window: p.win, transport, captureStore: memStore() }),
      );
      function savePreferences(): Promise<never> {
        return new p.win.Promise((_resolve, reject) => reject({ code: 'quota exceeded' }));
      }
      const promise = savePreferences();
      promise.catch(() => undefined);
      // A host that re-wraps the reason: only the promise still points at the origin.
      p.w.emit('unhandledrejection', { reason: { wrapped: true }, promise });
      await vi.waitFor(() => {
        expect(transport.mock.calls.some(([url]) => url === 'https://s3.test/put')).toBe(true);
      });
      const crash = await crashFrom(
        transport.mock.calls.find(([url]) => url === 'https://s3.test/put'),
      );
      expect(crash.exception.frames.some((f) => f.trace.includes('savePreferences'))).toBe(true);
    });

    it('a header-only Error (no frames by the report parser) is recorded and reported at its call site', async () => {
      const p = pageWindow();
      const transport = uploadTransport();
      await launchTracked(
        'tok',
        baseOptions({ window: p.win, transport, captureStore: memStore() }),
      );
      const headerOnly = { name: 'Error', message: 'header only', stack: 'Error: header only' };
      function thrower(): Promise<never> {
        return p.win.Promise.reject(headerOnly);
      }
      const promise = thrower();
      promise.catch(() => undefined);
      p.w.emit('unhandledrejection', { reason: headerOnly, promise });
      await vi.waitFor(() => {
        expect(transport.mock.calls.some(([url]) => url === 'https://s3.test/put')).toBe(true);
      });
      const crash = await crashFrom(
        transport.mock.calls.find(([url]) => url === 'https://s3.test/put'),
      );
      expect(crash.exception.frames.some((f) => f.trace.includes('thrower'))).toBe(true);
    });

    it('a launch that throws after the hook went in does not leave the window Promise wrapped', async () => {
      const p = pageWindow();
      const scheduler = {
        setInterval: () => {
          throw new Error('scheduler refused');
        },
        clearInterval: () => {},
      };
      await expect(
        launch('tok', baseOptions({ window: p.win, captureStore: memStore(), scheduler })),
      ).rejects.toThrow('scheduler refused');
      expect(p.win.Promise).toBe(Promise);
    });

    it('a launch that throws after the providers started stops them: no document listener is left, and a later launch then stop leaves none (#787)', async () => {
      const p = pageWindow();
      const doc = fakeWindow();
      const total = (): number =>
        ['pointerdown', 'pointerup', 'change', 'submit', 'focusin', 'keydown', 'click'].reduce(
          (n, type) => n + doc.count(type),
          0,
        );
      const scheduler = {
        setInterval: () => {
          throw new Error('scheduler refused');
        },
        clearInterval: () => {},
      };
      await expect(
        launch(
          'tok',
          baseOptions({
            window: p.win,
            document: doc.win as unknown as Document,
            captureStore: memStore(),
            captureInteractions: true,
            scheduler,
          }),
        ),
      ).rejects.toThrow('scheduler refused');
      expect(total()).toBe(0);
      await launchTracked(
        'tok',
        baseOptions({
          window: p.win,
          document: doc.win as unknown as Document,
          captureStore: memStore(),
          captureInteractions: true,
        }),
      );
      expect(total()).toBeGreaterThan(0);
      await Promise.all(clientsStop());
      expect(total()).toBe(0);
    });

    it('a launch that throws after the disk-space feed went in releases it (no visibilitychange listener left) (#787)', async () => {
      vi.stubGlobal('navigator', {
        language: 'en-US',
        storage: { estimate: () => Promise.resolve({ usage: 1, quota: 10 * 1024 * 1024 }) },
      });
      const p = pageWindow();
      const doc = fakeWindow();
      const held: string[] = [];
      const released: string[] = [];
      const locks: LockManagerLike = {
        request(name, options, callback) {
          if (options.ifAvailable) return Promise.resolve(callback({ name }));
          held.push(name);
          void Promise.resolve(callback({ name })).then(() => released.push(name));
          return new Promise<never>(() => {});
        },
      };
      const scheduler = {
        setInterval: () => {
          throw new Error('scheduler refused');
        },
        clearInterval: () => {},
      };
      try {
        await expect(
          launch(
            'tok',
            baseOptions({
              window: p.win,
              document: doc.win as unknown as Document,
              persist: true,
              indexedDB: new IDBFactory(),
              locks,
              scheduler,
            }),
          ),
        ).rejects.toThrow('scheduler refused');
        expect(doc.count('visibilitychange')).toBe(0);
        // the instance's liveness lock is let go too: a dead launch must not read as alive to sibling tabs
        expect(held.length).toBeGreaterThan(0);
        await vi.waitFor(() => {
          expect(released).toEqual(held);
        });
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('a failed launch commits the capture store before it releases the instance locks, and leaves no window listener (#787)', async () => {
      const p = pageWindow();
      const order: string[] = [];
      const store = memStore();
      let finishFlush: () => void = () => {};
      const flush = (): Promise<void> => {
        order.push('flush');
        return new Promise<void>((resolve) => {
          finishFlush = () => {
            order.push('flush-done');
            resolve();
          };
        });
      };
      const locks: LockManagerLike = {
        request(name, options, callback) {
          if (options.ifAvailable) return Promise.resolve(callback({ name }));
          void Promise.resolve(callback({ name })).then(() => order.push('release'));
          return new Promise<never>(() => {});
        },
      };
      const scheduler = {
        setInterval: () => {
          throw new Error('scheduler refused');
        },
        clearInterval: () => {},
      };
      await expect(
        launch(
          'tok',
          baseOptions({
            window: p.win,
            captureStore: Object.assign(store, { flush }),
            persist: true,
            indexedDB: new IDBFactory(),
            locks,
            scheduler,
          }),
        ),
      ).rejects.toThrow('scheduler refused');
      await vi.waitFor(() => {
        expect(order).toContain('flush');
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(order).toEqual(['flush']); // the commit is still pending: nothing is released under it
      finishFlush();
      await vi.waitFor(() => {
        expect(order).toContain('release');
      });
      expect(order).toEqual(['flush', 'flush-done', 'release']);
      for (const type of ['error', 'unhandledrejection', 'rejectionhandled']) {
        expect(p.w.count(type)).toBe(0);
      }
    });

    it('a throw past client.launch() stops the providers and releases the instance locks exactly once (#787)', async () => {
      const p = pageWindow();
      const doc = fakeWindow();
      const held: string[] = [];
      const released: string[] = [];
      const locks: LockManagerLike = {
        request(name, options, callback) {
          if (options.ifAvailable) return Promise.resolve(callback({ name }));
          held.push(name);
          void Promise.resolve(callback({ name })).then(() => released.push(name));
          return new Promise<never>(() => {});
        },
      };
      // `whenReady` is read after client.launch() returned: the seam for a throw past it.
      const map = new Map<string, Uint8Array>();
      const bundleStore = {
        put: (id: string, b: Uint8Array) => void map.set(id, b),
        list: () => [...map.keys()],
        read: (id: string) => map.get(id),
        remove: (id: string) => void map.delete(id),
      };
      Object.defineProperty(bundleStore, 'whenReady', {
        get() {
          throw new Error('past launch');
        },
      });
      await expect(
        launch(
          'tok',
          baseOptions({
            window: p.win,
            document: doc.win as unknown as Document,
            captureInteractions: true,
            persist: true,
            indexedDB: new IDBFactory(),
            locks,
            bundleStore: bundleStore as BundleStore,
          }),
        ),
      ).rejects.toThrow('past launch');
      expect(['pointerdown', 'change', 'keydown'].map((t) => doc.count(t))).toEqual([0, 0, 0]);
      await vi.waitFor(() => {
        expect(released.length).toBeGreaterThan(0);
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(held.length).toBeGreaterThan(0);
      expect([...released].sort()).toEqual([...held].sort());
    });

    it('stays out when the window Promise was replaced by someone else', async () => {
      const w = fakeWindow();
      class Zone extends (Promise as unknown as new () => object) {}
      const win = Object.assign(w.win, { Promise: Zone, Error });
      await launchTracked('tok', baseOptions({ window: win, captureStore: memStore() }));
      expect(win.Promise).toBe(Zone);
    });
  });

  describe('async origin capture (captureAsyncOrigins)', () => {
    // A page window with a media element whose play() rejects with a stackless NotSupportedError (BGSVIEWER-14).
    const mediaWindow = () => {
      const w = fakeWindow();
      const reason = Object.assign(new Error('The element has no supported sources'), {
        name: 'NotSupportedError',
      });
      Object.defineProperty(reason, 'stack', { value: undefined });
      class HTMLMediaElement {
        tagName = 'VIDEO';
        id = 'hero';
        networkState = 3;
        readyState = 0;
        play(): Promise<void> {
          return Promise.reject(reason);
        }
      }
      const win = Object.assign(w.win, { HTMLMediaElement, Promise, Error });
      return { w, win, reason, original: HTMLMediaElement.prototype.play, Media: HTMLMediaElement };
    };

    it('wraps the always-on platform methods of the page window by default, and restores them on stop', async () => {
      const m = mediaWindow();
      const client = await launch('tok', baseOptions({ window: m.win, captureStore: memStore() }));
      expect(m.Media.prototype.play).not.toBe(m.original);
      await client.stop();
      expect(m.Media.prototype.play).toBe(m.original);
    });

    it('a header-only stack whose text contains an @ still gets the call site, not a bogus frame (recorder and parser agree)', async () => {
      const m = mediaWindow();
      Object.defineProperty(m.reason, 'stack', {
        value: 'NotSupportedError: connect user@host:8080 failed',
      });
      const transport = uploadTransport();
      const client = await launchTracked(
        'tok',
        baseOptions({ window: m.win, transport, captureStore: memStore() }),
      );
      function startPlayback(): Promise<void> {
        return new m.Media().play();
      }
      const reason = await startPlayback().catch((e: unknown) => e);
      await client.logException(reason);
      const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
      const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
      const crash = JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as {
        exception: { frames: { trace: string; origin?: string }[] };
      };
      expect(crash.exception.frames.length).toBeGreaterThan(0);
      expect(crash.exception.frames.every((f) => f.origin === 'call')).toBe(true);
      expect(crash.exception.frames.some((f) => f.trace.includes('startPlayback'))).toBe(true);
    });

    it('logException (so every framework adapter) gets the Target line, and the call site before a linked cause', async () => {
      const m = mediaWindow();
      const transport = uploadTransport();
      const client = await launchTracked(
        'tok',
        baseOptions({ window: m.win, transport, captureStore: memStore() }),
      );
      function startPlayback(): Promise<void> {
        return new m.Media().play();
      }
      const reason = (await startPlayback().catch((e: unknown) => e)) as Error;
      // what @bugsee/react's linkComponentStack does before it reports
      attachDisplayOnlyContext(
        reason,
        Object.assign(new Error('React component stack:'), {
          stack: 'React component stack:\n    in Player',
        }),
      );
      await client.logException(reason);
      const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
      const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
      const request = JSON.parse(strFromU8(files['request.json'] as Uint8Array)) as {
        description?: string;
      };
      const description = request.description ?? '';
      expect(description).toContain('startPlayback');
      expect(description).toContain('Target: <video id="hero"> networkState=3 readyState=0');
      expect(description.indexOf('startPlayback')).toBeLessThan(description.indexOf('Caused by'));
    });

    it('arms the armed rows when a stackless error is reported through logException (no unhandledrejection involved)', async () => {
      const w = fakeWindow();
      const reason = Object.assign(new Error('The source image cannot be decoded.'), {
        name: 'EncodingError',
      });
      Object.defineProperty(reason, 'stack', { value: undefined });
      class HTMLImageElement {
        decode(): Promise<void> {
          return Promise.reject(reason);
        }
      }
      const win = Object.assign(w.win, { HTMLImageElement, Promise, Error });
      const original = HTMLImageElement.prototype.decode;
      const client = await launchTracked(
        'tok',
        baseOptions({ window: win, captureStore: memStore() }),
      );
      expect(HTMLImageElement.prototype.decode).toBe(original); // an armed row costs nothing until the first failure
      await client.logException(reason);
      expect(HTMLImageElement.prototype.decode).not.toBe(original);
    });

    it('restores the platform methods when the collector switches the SDK off (KILL_SDK), not only on stop()', async () => {
      const m = mediaWindow();
      const transport = vi.fn<HttpTransport>(async (url: string) => {
        if (url.endsWith('/v2/sessions')) {
          return { status: 200, headers: {}, body: jsonBody({ access_token: 'access' }) };
        }
        // 99099 KillSdk, as the collector sends it: HTTP 200 and the verdict in the envelope
        return {
          status: 200,
          headers: {},
          body: jsonBody({
            ok: false,
            error: { type: 'KillSdk', message: 'switched off', code: 99099 },
          }),
        } satisfies HttpResponse;
      });
      const client = await launchTracked(
        'tok',
        baseOptions({ window: m.win, transport, captureStore: memStore() }),
      );
      expect(m.Media.prototype.play).not.toBe(m.original);
      await client.logException(new Error('trips the kill verdict'));
      expect(m.Media.prototype.play).toBe(m.original);
    });

    it('leaves the platform untouched when captureAsyncOrigins is false', async () => {
      const m = mediaWindow();
      await launchTracked(
        'tok',
        baseOptions({ window: m.win, captureStore: memStore(), captureAsyncOrigins: false }),
      );
      expect(m.Media.prototype.play).toBe(m.original);
    });

    it('puts the call site of a stackless platform rejection into the logException crash.json', async () => {
      const m = mediaWindow();
      const transport = uploadTransport();
      const client = await launchTracked(
        'tok',
        baseOptions({ window: m.win, transport, captureStore: memStore() }),
      );
      function startPlayback(): Promise<void> {
        return new m.Media().play();
      }
      const reason = await startPlayback().catch((e: unknown) => e);
      await client.logException(reason);
      const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
      const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
      const crash = JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as {
        exception: { name: string; frames: { trace: string; origin?: string }[] };
      };
      expect(crash.exception.name).toBe('NotSupportedError');
      expect(crash.exception.frames.length).toBeGreaterThan(0);
      expect(crash.exception.frames.every((f) => f.origin === 'call')).toBe(true);
      expect(crash.exception.frames.some((f) => f.trace.includes('startPlayback'))).toBe(true);
    });

    it('reports a stackless error that reaches the window error event (a React root with no boundary) with its call site', async () => {
      const m = mediaWindow();
      const transport = uploadTransport();
      await launchTracked(
        'tok',
        baseOptions({ window: m.win, transport, captureStore: memStore() }),
      );
      function startPlayback(): Promise<void> {
        return new m.Media().play();
      }
      await startPlayback().catch(() => undefined);
      m.w.emit('error', { error: m.reason, message: 'x', filename: '', lineno: 0, colno: 0 });
      await vi.waitFor(() => {
        expect(transport.mock.calls.some(([url]) => url === 'https://s3.test/put')).toBe(true);
      });
      const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
      const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
      const crash = JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as {
        exception: { frames: { origin?: string }[] };
      };
      expect(crash.exception.frames[0]?.origin).toBe('call');
    });

    it('reports a stackless rejection that reaches the window with its call site', async () => {
      const m = mediaWindow();
      const transport = uploadTransport();
      await launchTracked(
        'tok',
        baseOptions({ window: m.win, transport, captureStore: memStore() }),
      );
      function startPlayback(): Promise<void> {
        return new m.Media().play();
      }
      await startPlayback().catch(() => undefined);
      m.w.emit('unhandledrejection', { reason: m.reason });
      await vi.waitFor(() => {
        expect(transport.mock.calls.some(([url]) => url === 'https://s3.test/put')).toBe(true);
      });
      const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
      const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
      const crash = JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as {
        exception: { frames: { origin?: string }[] };
      };
      expect(crash.exception.frames.length).toBeGreaterThan(0);
      expect(crash.exception.frames[0]?.origin).toBe('call');
    });
  });

  describe('logException of a failed dynamic import (stackless module-load failure)', () => {
    // Chrome ships only the header line as the stack: no frames.
    const importFailure = (
      message = 'Failed to fetch dynamically imported module: https://app.example.com/chunk-ABC123.js',
    ) => {
      const error = new TypeError(message);
      error.stack = `TypeError: ${message}`;
      return error;
    };
    const crashOf = async (options: BugseeLaunchOptions, failure: Error = importFailure()) => {
      const transport = uploadTransport();
      const client = await launchTracked(
        'tok',
        baseOptions({ transport, captureStore: memStore(), ...options }),
      );
      await client.logException(failure);
      const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
      const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
      return JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as {
        handled: boolean;
        exception: { frames: { trace: string }[] };
      };
    };

    it('names the failed module in a frame, not an empty stack', async () => {
      const crash = await crashOf({});
      expect(crash.handled).toBe(true);
      expect(crash.exception.frames.length).toBe(1);
      expect(crash.exception.frames[0]?.trace).toContain('chunk-ABC123.js');
    });

    it("groups Safari's nameless failure under the unknown-module frame", async () => {
      const crash = await crashOf({}, importFailure('Importing a module script failed.'));
      expect(crash.exception.frames.length).toBe(1);
      expect(crash.exception.frames[0]?.trace).toContain('<unknown module>');
    });

    it('marks the frame as inferred when Safari names nothing and Resource Timing supplies the module', async () => {
      const spy = vi.spyOn(performance, 'getEntriesByType').mockReturnValue([
        {
          name: 'https://app.example.com/chunk-GUESS.js',
          initiatorType: 'script',
          responseStatus: 404,
          responseEnd: performance.now(),
        },
      ] as unknown as PerformanceEntryList);
      try {
        const crash = await crashOf({}, importFailure('Importing a module script failed.'));
        expect(crash.exception.frames.length).toBe(1);
        expect(crash.exception.frames[0]?.trace).toContain('chunk-GUESS.js');
        expect(crash.exception.frames[0]?.trace).toContain('import() [inferred]');
      } finally {
        spy.mockRestore();
      }
    });

    it('does so even with async-origin capture off', async () => {
      const crash = await crashOf({ captureAsyncOrigins: false });
      expect(crash.exception.frames[0]?.trace).toContain('chunk-ABC123.js');
    });
  });

  it('removes the detection listeners on stop', async () => {
    const w = fakeWindow();
    const client = await launch('tok', baseOptions({ window: w.win, captureStore: memStore() }));
    expect(w.count('error')).toBe(1);
    await client.stop();
    expect(w.count('error')).toBe(0);
    expect(w.count('unhandledrejection')).toBe(0);
  });

  it('tags every SDK request with X-Bugsee-Internal and targets the default endpoint', async () => {
    const transport = uploadTransport();
    const client = await launchTracked('tok', baseOptions({ transport, captureStore: memStore() }));
    await client.logException(new Error('x'));
    expect(transport.mock.calls[0]?.[0]).toBe('https://api.bugsee.com/v2/sessions');
    const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
    expect((put?.[1] as HttpRequestOptions).headers?.['x-bugsee-internal']).toBe('1');
  });

  it('honours a custom endpoint', async () => {
    const transport = uploadTransport();
    const client = await launchTracked(
      'tok',
      baseOptions({ transport, captureStore: memStore(), endpoint: 'https://eu.bugsee.test' }),
    );
    await client.logException(new Error('x'));
    expect(transport.mock.calls[0]?.[0]).toBe('https://eu.bugsee.test/v2/sessions');
  });

  it('builds a web environment envelope with sdk version, gates, and app defaults', async () => {
    const transport = uploadTransport();
    const client = await launchTracked('tok', baseOptions({ transport, captureStore: memStore() }));
    await client.logException(new Error('x'));
    const env = (
      JSON.parse(String((transport.mock.calls[0]?.[1] as HttpRequestOptions).body)) as {
        environment: EnvironmentEnvelope;
      }
    ).environment;
    // The OS, derived in-browser — `platform` is no longer the sandbox tag with a UA string for a
    // version, and the runtime/browser identity has its own blocks.
    expect(env.platform.type).toBe('macos');
    expect(env.platform.version).toBe('10.15.7');
    expect(env.browser).toEqual({
      type: 'Chrome',
      version: '119.0.0.0',
      user_agent: probe.userAgent(),
    });
    expect(env.runtime).toEqual({ type: 'web', version: '119.0.0.0' });
    expect(env.sdk.options).toMatchObject({
      [optionKeyToWire(BugseeOption.CaptureLogs)]: true,
      [optionKeyToWire(BugseeOption.CaptureNetwork)]: false,
    });
    expect(env.app?.package_id).toBe('unknown');
  });

  it('reports maxDataSize (default 20 MB without a durable store) in the wire-form sdk.options, and honors an override', async () => {
    const sdkOptions = async (over: Partial<BugseeLaunchOptions>) => {
      const transport = uploadTransport();
      const client = await launchTracked(
        'tok',
        baseOptions({ transport, captureStore: memStore(), carrier: {}, ...over }),
      );
      await client.logException(new Error('x'));
      return (
        JSON.parse(String((transport.mock.calls[0]?.[1] as HttpRequestOptions).body)) as {
          environment: EnvironmentEnvelope;
        }
      ).environment.sdk.options as Record<string, unknown>;
    };
    expect((await sdkOptions({}))[optionKeyToWire(BugseeOption.MaxDataSize)]).toBe(20);
    expect((await sdkOptions({ maxDataSize: 7 }))[optionKeyToWire(BugseeOption.MaxDataSize)]).toBe(
      7,
    );
  });

  describe('maxDataSize default follows where the window lives', () => {
    // The cap bounds what the window can hold. In memory it IS the heap cost; in IndexedDB the window is not in the heap,
    // so it can be larger. Streaming export no longer copies the window at report time, so neither default raises the peak.
    const effective = async (over: Partial<BugseeLaunchOptions>): Promise<unknown> => {
      const transport = uploadTransport();
      const client = await launchTracked('tok', baseOptions({ transport, carrier: {}, ...over }));
      await client.logException(new Error('x'));
      const sent = JSON.parse(
        String(
          (
            transport.mock.calls.find(([url]) =>
              String(url).endsWith('/v2/issues'),
            )?.[1] as HttpRequestOptions
          ).body,
        ),
      ) as { environment: EnvironmentEnvelope };
      return (sent.environment.sdk.options as Record<string, unknown>)[
        optionKeyToWire(BugseeOption.MaxDataSize)
      ];
    };

    it('is 30 MB with a durable (IndexedDB) capture store', async () => {
      expect(
        await effective({ persist: true, indexedDB: new IDBFactory(), locks: fakeWebLocks() }),
      ).toBe(30);
    });

    it('is 20 MB when the window is held in memory (persist off, or an injected store)', async () => {
      expect(await effective({ persist: false })).toBe(20);
      expect(
        await effective({
          persist: true,
          captureStore: memStore(),
          indexedDB: new IDBFactory(),
          locks: fakeWebLocks(),
        }),
      ).toBe(20);
    });

    it('an explicit maxDataSize wins over both defaults', async () => {
      expect(
        await effective({
          persist: true,
          indexedDB: new IDBFactory(),
          locks: fakeWebLocks(),
          maxDataSize: 12,
        }),
      ).toBe(12);
      expect(await effective({ persist: false, maxDataSize: 12 })).toBe(12);
    });
  });

  it('passes app identity through to the environment', async () => {
    const transport = uploadTransport();
    const client = await launchTracked(
      'tok',
      baseOptions({
        transport,
        captureStore: memStore(),
        appId: 'com.acme.web',
        appVersion: '2.0',
        appBuild: '9',
      }),
    );
    await client.logException(new Error('x'));
    const env = (
      JSON.parse(String((transport.mock.calls[0]?.[1] as HttpRequestOptions).body)) as {
        environment: EnvironmentEnvelope;
      }
    ).environment;
    expect(env.app).toMatchObject({ package_id: 'com.acme.web', version: '2.0', build: '9' });
  });

  it('registers the process-global interceptor singletons on the carrier (one patch each)', async () => {
    const carrier = {};
    await launchTracked('tok', baseOptions({ captureStore: memStore(), carrier }));
    const reg = getCarrier(carrier).interceptors;
    expect(reg.get('console')).toBeDefined();
    expect(reg.get('fetch')).toBeDefined();
    expect(reg.get('browser-input')).toBeDefined();
    expect(reg.get('browser-ui-breadcrumbs')).toBeDefined();
    // The frame `browser-input`'s coordinates are measured in — shared on the carrier for the same
    // reason the input source is: one set of window listeners per process, not one per launch.
    expect(reg.get('browser-viewport')).toBeDefined();
    // The navigation source behind the `url` trace: shared so `history` is patched once per process.
    expect(reg.get('browser-navigation')).toBeDefined();
    // console + browser-input + browser-ui-breadcrumbs + browser-viewport + browser-navigation + browser-csp-violations + browser-reporting-observer + browser-ui-state + the 6
    // cross-runtime network leaves (fetch/xhr/sendBeacon/websocket/sse/webtransport) = 14. No node-http.
    expect(reg.get('sendbeacon')).toBeDefined();
    expect(reg.size).toBe(14);
  });

  it('is a per-process singleton: a second launch() warns, is ignored, and returns the first', async () => {
    const carrier = {};
    const onError = vi.fn();
    const first = await launchTracked(
      'tok',
      baseOptions({ captureStore: memStore(), carrier, onError }),
    );
    const second = await launchTracked(
      'tok',
      baseOptions({ captureStore: memStore(), carrier, onError }),
    );
    expect(second).toBe(first);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });

  it('recovers (re-uploads) a bundle a prior run left in the durable store', async () => {
    const { store, map } = bundleMemStore();
    const id = 'leftover-1';
    map.set(id, pendingBundle('a prior crash'));
    const transport = uploadTransport();
    // onError passed alongside a bundleStore so the durable pipeline's onError wiring is exercised.
    await launchTracked(
      'tok',
      baseOptions({ transport, bundleStore: store, captureStore: memStore(), onError: vi.fn() }),
    );
    await vi.waitFor(() => expect(map.has(id)).toBe(false)); // recovered → uploaded → removed
    expect(transport.mock.calls.some(([url]) => url === 'https://s3.test/put')).toBe(true);
  });

  it('does not recover when recover is false (the leftover bundle stays)', async () => {
    const { store, map } = bundleMemStore();
    const id = 'leftover-2';
    map.set(id, pendingBundle('a prior crash'));
    await launchTracked(
      'tok',
      baseOptions({ bundleStore: store, captureStore: memStore(), recover: false }),
    );
    await new Promise((r) => setTimeout(r, 5));
    expect(map.has(id)).toBe(true); // never recovered
  });

  it('persists then removes a bundle through the durable queue on a successful upload', async () => {
    const { store, puts, map } = bundleMemStore();
    const transport = uploadTransport();
    const client = await launchTracked(
      'tok',
      baseOptions({ transport, bundleStore: store, captureStore: memStore() }),
    );
    await client.logException(new Error('boom'));
    await vi.waitFor(() => expect(puts.length).toBeGreaterThan(0)); // persisted before upload
    await vi.waitFor(() => expect(map.size).toBe(0)); // removed after a successful upload
  });

  it('defers recovery until an async (persistent) bundle store has hydrated', async () => {
    // A persistent store with controllable hydration: recover() must wait for whenReady so list() sees
    // the leftover (a synchronous store recovers immediately and would miss a not-yet-hydrated one).
    let resolveLoad: (entries: Array<[string, Uint8Array]>) => void = () => {};
    const blob: AsyncBlobStore = {
      loadAll: () => new Promise((resolve) => (resolveLoad = resolve)),
      put: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    };
    const store = createPersistentBundleStore(blob);
    const transport = uploadTransport();
    await launchTracked(
      'tok',
      baseOptions({ transport, bundleStore: store, captureStore: memStore() }),
    );
    await new Promise((r) => setTimeout(r, 5));
    expect(transport.mock.calls.some(([url]) => url === 'https://s3.test/put')).toBe(false);
    resolveLoad([['left', pendingBundle('prior reload')]]); // hydration surfaces a leftover
    await vi.waitFor(() =>
      expect(transport.mock.calls.some(([url]) => url === 'https://s3.test/put')).toBe(true),
    );
  });

  it('persist:true builds an IndexedDB bundle store and recovers a prior run (dead sibling) leftover', async () => {
    const idb = new IDBFactory();
    // A prior run = a DEAD sibling instance: its bundle sits under its own instance prefix in the
    // per-token coexistence database `bugsee-<hash>`. The reloaded tab (a new instance) recovers it.
    const shared = createIdbBlobStore({
      databaseName: coexistenceDatabaseName('tok'),
      indexedDB: idb,
    });
    await shared.put('priorinst/left-1', pendingBundle('prior crash'));
    const transport = uploadTransport();
    await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        captureStore: memStore(),
        indexedDB: idb,
        locks: fakeWebLocks(),
      }),
    );
    await vi.waitFor(() =>
      expect(transport.mock.calls.some(([url]) => url === 'https://s3.test/put')).toBe(true),
    );
    await vi.waitFor(async () =>
      expect((await shared.loadAll()).some(([k]) => k === 'priorinst/left-1')).toBe(false),
    ); // re-uploaded → removed from the dead sibling's prefix
    expect(issueSummary(transport)).toBe('prior crash'); // the SEEDED dead-sibling bundle was delivered
  });

  it('persist:true with storageBuckets stores the bundle queue in the bugsee bucket, and recovers a leftover from it', async () => {
    const bucketIdb = new IDBFactory();
    const open = vi.fn(() => Promise.resolve({ indexedDB: bucketIdb }));
    const shared = createIdbBlobStore({
      databaseName: coexistenceDatabaseName('tok'),
      indexedDB: bucketIdb,
    });
    await shared.put('priorinst/left-1', pendingBundle('prior crash in the bucket'));
    const transport = uploadTransport();
    await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        captureStore: memStore(),
        storageBuckets: { open },
        locks: fakeWebLocks(),
      }),
    );
    await vi.waitFor(() => expect(issueSummary(transport)).toBe('prior crash in the bucket'));
    expect(open).toHaveBeenCalledWith('bugsee', expect.objectContaining({ durability: 'relaxed' }));
  });

  describe('deleteDrainedLegacyDatabases (opt-in)', () => {
    const legacyWorld = async () => {
      const legacy = new IDBFactory();
      vi.stubGlobal('indexedDB', legacy);
      const local = new Map<string, string>();
      vi.stubGlobal('localStorage', {
        get length() {
          return local.size;
        },
        key: (n: number) => [...local.keys()][n] ?? null,
        getItem: (k: string) => local.get(k) ?? null,
        setItem: (k: string, v: string) => void local.set(k, v),
        removeItem: (k: string) => void local.delete(k),
      });
      await createIdbBlobStore({
        databaseName: coexistenceDatabaseName('tok'),
        indexedDB: legacy,
      }).put('olddead/b1', pendingBundle('left by an older SDK'));
      const base = fakeWebLocks();
      const held = new Set<string>();
      const locks: LockManagerLike = {
        request: (name, options, callback) => {
          if (!options.ifAvailable) held.add(name);
          return base.request(name, options, callback);
        },
        query: () => Promise.resolve({ held: [...held].map((name) => ({ name })) }),
      };
      const bucket = new IDBFactory();
      const launchOnce = async (over: Partial<BugseeLaunchOptions>) => {
        const client = await launchTracked(
          'tok',
          baseOptions({
            persist: true,
            captureStore: memStore(),
            storageBuckets: { open: () => Promise.resolve({ indexedDB: bucket }) },
            locks,
            ...over,
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 150)); // the scan and the cleanup behind it
        await client.stop();
      };
      const ours = async () =>
        (await legacy.databases())
          .map((d) => d.name)
          .filter((n) => n === coexistenceDatabaseName('tok'));
      const stamps = () => [...local.keys()].filter((k) => k.startsWith('bugsee-legacy-cleanup:'));
      return { launchOnce, stamps, ours };
    };

    it('is off by default: the drained legacy database stays and no clock is kept', async () => {
      const w = await legacyWorld();
      await w.launchOnce({});
      await w.launchOnce({});
      expect(await w.ours()).toHaveLength(1);
      expect(w.stamps()).toEqual([]);
    });

    it('null (a plain-JS caller) is off, with no error', async () => {
      const w = await legacyWorld();
      const onError = vi.fn();
      await w.launchOnce({
        deleteDrainedLegacyDatabases: null as unknown as undefined,
        onError,
      });
      expect(onError).not.toHaveBeenCalled();
      expect(w.stamps()).toEqual([]);
      expect(await w.ours()).toHaveLength(1);
    });

    it('true: keeps the default minimum age (the clock starts, nothing is deleted yet)', async () => {
      const w = await legacyWorld();
      await w.launchOnce({ deleteDrainedLegacyDatabases: true });
      await w.launchOnce({ deleteDrainedLegacyDatabases: true });
      await vi.waitFor(() => expect(w.stamps()).toHaveLength(1));
      expect(await w.ours()).toHaveLength(1);
    });

    it('{ minAgeMs } is passed through: an age of 0 deletes it on the next launch', async () => {
      const w = await legacyWorld();
      await w.launchOnce({ deleteDrainedLegacyDatabases: { minAgeMs: 0 } });
      expect(await w.ours()).toHaveLength(1);
      await w.launchOnce({ deleteDrainedLegacyDatabases: { minAgeMs: 0 } });
      await vi.waitFor(async () => expect(await w.ours()).toEqual([]));
    });
  });

  it('storageBuckets: null keeps the default IndexedDB', async () => {
    const open = vi.fn();
    vi.stubGlobal('navigator', { storageBuckets: { open } });
    await launchTracked(
      'tok',
      baseOptions({
        persist: true,
        captureStore: memStore(),
        storageBuckets: null,
        locks: fakeWebLocks(),
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(open).not.toHaveBeenCalled();
  });

  it('SKIPS a LIVE sibling (lock held) while recovering a DEAD one — end to end', async () => {
    const idb = new IDBFactory();
    const locks = fakeWebLocks();
    createWebLockLiveness(locks).holdSelf(instanceLockName('tok', 'livesib')); // a still-open tab
    const shared = createIdbBlobStore({
      databaseName: coexistenceDatabaseName('tok'),
      indexedDB: idb,
    });
    await shared.put('deadsib/b1', pendingBundle('dead tab crash'));
    await shared.put('livesib/b2', pendingBundle('live tab, in flight'));

    const transport = uploadTransport();
    await launchTracked(
      'tok',
      baseOptions({ transport, persist: true, captureStore: memStore(), indexedDB: idb, locks }),
    );

    await vi.waitFor(async () =>
      expect((await shared.loadAll()).some(([k]) => k === 'deadsib/b1')).toBe(false),
    ); // dead sibling recovered
    expect(issueSummary(transport)).toBe('dead tab crash'); // ONLY the dead one delivered
    expect((await shared.loadAll()).some(([k]) => k === 'livesib/b2')).toBe(true); // live sibling untouched
  });

  it('persist:true wraps the capture store in an IndexedDB-backed persistent store', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    // No captureStore override → launch builds the persistent capture store (db 'bugsee-capture-<hash>').
    const client = await launchTracked('tok', baseOptions({ persist: true }));
    expect(client.isLaunched()).toBe(true);
    await new Promise((r) => setTimeout(r, 0)); // let async hydration settle
  });

  describe('persist default', () => {
    const databaseNames = async (idb: IDBFactory): Promise<string[]> =>
      (await idb.databases()).map((d) => d.name ?? '');

    it('persists by default when IndexedDB is available: the capture database is created', async () => {
      const idb = new IDBFactory();
      vi.stubGlobal('indexedDB', idb);
      await launchTracked('tok', baseOptions({ persist: undefined, locks: fakeWebLocks() }));
      await vi.waitFor(async () =>
        expect(await databaseNames(idb)).toContain(captureDatabaseName('tok')),
      );
    });

    it('treats an injected indexedDB as availability too', async () => {
      const idb = new IDBFactory();
      await launchTracked(
        'tok',
        baseOptions({ persist: undefined, indexedDB: idb, locks: fakeWebLocks() }),
      );
      await vi.waitFor(async () =>
        expect(await databaseNames(idb)).toContain(captureDatabaseName('tok')),
      );
    });

    // Reload survival and prefix GC both need Web Locks (recoverIfDead is a no-op without them), so the
    // unattended default must not strand ~10 MB per launch in the origin's quota.
    it('stays in memory by default when IndexedDB exists but Web Locks do not', async () => {
      const idb = new IDBFactory();
      vi.stubGlobal('indexedDB', idb);
      vi.stubGlobal('navigator', {});
      const client = await launchTracked('tok', baseOptions({ persist: undefined }));
      expect(() => client.getService(BundleStoreToken)).toThrow();
      expect(() => client.getService(ReportMarkerStoreToken)).toThrow();
      expect(await databaseNames(idb)).not.toContain(captureDatabaseName('tok'));
    });

    it('persists by default when IndexedDB and the page navigator.locks are both present', async () => {
      const idb = new IDBFactory();
      vi.stubGlobal('indexedDB', idb);
      vi.stubGlobal('navigator', { locks: fakeWebLocks() });
      await launchTracked('tok', baseOptions({ persist: undefined }));
      await vi.waitFor(async () =>
        expect(await databaseNames(idb)).toContain(captureDatabaseName('tok')),
      );
    });

    it('treats a throwing navigator getter as no Web Locks instead of failing launch', async () => {
      vi.stubGlobal('indexedDB', new IDBFactory());
      vi.stubGlobal('navigator', {
        get locks(): never {
          throw new Error('denied');
        },
      });
      const client = await launchTracked('tok', baseOptions({ persist: undefined }));
      expect(client.isLaunched()).toBe(true);
      expect(() => client.getService(BundleStoreToken)).toThrow();
    });

    it('explicit persist:true still opts into the documented no-locks degrade', async () => {
      const idb = new IDBFactory();
      vi.stubGlobal('indexedDB', idb);
      vi.stubGlobal('navigator', {});
      await launchTracked('tok', baseOptions({ persist: true }));
      await vi.waitFor(async () =>
        expect(await databaseNames(idb)).toContain(captureDatabaseName('tok')),
      );
    });

    it('an injected locks manager counts as Web Locks availability for the default', async () => {
      const idb = new IDBFactory();
      vi.stubGlobal('navigator', {});
      await launchTracked(
        'tok',
        baseOptions({ persist: undefined, indexedDB: idb, locks: fakeWebLocks() }),
      );
      await vi.waitFor(async () =>
        expect(await databaseNames(idb)).toContain(captureDatabaseName('tok')),
      );
    });

    // The reported effective options must say what is actually in effect, not the static `false` default.
    describe('the effective persist option follows the capability-based default', () => {
      const PERSIST = 'com.bugsee.option.browser.persist';
      it('reports true when the default turns persistence on', async () => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('navigator', { locks: fakeWebLocks() });
        const client = await launchTracked('tok', baseOptions({ persist: undefined }));
        expect(client.getLaunchOptions()[PERSIST]).toBe(true);
      });

      it('reports false when Web Locks are missing and the default keeps memory', async () => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('navigator', {});
        const client = await launchTracked('tok', baseOptions({ persist: undefined }));
        expect(client.getLaunchOptions()[PERSIST]).toBe(false);
      });

      it('reports false when IndexedDB is missing and the default keeps memory', async () => {
        vi.stubGlobal('indexedDB', undefined);
        vi.stubGlobal('navigator', { locks: fakeWebLocks() });
        const client = await launchTracked('tok', baseOptions({ persist: undefined }));
        expect(client.getLaunchOptions()[PERSIST]).toBe(false);
      });

      it('leaves an explicit true alone, even without Web Locks', async () => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('navigator', {});
        const client = await launchTracked('tok', baseOptions({ persist: true }));
        expect(client.getLaunchOptions()[PERSIST]).toBe(true);
      });

      it('leaves an explicit false alone, even where the default would persist', async () => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('navigator', { locks: fakeWebLocks() });
        const client = await launchTracked('tok', baseOptions({ persist: false }));
        expect(client.getLaunchOptions()[PERSIST]).toBe(false);
      });
    });

    it('stays in memory when persist is false, even with IndexedDB available', async () => {
      const idb = new IDBFactory();
      vi.stubGlobal('indexedDB', idb);
      const client = await launchTracked('tok', baseOptions({ persist: false }));
      expect(() => client.getService(BundleStoreToken)).toThrow();
      expect(() => client.getService(ReportMarkerStoreToken)).toThrow();
    });

    it('stays in memory when there is no IndexedDB at all', async () => {
      vi.stubGlobal('indexedDB', undefined);
      const client = await launchTracked('tok', baseOptions({ persist: undefined }));
      expect(() => client.getService(BundleStoreToken)).toThrow();
      expect(() => client.getService(ReportMarkerStoreToken)).toThrow();
    });

    it('treats a throwing indexedDB getter as absent instead of failing launch', async () => {
      vi.stubGlobal('indexedDB', undefined);
      Object.defineProperty(globalThis, 'indexedDB', {
        configurable: true,
        get: () => {
          throw new Error('denied');
        },
      });
      try {
        const client = await launchTracked('tok', baseOptions({ persist: undefined }));
        expect(client.isLaunched()).toBe(true);
        expect(() => client.getService(BundleStoreToken)).toThrow();
      } finally {
        Object.defineProperty(globalThis, 'indexedDB', {
          configurable: true,
          writable: true,
          value: undefined,
        });
      }
    });

    // Persisting writes captured data at rest, so a non-boolean never turns it on, and it is reported.
    it.each([
      0,
      '',
      'false',
      'true',
      1,
      null,
    ])('persist=%j (invalid) is OFF even with IndexedDB available, and reports', async (bad) => {
      vi.stubGlobal('indexedDB', new IDBFactory());
      const onError = vi.fn();
      const client = await launchTracked(
        'tok',
        baseOptions({ persist: bad as never, onError, locks: fakeWebLocks() }),
      );
      expect(() => client.getService(BundleStoreToken)).toThrow();
      expect(
        onError.mock.calls.filter((c) =>
          String((c[0] as Error).message).startsWith('persist must be a boolean'),
        ),
      ).toHaveLength(1);
    });
  });

  it('threads onError into the persistent capture store', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const client = await launchTracked('tok', baseOptions({ persist: true, onError: vi.fn() }));
    expect(client.isLaunched()).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
  });

  it('persist:true persists a captured part under a per-instance prefix in the per-token capture db', async () => {
    const idb = new IDBFactory();
    vi.stubGlobal('indexedDB', idb);
    const tickCbs: Array<() => void> = [];
    const scheduler = {
      setInterval: (cb: () => void) => {
        tickCbs.push(cb);
        return 'h';
      },
      clearInterval: () => {},
    };
    await launchTracked('tok', baseOptions({ persist: true, scheduler, indexedDB: idb })); // no captureStore override
    console.log('persist-me');
    await new Promise((r) => setTimeout(r, 0)); // let the log reach the store (persisted as captured)
    for (const cb of tickCbs) cb(); // a tick closes the part (rewrites its durable meta)
    await vi.waitFor(async () => {
      // The durable chunk store writes data + meta to db `bugsee-capture-<hash>`, each key instance-prefixed.
      const keys = await createIdbKeyedStore({
        databaseName: captureDatabaseName('tok'),
        storeName: 'capture',
        indexedDB: idb,
      }).keys('');
      expect(keys.length).toBeGreaterThan(0); // a plain memory store would persist nothing here
      expect(keys.every((k) => /^[0-9a-f]{32}\//.test(k))).toBe(true); // every key under an <instanceId>/ prefix
    });
  });
});

// --- capture recovery: a prior run's detected incident is rebuilt + delivered next launch -------

// A transport that satisfies the upload path AND records every signed-PUT body (the delivered bundle).
function recordingTransport() {
  const puts: Uint8Array[] = [];
  const fn = vi.fn<HttpTransport>(async (url: string, options: HttpRequestOptions = {}) => {
    if (url.endsWith('/v2/sessions')) {
      return { status: 200, headers: {}, body: jsonBody({ access_token: 'access' }) };
    }
    if (url.endsWith('/v2/issues')) {
      return {
        status: 200,
        headers: {},
        body: jsonBody({ endpoint: 'https://s3.test/put', issueId: 'i1', recordingId: 'r1' }),
      };
    }
    if (url === 'https://s3.test/put') {
      puts.push(options.body as Uint8Array);
      return { status: 200, headers: {}, body: new Uint8Array() };
    }
    return { status: 200, headers: {}, body: new Uint8Array() } satisfies HttpResponse;
  });
  return { fn, puts };
}

const recoveryClock = { wallNow: () => 1000, monotonicNow: () => 0 }; // launch generation 1000
// No-op scheduler: the live store never ticks, so the live generation is created once (openPart) and
// never re-created after a sweep — making "the live generation survives recovery" deterministic.
const noopScheduler = { setInterval: () => 'h', clearInterval: () => {} };
const logRecord = (data: unknown): StoredEntry => ({
  type: 'log',
  timestamp: 1,
  serialized: JSON.stringify({ timestamp: 1, data }),
});

const captureStoreFor = (idb: IDBFactory) =>
  createIdbKeyedStore({
    databaseName: captureDatabaseName('tok'),
    storeName: 'capture',
    indexedDB: idb,
  });
const markerStoreFor = (idb: IDBFactory) =>
  createIdbBlobStore({
    databaseName: markerDatabaseName('tok'),
    storeName: 'markers',
    indexedDB: idb,
  });

// The capture generations present under ONE sibling instance's prefix (`<id>/m/<gen13>/<chunk12>`).
const siblingGenerations = async (idb: IDBFactory, instanceId: string): Promise<Set<number>> => {
  const metas = await captureStoreFor(idb).readPrefix(`${instanceId}/m/`);
  return new Set(
    metas.map(([key]) => {
      const inner = key.slice(instanceId.length + 1); // `m/<gen>/<chunk>`
      return Number(inner.slice(2, inner.indexOf('/', 2)));
    }),
  );
};
// The marker keys persisted under ONE sibling instance's prefix.
const siblingMarkers = (idb: IDBFactory, instanceId: string): Promise<string[]> =>
  markerStoreFor(idb)
    .loadAll()
    .then((es) => es.map(([k]) => k).filter((k) => k.startsWith(`${instanceId}/`)));

// Seed a SIBLING instance's prior crash (a closed capture chunk + optionally a pending marker) under its
// own `"<instanceId>/"` prefix in the per-token capture/marker databases — exactly how that instance's own
// launch would have written it. A dead sibling has no held lock; a live one holds it (seed that separately).
async function seedSibling(
  idb: IDBFactory,
  instanceId: string,
  gen: number,
  data: unknown,
  withMarker: boolean,
): Promise<void> {
  const backend = createIdbChunkBackend(
    createPrefixedKeyedStore(captureStoreFor(idb), instanceId),
    {
      generation: gen,
      cleanOtherGenerations: false,
    },
  );
  backend.openPart({ generation: gen, number: 0 }, gen);
  backend.appendEntry({ generation: gen, number: 0 }, logRecord(data));
  backend.closePart({ generation: gen, number: 0 }, gen + 100, 0);
  await backend.listGenerations(); // drain the async write queue
  if (withMarker) {
    const marker = {
      generation: gen,
      request: createReportingRequest({ source: { type: 'crash' }, id: `inc-${instanceId}` }),
      attributes: {},
      userIdentifier: null,
    };
    await markerStoreFor(idb).put(
      `${instanceId}/inc-${instanceId}`,
      new TextEncoder().encode(JSON.stringify(marker)),
    );
  }
}

describe('launch — capture recovery (multi-instance)', () => {
  it('recovers a DEAD sibling incident (rebuild+upload, sweep) and NEVER touches a LIVE sibling', async () => {
    const idb = new IDBFactory();
    const locks = fakeWebLocks();
    createWebLockLiveness(locks).holdSelf(instanceLockName('tok', 'livesib')); // a still-open tab
    await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, true); // a crashed tab's pending incident
    await seedSibling(idb, 'livesib', 700, { m: 'live-buffer' }, true); // a LIVE tab's incident + capture
    const { fn: transport, puts } = recordingTransport();

    await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        clock: recoveryClock,
        scheduler: noopScheduler,
        indexedDB: idb,
        locks,
        onError: vi.fn(), // exercise the onError-threaded dead-sibling recovery path
      }),
    );

    // The DEAD sibling's incident is rebuilt from its preserved capture chunks and uploaded.
    await vi.waitFor(() => expect(puts.length).toBeGreaterThanOrEqual(1));
    const files = unzipSync(puts[0] as Uint8Array);
    expect(JSON.parse(strFromU8(files['logs.json'] as Uint8Array))).toEqual([{ m: 'pre-crash' }]);
    expect(strFromU8(files.apptoken as Uint8Array)).toBe('tok');

    // The dead sibling's marker + capture generation are swept...
    await vi.waitFor(async () => expect(await siblingMarkers(idb, 'deadsib')).toEqual([]));
    await vi.waitFor(async () =>
      expect((await siblingGenerations(idb, 'deadsib')).has(500)).toBe(false),
    );
    // And the LIVE sibling's marker + capture are completely untouched (the double-upload fix).
    expect(await siblingMarkers(idb, 'livesib')).toEqual(['livesib/inc-livesib']);
    expect((await siblingGenerations(idb, 'livesib')).has(700)).toBe(true);
    expect(puts).toHaveLength(1); // only the dead sibling was delivered, not the live one
  });

  it('a recovered incident carries NO app.uptime_s (it is this tab’s), while a live report does', async () => {
    const idb = new IDBFactory();
    const locks = fakeWebLocks();
    await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, true);
    const { fn: transport, puts } = recordingTransport();
    const client = await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        clock: recoveryClock,
        scheduler: noopScheduler,
        indexedDB: idb,
        locks,
        systemProbe: { ...probe, uptimeSeconds: () => 77 },
      }),
    );
    await vi.waitFor(() => expect(puts.length).toBeGreaterThanOrEqual(1));
    const appOf = (put: Uint8Array) =>
      (
        JSON.parse(strFromU8(unzipSync(put)['request.json'] as Uint8Array)) as {
          environment: { app: Record<string, unknown> };
        }
      ).environment.app;
    expect(appOf(puts[0] as Uint8Array)).not.toHaveProperty('uptime_s');
    await client.logException(new Error('live'));
    await vi.waitFor(() => expect(puts.length).toBeGreaterThanOrEqual(2));
    expect(appOf(puts[puts.length - 1] as Uint8Array).uptime_s).toBe(77);
  });

  // (recovery double-upload, confirmed on 4 samples — events_count +2 per incident, never +1): the
  // process can die AFTER a crash bundle reaches the durable bundle queue but BEFORE the upload settles —
  // client.ts's submitReport clears the report marker only once that upload settles — leaving a dead
  // sibling with BOTH a pending bundle AND its incident's still-present marker for the SAME crash. Both
  // used to be recovered independently. Exactly one upload must reach the pipeline.
  it('uploads an incident exactly ONCE when its bundle reached the durable queue before the crash', async () => {
    const idb = new IDBFactory();
    const bundleShared = createIdbBlobStore({
      databaseName: coexistenceDatabaseName('tok'),
      indexedDB: idb,
    });
    await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, true); // marker + chunks for inc-deadsib
    // The SAME incident's bundle also reached the durable queue before the process died.
    await bundleShared.put(
      'deadsib/already-staged',
      pendingBundle('pre-crash (staged bundle)', 'inc-deadsib'),
    );
    const { fn: transport, puts } = recordingTransport();

    await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        clock: recoveryClock,
        scheduler: noopScheduler,
        indexedDB: idb,
        locks: fakeWebLocks(),
      }),
    );

    await vi.waitFor(() => expect(puts.length).toBeGreaterThanOrEqual(1));
    await new Promise((r) => setTimeout(r, 20)); // give a (erroneous) second delivery a chance to land
    expect(puts).toHaveLength(1); // NOT twice
    // …and the ONE delivery is the already-assembled bundle, not a rebuild: the staged artifact wins, so
    // nothing that was never uploaded is ever discarded.
    expect(puts[0]).toEqual(new Uint8Array([0x50, 0x4b, 1]));
    await vi.waitFor(async () => expect(await siblingMarkers(idb, 'deadsib')).toEqual([]));
    await vi.waitFor(async () =>
      expect((await bundleShared.loadAll()).some(([k]) => k === 'deadsib/already-staged')).toBe(
        false,
      ),
    ); // the delivered durable copy is dropped only AFTER its upload confirmed
  });

  // The case the previous fix's set-emptiness key silently DELETED: the staged bundle belongs to a
  // DIFFERENT incident than the pending marker (its own marker was cleared on a non-ok upload settle, or
  // it was re-staged by an earlier recovery). Both incidents must be delivered — nothing may be dropped.
  it('delivers BOTH a marker-only incident and a staged bundle that belongs to another incident', async () => {
    const idb = new IDBFactory();
    const bundleShared = createIdbBlobStore({
      databaseName: coexistenceDatabaseName('tok'),
      indexedDB: idb,
    });
    await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, true); // marker + chunks for inc-deadsib
    await bundleShared.put('deadsib/other', pendingBundle('a DIFFERENT incident', 'inc-other'));
    const { fn: transport, puts } = recordingTransport();

    await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        clock: recoveryClock,
        scheduler: noopScheduler,
        indexedDB: idb,
        locks: fakeWebLocks(),
      }),
    );

    await vi.waitFor(() => expect(puts).toHaveLength(2)); // both, never one
    // one upload is the staged blob verbatim; the other is the rebuilt marker bundle (a real zip)
    expect(puts.some((p) => p.length === 3)).toBe(true);
    const rebuilt = puts.find((p) => p.length > 3) as Uint8Array;
    expect(JSON.parse(strFromU8(unzipSync(rebuilt)['logs.json'] as Uint8Array))).toEqual([
      { m: 'pre-crash' },
    ]);
    await vi.waitFor(async () => expect(await siblingMarkers(idb, 'deadsib')).toEqual([]));
    await vi.waitFor(async () => expect(await bundleShared.loadAll()).toEqual([]));
  });

  // The `skipReportIds` pass-through into core's `recoverReports` — the marker leg must not rebuild an
  // incident the bundle-queue leg already owns — is NOT pinned here, and a test that claimed to was
  // removed rather than repaired.
  //
  // It asserted that only one /v2/sessions call was made, reasoning that a second leg would enqueue a
  // second bundle in the same turn. It cannot: `ensureSession` shares one in-flight promise, so both
  // legs await the SAME call, and when that call is the failing one neither reaches /v2/issues. Deleting
  // the guard changed nothing observable in this fixture — not the session count, not the staged-blob
  // keys, not the marker state — with a failing session OR a succeeding one, so no assertion over it
  // could have worked. Previously the test failed on the mutation only incidentally, through the
  // blob deletion that a 403's PERMANENT verdict caused; making control-plane failures retryable removed
  // that side effect and left the test unable to fail.
  //
  // The guard is covered where it is actually observable — an INJECTED bundle store, whose staged blob
  // and marker are visible to the same launch: "uploads an incident ONCE when an injected bundle store
  // holds the blob a dead sibling's marker covers", "gives each dead sibling only its own blobs out of a
  // shared injected store", and "waits for an injected ASYNC store to hydrate before reconciling it",
  // plus `core/src/capture-recovery.test.ts` (2), `node/src/recover-instances.test.ts` (4) and
  // `node/src/launch.test.ts` (3). Deleting the guard fails 15 tests across those four packages —
  // counted by deleting it, not estimated.

  // An explicit `bundleStore` BYPASSES coexistence: it is the integrator's own store, stable across
  // page loads, so it holds the previous session's staged bundle while that incident's marker still sits in
  // the dead session's IndexedDB namespace. Replaying it blind and then rebuilding from the marker uploaded
  // the incident twice, with DIFFERING payloads (the staged frame vs a freshly assembled zip).
  it('uploads an incident ONCE when an injected bundle store holds the blob a dead sibling’s marker covers', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, true); // marker inc-deadsib + chunks
    const { store, map } = bundleMemStore();
    map.set('staged', pendingBundle('inc-deadsib (staged)', 'inc-deadsib'));
    const { fn: transport, puts } = recordingTransport();

    await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        bundleStore: store,
        clock: recoveryClock,
        scheduler: noopScheduler,
        indexedDB: idb,
        locks: fakeWebLocks(),
      }),
    );

    await vi.waitFor(() => expect(map.size).toBe(0)); // the staged blob was delivered and freed
    await new Promise((r) => setTimeout(r, 30)); // let a second (wrong) upload land if it is going to
    expect(puts).toHaveLength(1);
    expect(puts[0]).toEqual(new Uint8Array([0x50, 0x4b, 1])); // the staged body verbatim, not a rebuild
    await vi.waitFor(async () => expect(await siblingMarkers(idb, 'deadsib')).toEqual([])); // retired
  });

  // The SAME wiring under a RETRYABLE failure — the only condition under which routing a recovered
  // blob back through the durable queue is visible. `pipeline: baseUploadPipeline` →
  // `pipeline: durable ?? baseUploadPipeline` survived every suite across several rounds of review because every
  // platform test used an accepting transport: the second copy the durable queue stages on the way IN is
  // removed the instant the upload succeeds, so the duplicate never outlives the pass. On a 503 it does —
  // and the next page load uploads that incident twice, from two blobs, with differing payloads.
  it('re-stages NOTHING in the injected store when a recovered blob’s upload fails retryably', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, true); // marker inc-deadsib + chunks
    const { store, map, puts } = bundleMemStore();
    map.set('staged', pendingBundle('inc-deadsib (staged)', 'inc-deadsib'));
    // 503 on the session call: RETRYABLE, so the attempt never settles — the blob is kept, which is
    // exactly when a re-staged second copy would survive to the next launch.
    const transport = vi.fn<HttpTransport>(async (url: string) => ({
      status: url.endsWith('/v2/sessions') ? 503 : 200,
      headers: {},
      body: new Uint8Array(),
    }));

    const client = await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        bundleStore: store,
        clock: recoveryClock,
        scheduler: noopScheduler,
        indexedDB: idb,
        locks: fakeWebLocks(),
        onError: vi.fn(),
      }),
    );

    const sessions = () => transport.mock.calls.filter(([url]) => url.endsWith('/v2/sessions'));
    await vi.waitFor(() => expect(sessions().length).toBeGreaterThanOrEqual(1));
    await new Promise((r) => setTimeout(r, 30)); // let a re-stage land if it is going to
    expect(puts).toEqual([]); // NOTHING was written back into the integrator's store…
    expect([...map.keys()]).toEqual(['staged']); // …so one incident is still exactly one blob
    // The marker survives too (retryable ⇒ both durable traces kept), so the next launch retries once.
    expect(await siblingMarkers(idb, 'deadsib')).toEqual(['deadsib/inc-deadsib']);
    // The 5 s retry backoff is deliberately still running: bound the teardown rather than wait it out.
    await client.stop(0);
    // A repeat stop() answers for the REAL drain, which is the retry backoff described above: the shared
    // afterEach must not wait for it, so this already-stopped client leaves the tracked list.
    clients.splice(clients.indexOf(client), 1);
  });

  // TWO dead siblings sharing one injected store. Each pass must take ONLY the blobs its own markers cover:
  // a pass that grabs the whole store delivers the other sibling's blob through a replay that knows nothing
  // about that sibling's marker, and the marker leg then rebuilds and uploads it a second time.
  it('gives each dead sibling only its own blobs out of a shared injected store', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadA', 500, { m: 'A' }, true);
    await seedSibling(idb, 'deadB', 501, { m: 'B' }, true);
    const { store, map } = bundleMemStore();
    map.set('sA', pendingBundle('inc-deadA (staged)', 'inc-deadA'));
    map.set('sB', pendingBundle('inc-deadB (staged)', 'inc-deadB'));
    const { fn: transport, puts } = recordingTransport();

    await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        bundleStore: store,
        clock: recoveryClock,
        scheduler: noopScheduler,
        indexedDB: idb,
        locks: fakeWebLocks(),
      }),
    );

    await vi.waitFor(() => expect(map.size).toBe(0));
    await new Promise((r) => setTimeout(r, 30)); // let a third (wrong) upload land if it is going to
    expect(puts).toHaveLength(2); // exactly one per incident — NOT three
    expect(puts).toEqual([new Uint8Array([0x50, 0x4b, 1]), new Uint8Array([0x50, 0x4b, 1])]);
  });

  // The reconciliation reads the injected store through the SAME sync BundleStore contract the browser's own
  // IndexedDB queue uses — an in-memory mirror that is empty until it has hydrated. Reconciling before that
  // sees no blobs at all, so the marker leg rebuilds the incident and the later unfiltered pass then replays
  // the blob: the duplicate, restored by a missing await.
  it('waits for an injected ASYNC store to hydrate before reconciling it', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, true);
    const staged = pendingBundle('inc-deadsib (staged)', 'inc-deadsib');
    const blob: AsyncBlobStore = {
      // Deliberately slow: the dead-sibling scan finishes long before the mirror is populated.
      loadAll: () => new Promise((resolve) => setTimeout(() => resolve([['left', staged]]), 25)),
      put: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    };
    const { fn: transport, puts } = recordingTransport();

    await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        bundleStore: createPersistentBundleStore(blob),
        clock: recoveryClock,
        scheduler: noopScheduler,
        indexedDB: idb,
        locks: fakeWebLocks(),
      }),
    );

    await vi.waitFor(() => expect(puts.length).toBeGreaterThanOrEqual(1), { timeout: 2000 });
    await new Promise((r) => setTimeout(r, 40));
    expect(puts).toHaveLength(1);
    expect(puts[0]).toEqual(new Uint8Array([0x50, 0x4b, 1])); // the staged body, not a rebuild
  });

  // The other half of the same wiring: the unfiltered pass that follows the sibling scan must still take
  // the blobs NO dead sibling's markers claimed, or an injected store would stop being recovered at all.
  it('still replays an injected store’s unclaimed blob after the dead-sibling scan', async () => {
    const idb = new IDBFactory();
    const { store, map } = bundleMemStore();
    map.set('orphan', pendingBundle('nobody-claims-me', 'inc-other'));
    const { fn: transport, puts } = recordingTransport();

    await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        bundleStore: store,
        clock: recoveryClock,
        scheduler: noopScheduler,
        indexedDB: idb,
        locks: fakeWebLocks(),
      }),
    );

    await vi.waitFor(() => expect(map.size).toBe(0));
    expect(puts).toHaveLength(1);
  });

  it('routes a dead-sibling discovery-source failure to onError, still recovering via the other sources', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 500, { m: 'discoverable via markers/capture' }, true);
    // The bundle-queue database is the ONE discovery source that fails; markers/capture still find
    // 'deadsib' and recover it normally — a single broken source must not sink the whole scan.
    const broken = brokenDbFactory(idb, coexistenceDatabaseName('tok'));
    const onError = vi.fn();
    const { fn: transport, puts } = recordingTransport();

    await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        clock: recoveryClock,
        scheduler: noopScheduler,
        indexedDB: broken,
        locks: fakeWebLocks(),
        onError,
      }),
    );

    // THREE independent readers of that one broken database fail, and they are NOT interchangeable:
    //   1. the launch's OWN durable bundle store fails to HYDRATE (idb-bundle-store),
    //   2. the dead-sibling SCAN fails to read it for discovery ids — the catch this test is about,
    //   3. 'deadsib' (discovered via the working marker/capture databases) then fails its bundle-queue
    //      replay (`recoverSiblingBundleQueue`'s own loadAll).
    // A bare `toHaveBeenCalled()` is satisfied by (1) alone, so deleting the discovery catch left it
    // green. All three report the same underlying open failure, so identity cannot separate them; the
    // arity can.
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(puts.length).toBeGreaterThanOrEqual(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(onError).toHaveBeenCalledTimes(3); // and no more — one per reader, none retried
    expect(
      JSON.parse(strFromU8(unzipSync(puts[0] as Uint8Array)['logs.json'] as Uint8Array)),
    ).toEqual([{ m: 'discoverable via markers/capture' }]);
  });

  it('swallows a discovery-source failure with the DEFAULT (no onError given) sink: recovery still completes', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 500, { m: 'default sink' }, true);
    const broken = brokenDbFactory(idb, coexistenceDatabaseName('tok'));
    const { fn: transport, puts } = recordingTransport();

    // No `onError` in baseOptions: the internal default no-op sink swallows the broken source's
    // failure without throwing into launch, and the other (working) sources still recover normally.
    await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        clock: recoveryClock,
        scheduler: noopScheduler,
        indexedDB: broken,
        locks: fakeWebLocks(),
      }),
    );

    await vi.waitFor(() => expect(puts.length).toBeGreaterThanOrEqual(1));
    expect(
      JSON.parse(strFromU8(unzipSync(puts[0] as Uint8Array)['logs.json'] as Uint8Array)),
    ).toEqual([{ m: 'default sink' }]);
  });

  it('routes a discovery-source failure to onError even when it is the ONLY recovery source', async () => {
    const idb = new IDBFactory();
    // captureStore overrides the persistent capture backend → capture recovery is off (no marker/capture
    // shared stores at all) — the durable bundle queue is the ONLY discovery source this launch has, so
    // its failure is the ONE thing that can call onError here (isolates the discovery catch, not a
    // downstream purge failure sharing the same broken database).
    const broken = brokenDbFactory(idb, coexistenceDatabaseName('tok'));
    const onError = vi.fn();
    const { fn: transport, puts } = recordingTransport();

    await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        captureStore: memStore(),
        clock: recoveryClock,
        indexedDB: broken,
        locks: fakeWebLocks(),
        onError,
      }),
    );

    // TWO independent readers of that one broken database fail, and they are NOT interchangeable: the
    // launch's OWN durable bundle store fails to HYDRATE (idb-bundle-store), and the dead-sibling scan
    // fails to READ it (the discovery catch). Asserting merely "onError was called" passes on the
    // hydration failure alone, so deleting the discovery catch would leave the test green — the count is
    // what actually pins it. Both report the same underlying open failure, so identity cannot separate
    // them; the arity can.
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(onError).toHaveBeenCalledTimes(2); // and no more — one per reader, neither retried
    expect(puts).toEqual([]); // nothing was discoverable, so nothing was (mis)recovered either
  });

  it('recovers a DEAD sibling even when its generation equals the live launch generation', async () => {
    // Per-instance namespacing means two tabs can share a wall-clock generation (1000) without colliding;
    // the dead sibling's recovery must use a `currentGeneration: -1` sentinel so its gen is NOT excluded.
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 1000, { m: 'same-gen-crash' }, true); // gen == recoveryClock wallNow
    const { fn: transport, puts } = recordingTransport();

    await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        clock: recoveryClock,
        indexedDB: idb,
        locks: fakeWebLocks(),
      }),
    );

    await vi.waitFor(() => expect(puts.length).toBeGreaterThanOrEqual(1)); // recovered despite gen == 1000
    expect(
      JSON.parse(strFromU8(unzipSync(puts[0] as Uint8Array)['logs.json'] as Uint8Array)),
    ).toEqual([{ m: 'same-gen-crash' }]);
  });

  it('sweeps a DEAD sibling with capture but NO incident, without uploading anything', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 500, { m: 'orphan' }, false); // chunks, but NO marker
    const { fn: transport, puts } = recordingTransport();

    await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        clock: recoveryClock,
        indexedDB: idb,
        locks: fakeWebLocks(),
      }),
    );

    await vi.waitFor(async () =>
      expect((await siblingGenerations(idb, 'deadsib')).has(500)).toBe(false),
    );
    expect(puts).toEqual([]); // no incident → no report (capture only swept to reclaim space)
  });

  it('writes a recovery marker for a live incident through the launch wiring', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const client = await launchTracked('tok', baseOptions({ persist: true, clock: recoveryClock }));
    const putSpy = vi.spyOn(client.getService(ReportMarkerStoreToken), 'put');

    await client.logException(new Error('live boom'));

    expect(putSpy).toHaveBeenCalledTimes(1);
    const marker = putSpy.mock.calls[0]?.[0];
    expect(marker?.generation).toBe(1000); // this launch's capture generation
    expect(marker?.request.report.summary).toBe('live boom');
  });

  it('registers the marker store as a service in persist (recovery) mode', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const client = await launchTracked('tok', baseOptions({ persist: true }));
    expect(typeof client.getService(ReportMarkerStoreToken).put).toBe('function');
  });

  it('builds no marker store without persist', async () => {
    const client = await launchTracked('tok', baseOptions({ persist: false })); // in-memory store
    expect(() => client.getService(ReportMarkerStoreToken)).toThrow();
  });

  it('builds no marker store when a captureStore overrides the IndexedDB backend', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const client = await launchTracked(
      'tok',
      baseOptions({ persist: true, captureStore: memStore() }),
    );
    expect(() => client.getService(ReportMarkerStoreToken)).toThrow();
  });

  it('does not recover capture/markers when recover:false (no marker store, no upload, sibling kept)', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 500, { m: 'x' }, true); // a dead sibling's pending incident
    const { fn: transport, puts } = recordingTransport();
    const client = await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        recover: false,
        clock: recoveryClock,
        indexedDB: idb,
        locks: fakeWebLocks(),
      }),
    );
    expect(() => client.getService(ReportMarkerStoreToken)).toThrow(); // recovery off → no marker recording
    // Wait long enough that an (erroneously) wired recovery WOULD have uploaded + swept by now.
    await new Promise((r) => setTimeout(r, 50));
    expect(puts).toEqual([]); // nothing recovered/uploaded
    expect(await siblingMarkers(idb, 'deadsib')).toEqual(['deadsib/inc-deadsib']); // marker left intact
    expect((await siblingGenerations(idb, 'deadsib')).has(500)).toBe(true); // capture NOT swept (recover off)
  });
});

// launchCore() is the seam the umbrella uses: it returns the same public client launch() returns, PLUS
// the internal wiring (api/transport/baseUrl/getEnvironment/network/app metadata) the umbrella needs to
describe('launchCore — async environment values (UA-CH, permissions, GPU)', () => {
  const uaNavigator = {
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
    userAgentData: {
      platform: 'macOS',
      getHighEntropyValues: async () => ({
        platformVersion: '26.6.2',
        fullVersionList: [{ brand: 'Google Chrome', version: '156.0.8078.4' }],
      }),
    },
  };
  const richNavigator = {
    ...uaNavigator,
    permissions: { query: async () => ({ state: 'granted' }) },
    gpu: { requestAdapter: async () => ({ info: { vendor: 'apple' } }) },
  };
  const stubBrowser = (navigator: unknown): void => {
    vi.stubGlobal('navigator', navigator);
    vi.stubGlobal('screen', { width: 100, height: 200 });
    vi.stubGlobal('window', { devicePixelRatio: 1 });
  };
  const launchReal = async (over: Partial<BugseeLaunchOptions> = {}) => {
    const launched = await launchCore('tok', baseOptions({ systemProbe: undefined, ...over }));
    clients.push(launched.client);
    return launched;
  };
  const withRequestIdle = (requestIdleCallback: (cb: () => void) => void) => {
    const base = baseOptions({ systemProbe: undefined });
    return Object.create(base.window as object, {
      requestIdleCallback: { value: requestIdleCallback },
    });
  };

  it('has the real OS and browser versions in the very first environment, with no waiting', async () => {
    stubBrowser(uaNavigator);
    const { internals } = await launchReal();
    expect(internals?.getEnvironment().platform.version).toBe('26.6.2');
    expect(internals?.getEnvironment().browser?.version).toBe('156.0.8078.4');
  });

  it('does not wait on a UA-CH that never answers: launch completes within its cap, without the versions', async () => {
    stubBrowser({
      ...uaNavigator,
      userAgentData: {
        platform: 'macOS',
        getHighEntropyValues: () => new Promise<never>(() => {}),
      },
    });
    // Fake timers (#795): the launch's own 500 ms UA-CH cap (the collector's default is 3 s) is exact virtual time, so "within its cap" holds
    // whatever the machine load. Not before the cap, settled at it.
    vi.useFakeTimers();
    try {
      const pending = Symbol('still pending');
      const launched = launchReal();
      await vi.advanceTimersByTimeAsync(499);
      expect(await Promise.race([launched, Promise.resolve(pending)])).toBe(pending);
      await vi.advanceTimersByTimeAsync(1);
      const { internals } = await launched;
      expect(internals?.getEnvironment().platform.version).toBe('10.15.7');
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks UA-CH exactly once', async () => {
    const getHighEntropyValues = vi.fn(async () => ({ platformVersion: '26.6.2' }));
    stubBrowser({ ...uaNavigator, userAgentData: { platform: 'macOS', getHighEntropyValues } });
    await launchReal();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(getHighEntropyValues).toHaveBeenCalledTimes(1);
  });

  it('leaves permissions and the GPU out by default', async () => {
    stubBrowser(richNavigator);
    const { internals } = await launchReal();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(internals?.getEnvironment().platform.version).toBe('26.6.2');
    expect(internals?.getEnvironment().app?.permissions).toBeUndefined();
    expect(internals?.getEnvironment().hardware).not.toHaveProperty('gpu');
  });

  it('reads only the permissions when only capturePermissions is on', async () => {
    stubBrowser(richNavigator);
    const { internals } = await launchReal({ capturePermissions: true });
    await vi.waitFor(() => expect(internals?.getEnvironment().app?.permissions).toBeDefined());
    expect(internals?.getEnvironment().hardware).not.toHaveProperty('gpu');
  });

  it('a launch that throws afterwards never runs the deferred permissions/GPU probe (#787)', async () => {
    const query = vi.fn(async () => ({ state: 'granted' }));
    stubBrowser({ ...richNavigator, permissions: { query } });
    const idle: Array<() => void> = [];
    const scheduler = {
      setInterval: () => {
        throw new Error('scheduler refused');
      },
      clearInterval: () => {},
    };
    await expect(
      launchCore(
        'tok',
        baseOptions({
          systemProbe: undefined,
          window: withRequestIdle((cb) => idle.push(cb)),
          capturePermissions: true,
          scheduler,
        }),
      ),
    ).rejects.toThrow('scheduler refused');
    expect(idle).toHaveLength(1);
    idle[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(query).not.toHaveBeenCalled();
  });

  it('reads only the GPU when only captureGpu is on', async () => {
    stubBrowser(richNavigator);
    const { internals } = await launchReal({ captureGpu: true });
    await vi.waitFor(() => expect(internals?.getEnvironment().hardware).toHaveProperty('gpu'));
    expect(internals?.getEnvironment().app?.permissions).toBeUndefined();
  });

  it('reads both once the host opts in, keeping the UA-CH values', async () => {
    stubBrowser(richNavigator);
    const { internals } = await launchReal({ capturePermissions: true, captureGpu: true });
    await vi.waitFor(() => expect(internals?.getEnvironment().hardware).toHaveProperty('gpu'));
    const env = internals?.getEnvironment();
    expect((env?.app?.permissions as Record<string, boolean>).camera).toBe(true);
    expect(env?.hardware).toMatchObject({ gpu: { vendor: 'apple' } });
    expect(env?.platform.version).toBe('26.6.2');
  });

  it('turns on only for a boolean true: "yes" and 1 stay off, and are reported', async () => {
    stubBrowser(richNavigator);
    const onError = vi.fn();
    const { internals } = await launchReal({
      capturePermissions: 'yes' as unknown as boolean,
      captureGpu: 1 as unknown as boolean,
      onError,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(internals?.getEnvironment().app?.permissions).toBeUndefined();
    expect(internals?.getEnvironment().hardware).not.toHaveProperty('gpu');
    expect(onError).toHaveBeenCalled();
  });

  it('shows the opt-ins in the SDK options a report carries', async () => {
    stubBrowser(richNavigator);
    const { internals } = await launchReal({ capturePermissions: true });
    expect(JSON.stringify(internals?.getEnvironment().sdk.options)).toContain(
      'capture-permissions',
    );
  });

  it('waits for an idle moment when the window has one, calling it on the window', async () => {
    stubBrowser(richNavigator);
    const queued: Array<() => void> = [];
    const win = withRequestIdle(function (this: unknown, cb: () => void) {
      if (this !== win) throw new TypeError('Illegal invocation');
      queued.push(cb);
    });
    const launched = await launchCore('tok', {
      ...baseOptions({ systemProbe: undefined, capturePermissions: true }),
      window: win,
    });
    clients.push(launched.client);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(queued).toHaveLength(1);
    expect(launched.internals?.getEnvironment().app?.permissions).toBeUndefined(); // not collected yet
    queued[0]?.();
    await vi.waitFor(() =>
      expect(launched.internals?.getEnvironment().app?.permissions).toBeDefined(),
    );
  });

  it('falls back to a zero-delay timer without requestIdleCallback', async () => {
    stubBrowser(richNavigator);
    const timer = vi.spyOn(globalThis, 'setTimeout');
    try {
      const { internals } = await launchReal({ capturePermissions: true });
      expect(timer).toHaveBeenCalledWith(expect.any(Function), 0);
      await vi.waitFor(() => expect(internals?.getEnvironment().app?.permissions).toBeDefined());
    } finally {
      timer.mockRestore();
    }
  });

  it('does not read permissions after stop(), when the idle callback fires late', async () => {
    stubBrowser(richNavigator);
    const queued: Array<() => void> = [];
    const query = vi.fn(async () => ({ state: 'granted' }));
    stubBrowser({ ...richNavigator, permissions: { query } });
    const win = withRequestIdle((cb) => void queued.push(cb));
    const launched = await launchCore('tok', {
      ...baseOptions({ systemProbe: undefined, capturePermissions: true }),
      window: win,
    });
    await launched.client.stop();
    queued[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(query).not.toHaveBeenCalled();
  });

  it('does not mix in a different window’s navigator', async () => {
    stubBrowser({ userAgent: uaNavigator.userAgent });
    const base = baseOptions({ systemProbe: undefined });
    const other = Object.create(base.window as object, { navigator: { value: uaNavigator } });
    const launched = await launchCore('tok', { ...base, window: other });
    clients.push(launched.client);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(launched.internals?.getEnvironment().platform.version).not.toBe('26.6.2');
  });

  it('survives a window whose navigator getter throws, reporting it', async () => {
    stubBrowser(uaNavigator);
    const onError = vi.fn();
    const base = baseOptions({ systemProbe: undefined, onError });
    const hostile = Object.create(base.window as object, {
      navigator: {
        get() {
          throw new Error('blocked frame');
        },
      },
    });
    const launched = await launchCore('tok', { ...base, window: hostile });
    clients.push(launched.client);
    expect(launched.client.isLaunched()).toBe(true);
    expect(onError).toHaveBeenCalled();
  });

  it('survives a window with no navigator at all', async () => {
    stubBrowser(uaNavigator);
    const base = baseOptions({ systemProbe: undefined });
    const bare = Object.create(base.window as object, { navigator: { value: undefined } });
    const launched = await launchCore('tok', { ...base, window: bare });
    clients.push(launched.client);
    expect(launched.client.isLaunched()).toBe(true);
    expect(launched.internals?.getEnvironment().platform.version).not.toBe('26.6.2');
  });

  it('carries the live navigator hints into the environment through the real probe', async () => {
    stubBrowser({ ...uaNavigator, webdriver: true, languages: ['de-DE', 'en'], maxTouchPoints: 2 });
    const { internals } = await launchReal();
    const env = internals?.getEnvironment();
    expect(env?.browser).toMatchObject({ automated: true });
    expect(env?.platform.locale_extended_info).toMatchObject({ chosen_locales: ['de-DE', 'en'] });
    expect((env?.hardware as { max_touch_points?: number }).max_touch_points).toBe(2);
  });

  it('does not read the real navigator when the host supplied its own probe', async () => {
    stubBrowser(uaNavigator);
    const { client, internals } = await launchCore('tok', baseOptions());
    clients.push(client);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(internals?.getEnvironment().platform.version).not.toBe('26.6.2');
  });
});

// build the performance `send` + http-span source. launch() is just `launchCore(...).client`.
describe('launchCore', () => {
  it('returns the public client plus a populated internals bag', async () => {
    const carrier = {};
    const { client, internals } = await launchCore(
      'tok',
      baseOptions({ carrier, appVersion: '1.2.3', appBuild: '99' }),
    );
    clients.push(client);
    expect(client).toBeDefined();
    expect(internals).toBeDefined();
    expect(internals?.baseUrl).toBe('https://api.bugsee.com'); // the default endpoint
    expect(internals?.appVersion).toBe('1.2.3');
    expect(internals?.appBuild).toBe('99');
    expect(typeof internals?.transport).toBe('function');
    expect(internals?.api).toBeDefined();
    expect(typeof internals?.getEnvironment).toBe('function');
    expect(internals?.getEnvironment().platform.type).toBe('macos'); // a real browser envelope: the OS
    expect(internals?.getEnvironment().runtime.type).toBe('web'); // ...and the runtime, separately
    expect(internals?.network.interceptor).toBeDefined(); // the listenable network source for http spans
    expect(internals?.onError).toBeUndefined();
  });

  it('carries the injected endpoint + onError on the internals bag', async () => {
    const carrier = {};
    const onError = vi.fn();
    const { client, internals } = await launchCore(
      'tok',
      baseOptions({ carrier, endpoint: 'https://eu.bugsee.test', onError }),
    );
    clients.push(client);
    expect(internals?.baseUrl).toBe('https://eu.bugsee.test');
    // the launch's onError, guarded once at launch: a different function that forwards to the application's
    expect(internals?.onError).not.toBe(onError);
    const guardProbe = new Error('probe');
    (internals?.onError as (error: unknown) => void)(guardProbe);
    expect(onError).toHaveBeenLastCalledWith(guardProbe);
    expect(internals?.appVersion).toBeUndefined();
    expect(internals?.appBuild).toBeUndefined();
  });

  it('returns internals: undefined on a repeat launch (the process singleton is already owned)', async () => {
    const carrier = {};
    const first = await launchCore('tok', baseOptions({ carrier }));
    clients.push(first.client);
    const onError = vi.fn();
    const second = await launchCore('tok', baseOptions({ carrier, onError }));
    expect(second.client).toBe(first.client); // the existing client, not a second one
    expect(second.internals).toBeUndefined(); // nothing to re-wire
    expect(onError).toHaveBeenCalledTimes(1); // the repeat-launch warning still fires
  });

  it('launch() returns exactly launchCore().client (public surface unchanged)', async () => {
    const carrier = {};
    const client = await launch('tok', baseOptions({ carrier }));
    clients.push(client);
    // A second entry via launchCore resolves the same singleton client.
    expect((await launchCore('tok', baseOptions({ carrier }))).client).toBe(client);
  });
});

describe('launch — session replay (lazy)', () => {
  // Replay needs a DOM to record, and launch gates the lazy import on the SAME `domDocument` binding the
  // report-time viewtree uses. `baseOptions`' fake window deliberately has NO `document` — that is the SSR /
  // pre-render shape, exercised by the DOM-less tests at the end of this block — so every "replay is on"
  // case has to supply one explicitly.
  const domReplayOptions = (over: Partial<BugseeLaunchOptions> = {}): BugseeLaunchOptions =>
    baseOptions({ document: fakeDocument(viewEl('body')), ...over });

  // Replay is ON BY DEFAULT (parity with the iOS/Android SDKs, which record by default): the option is an
  // opt-OUT. `replay: false` is what carries the errors-only guarantees the old default used to carry.
  it('records by DEFAULT — replay is enabled when the option is absent', async () => {
    await launchTracked('tok', domReplayOptions());
    await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
    const call = registerReplay.mock.calls[0] as unknown[];
    expect(typeof (call[0] as { addCaptureProvider?: unknown }).addCaptureProvider).toBe(
      'function',
    );
    expect(call[1]).toEqual({}); // the shared fileEncoders map (replay writes its encoder into it)
    expect(call[2]).toEqual({
      adaptiveCheckout: { maxEveryNms: 60_000 },
      blackout: expect.any(Object),
      onOpening: expect.any(Function),
      onRebase: expect.any(Function),
      checkoutEveryNms: 30_000,
      streamEncoders: {},
    }); // default 60 s window → 30 s cadence; no caller overrides → replay's own fail-closed defaults apply
  });

  it('records when the document arrives via window.document (the real-browser path)', async () => {
    // The gate must read the RESOLVED `domDocument` — `options.document ?? win.document` — not just the
    // injected seam. In a real browser nobody passes `document`; it comes off the window.
    const win = Object.assign(fakeWindow().win, { document: fakeDocument(viewEl('body')) });
    await launchTracked('tok', baseOptions({ window: win })); // no `document` option at all
    await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
  });

  it.each([
    { replay: undefined, kept: false },
    { replay: false, kept: true },
  ])('a caller sampler row named `capture` is dropped only while the capture producer exists (replay=$replay)', async ({
    replay,
    kept,
  }) => {
    const store = memStore();
    // A real recorder makes the producer's own `capture` row appear (`active`); `undefined` would leave it unwritten.
    if (replay === undefined) registerReplay.mockReturnValueOnce({ stop: vi.fn() });
    await launchTracked(
      'tok',
      domReplayOptions({
        captureStore: store,
        ...(replay === undefined ? {} : { replay }),
        systemMetricsSampler: () => [{ name: 'capture', value: 'sampler-capture' }],
      }),
    );
    if (replay === undefined) {
      await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
      await vi.waitFor(async () => {
        const rows = ((await drain(store, 'traces.system')) ?? []).map(
          (e) => e.data as { value: unknown },
        );
        // the producer's row survives the filter, and the caller's same-named row does not
        expect(rows.some((r) => (r.value as { state?: string } | null)?.state === 'active')).toBe(
          true,
        );
      });
    }
    const values = ((await drain(store, 'traces.system')) ?? []).map(
      (e) => (e.data as { value: unknown }).value,
    );
    expect(values.includes('sampler-capture')).toBe(kept);
  });

  it('the DEFAULT path resolves to FAIL-CLOSED masking (mask all text/inputs, block all media)', async () => {
    // The default now applies to EVERY integration that does not opt out, so "fail-closed" has to hold on
    // the default path and not merely on the opted-in one. Asserting the forwarded options object is `{}`
    // proves nothing on its own — what matters is what `{}` RESOLVES to, so run the real resolver over
    // exactly what launch forwards (importActual: this module is mocked for the rest of the file).
    await launchTracked('tok', domReplayOptions());
    await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
    const forwarded = registerReplay.mock.calls[0]?.[2] as Record<string, unknown>;
    const { MEDIA_SELECTOR, resolveReplayMaskingOptions } =
      await vi.importActual<typeof import('@bugsee/replay')>('@bugsee/replay');
    const masking = resolveReplayMaskingOptions(forwarded);
    expect(masking.maskAllText).toBe(true);
    expect(masking.maskAllInputs).toBe(true);
    expect(masking.blockSelector).toContain(MEDIA_SELECTOR);
  });

  it('does NOT load @bugsee/replay-canvas on the DEFAULT path — canvas stays opt-in', async () => {
    await launchTracked('tok', domReplayOptions());
    await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
    expect(createCanvasRecordConfig).not.toHaveBeenCalled();
    const opts = registerReplay.mock.calls[0]?.[2] as { canvas?: unknown };
    expect(opts.canvas).toBeUndefined();
  });

  describe('replay.compressionWorker (#482, opt-in)', () => {
    const forwarded = async (
      replay: Record<string, unknown>,
      extra: Record<string, unknown> = {},
    ) => {
      await launchTracked('tok', domReplayOptions({ replay, ...extra }));
      await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
      return registerReplay.mock.calls[0]?.[2] as Record<string, unknown>;
    };

    it('is OFF by default', async () => {
      expect((await forwarded({})).compressionWorker).toBeUndefined();
    });

    it('is OFF for false', async () => {
      expect((await forwarded({ compressionWorker: false })).compressionWorker).toBeUndefined();
    });

    it('true turns it on with no options', async () => {
      const options = await forwarded({ compressionWorker: true });
      expect(options.compressionWorker).toEqual({});
    });

    it('an options object is forwarded as given', async () => {
      const policy = { createScriptURL: (u: string) => u };
      const options = await forwarded({
        compressionWorker: { workerUrl: '/w.js', timeoutMs: 50, trustedTypesPolicy: policy },
      });
      expect(options.compressionWorker).toEqual({
        workerUrl: '/w.js',
        timeoutMs: 50,
        trustedTypesPolicy: policy,
      });
    });

    it("reuses replay.canvas.trustedTypesPolicy as the worker's policy", async () => {
      const canvasPolicy = { createScriptURL: (u: string) => u };
      const options = await forwarded({
        compressionWorker: true,
        canvas: { trustedTypesPolicy: canvasPolicy },
      });
      expect(
        (options.compressionWorker as { trustedTypesPolicy?: unknown }).trustedTypesPolicy,
      ).toBe(canvasPolicy);
    });

    it("the worker's own policy wins over the canvas one", async () => {
      const own = { createScriptURL: (u: string) => `own:${u}` };
      const options = await forwarded({
        compressionWorker: { trustedTypesPolicy: own },
        canvas: { trustedTypesPolicy: { createScriptURL: (u: string) => u } },
      });
      expect(
        (options.compressionWorker as { trustedTypesPolicy?: unknown }).trustedTypesPolicy,
      ).toBe(own);
    });

    it('a throwing canvas.trustedTypesPolicy getter is reported, and does not reject launch()', async () => {
      const onError = vi.fn();
      const canvas = {
        get trustedTypesPolicy(): never {
          throw new Error('getter blew up');
        },
      };
      const options = await forwarded({ compressionWorker: true, canvas }, { onError });
      expect(options.compressionWorker).toEqual({});
      expect(onError.mock.calls.map((c) => String(c[0]))).toContain('Error: getter blew up');
    });

    const countingCanvas = () => {
      const reads = vi.fn();
      const canvas = {
        get trustedTypesPolicy(): undefined {
          reads();
          return undefined;
        },
      };
      return { reads, canvas };
    };

    it('the canvas policy is not read when the worker is off', async () => {
      const { reads, canvas } = countingCanvas();
      await forwarded({ canvas });
      expect(reads).not.toHaveBeenCalled();
    });

    it('the canvas policy is not read when the worker has its own policy', async () => {
      const { reads, canvas } = countingCanvas();
      await forwarded({
        canvas,
        compressionWorker: { trustedTypesPolicy: { createScriptURL: (u: string) => u } },
      });
      expect(reads).not.toHaveBeenCalled();
    });

    it.each([['yes'], [1], [null], [['a']]])('%j is OFF and reported', async (bad) => {
      const onError = vi.fn();
      const options = await forwarded({ compressionWorker: bad }, { onError });
      expect(options.compressionWorker).toBeUndefined();
      expect(onError.mock.calls.map((c) => String(c[0]))).toContain(
        'Error: Bugsee: replay.compressionWorker must be a boolean or an options object; the gzip worker stays OFF',
      );
    });
  });

  it('lazy-loads @bugsee/replay + registers it when replay is enabled, forwarding the options', async () => {
    await launchTracked(
      'tok',
      domReplayOptions({ replay: { maskAllText: false, checkoutEveryNms: 5000 } }),
    );
    // The dynamic import resolves on a microtask.
    await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
    const call = registerReplay.mock.calls[0] as unknown[];
    expect(typeof (call[0] as { addCaptureProvider?: unknown }).addCaptureProvider).toBe(
      'function',
    );
    expect(call[1]).toEqual({}); // the shared fileEncoders map (replay writes its encoder into it)
    expect(call[2]).toEqual({
      maskAllText: false,
      checkoutEveryNms: 5000,
      blackout: expect.any(Object),
      onOpening: expect.any(Function),
      onRebase: expect.any(Function),
      streamEncoders: {},
    }); // options forwarded
  });

  it('forwards the launch onError so a dropped masking selector is actually reported', async () => {
    // @bugsee/replay reports an invalid selector it had to drop; that report needs a sink on the
    // production path, or the fix is only reachable from replay's own tests.
    const onError = vi.fn();
    await launchTracked('tok', domReplayOptions({ replay: { blockSelector: 'div[' }, onError }));
    await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
    // the launch's onError, guarded once at launch: a different function that forwards to the application's
    expect((registerReplay.mock.calls[0]?.[2] as { onError?: unknown }).onError).not.toBe(onError);
    const guardProbe = new Error('probe');
    (
      (registerReplay.mock.calls[0]?.[2] as { onError?: unknown }).onError as (
        error: unknown,
      ) => void
    )(guardProbe);
    expect(onError).toHaveBeenLastCalledWith(guardProbe);
  });

  it('enables replay with default options when replay is `true`', async () => {
    await launchTracked('tok', domReplayOptions({ replay: true }));
    await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
    expect(registerReplay.mock.calls[0]?.[2]).toEqual({
      adaptiveCheckout: { maxEveryNms: 60_000 },
      blackout: expect.any(Object),
      onOpening: expect.any(Function),
      onRebase: expect.any(Function),
      checkoutEveryNms: 30_000,
      streamEncoders: {},
    }); // no options object
  });

  // Product decision: `replay` collects data and is ON by default, so an invalid scalar is OFF (fail
  // closed) and reported. It never throws (`null` once did). Masking stays fail-closed regardless.
  it.each([
    null,
    0,
    '',
    'false',
    'true',
    1,
  ])('a malformed replay value %j turns replay OFF (not registered) and reports', async (bad) => {
    const onError = vi.fn();
    await launchTracked('tok', domReplayOptions({ replay: bad as never, onError }));
    await new Promise((r) => setTimeout(r, 10));
    expect(registerReplay).not.toHaveBeenCalled();
    expect(createCanvasRecordConfig).not.toHaveBeenCalled();
    expect(
      onError.mock.calls.filter((c) =>
        String((c[0] as Error).message).startsWith('replay must be'),
      ),
    ).toHaveLength(1);
  });

  // Canvas pixels are unmasked, so ONLY boolean `true` or a plain object enables the add-on.
  it.each([
    0,
    null,
    '',
    'false',
    'true',
    1,
    [[]],
  ])('replay.canvas=%j is OFF (add-on not loaded) and reported', async (bad) => {
    const onError = vi.fn();
    await launchTracked('tok', domReplayOptions({ replay: { canvas: bad as never }, onError }));
    await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
    expect(createCanvasRecordConfig).not.toHaveBeenCalled();
    expect((registerReplay.mock.calls[0]?.[2] as { canvas?: unknown }).canvas).toBeUndefined();
    expect(
      onError.mock.calls.filter((c) => String((c[0] as Error).message).includes('replay.canvas')),
    ).toHaveLength(1);
  });

  // The canvas warning called the app's sink unguarded, so a sink that rethrows made launch() reject.
  it('a rethrowing onError cannot break launch over an invalid replay.canvas (the add-on stays OFF)', async () => {
    const onError = vi.fn(() => {
      throw new Error('the host sink rethrows');
    });
    await expect(
      launchTracked('tok', domReplayOptions({ replay: { canvas: 'yes' as never }, onError })),
    ).resolves.toBeDefined();
    await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
    expect(createCanvasRecordConfig).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalled();
  });

  // `replay: false` is now THE errors-only path — it inherits the guarantee the old default carried: no
  // recorder, no replay.bin encoder, and (below) no @bugsee/replay in the bundle at all.
  it('does NOT register replay when replay is `false` — the errors-only opt-out', async () => {
    // A DOM IS present here: this asserts the OPT-OUT, so it must not pass merely for want of a document
    // (with `baseOptions` it would pass even if the opt-out were deleted — the DOM-less gate would carry it).
    await launchTracked('tok', domReplayOptions({ replay: false }));
    await new Promise((r) => setTimeout(r, 10));
    expect(registerReplay).not.toHaveBeenCalled(); // no recorder, and no replay.bin encoder registered
    expect(createCanvasRecordConfig).not.toHaveBeenCalled();
  });

  it('routes a replay load/registration failure to onError (never breaks launch)', async () => {
    registerReplay.mockImplementationOnce(() => {
      throw new Error('replay boom');
    });
    const onError = vi.fn();
    await launchTracked('tok', domReplayOptions({ replay: true, onError }));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });

  it('a throwing onError sink cannot become an unhandled rejection when replay fails to load', async () => {
    registerReplay.mockImplementationOnce(() => {
      throw new Error('replay boom');
    });
    const onError = vi.fn(() => {
      throw new Error('sink boom');
    });
    const unhandled = vi.fn();
    const proc = (
      globalThis as unknown as {
        process: {
          on: (e: string, f: () => void) => void;
          off: (e: string, f: () => void) => void;
        };
      }
    ).process; // this package has no node types
    proc.on('unhandledRejection', unhandled);
    try {
      await launchTracked('tok', domReplayOptions({ replay: true, onError }));
      await vi.waitFor(() => expect(onError).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      proc.off('unhandledRejection', unhandled);
    }
  });

  it('wires canvas when replay.canvas is set — resolves the config + threads it into registerReplay', async () => {
    await launchTracked('tok', domReplayOptions({ replay: { canvas: { fps: 4 } } }));
    await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
    expect(createCanvasRecordConfig).toHaveBeenCalledWith({ fps: 4 });
    const opts = registerReplay.mock.calls[0]?.[2] as { canvas?: unknown };
    expect(opts.canvas).toEqual({
      recordCanvas: true,
      sampling: { canvas: 2 },
      dataURLOptions: { type: 'image/webp', quality: 0.6 },
    });
  });

  // #545 / #576: a page whose Trusted Types policy refuses the snapshot worker's URL (and no policy of ours works) would
  // fail the whole recorder; the recorder's own probe (`canBuildCanvasWorker`) decides, and the SDK skips canvas then.
  describe('canvas on a Trusted Types page (#545, #576)', () => {
    // The probe reads the GLOBAL, so a page that has Trusted Types is stubbed onto `globalThis`.
    afterEach(() => vi.unstubAllGlobals());
    const ttNotices = (onError: ReturnType<typeof vi.fn>) =>
      onError.mock.calls.filter((c) => String((c[0] as Error).message).includes('Trusted Types'));
    const ttOptions = (canvas: unknown, onError = vi.fn(), trustedTypes: unknown = {}) => {
      vi.stubGlobal('trustedTypes', trustedTypes);
      return domReplayOptions({ replay: { canvas: canvas as never }, onError });
    };

    it.each([
      true,
      { fps: 4 },
      {},
    ])('snapshot canvas %j on a page nothing can build the worker on: skipped with ONE notice; the DOM replay still registers', async (canvas) => {
      canBuildCanvasWorker.mockReturnValue(false);
      const onError = vi.fn();
      await launchTracked('tok', ttOptions(canvas, onError));
      await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
      expect(canBuildCanvasWorker).toHaveBeenCalledTimes(1);
      expect((registerReplay.mock.calls[0]?.[2] as { canvas?: unknown }).canvas).toBeUndefined();
      const notices = ttNotices(onError);
      expect(notices).toHaveLength(1);
      expect(String((notices[0]?.[0] as Error).message)).toMatch(/canvas.*OFF/);
      expect(String((notices[0]?.[0] as Error).message)).toContain('bugsee-rrweb');
      expect(String((notices[0]?.[0] as Error).message)).toContain('trustedTypesPolicy');
    });

    it('a page where the worker CAN be built (the named policy, or a default one) keeps snapshot canvas ON, no notice', async () => {
      const onError = vi.fn();
      await launchTracked('tok', ttOptions(true, onError));
      await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
      expect(canBuildCanvasWorker).toHaveBeenCalledTimes(1);
      expect((registerReplay.mock.calls[0]?.[2] as { canvas?: unknown }).canvas).toEqual({
        recordCanvas: true,
        sampling: { canvas: 2 },
        dataURLOptions: { type: 'image/webp', quality: 0.6 },
      });
      expect(ttNotices(onError)).toEqual([]);
    });

    it("hands the app's policy (as resolved into the canvas config) to the probe, and keeps canvas ON when it works", async () => {
      const policy = (u: string) => u;
      createCanvasRecordConfig.mockReturnValueOnce({
        recordCanvas: true,
        sampling: { canvas: 2 },
        dataURLOptions: { type: 'image/webp', quality: 0.6 },
        workerScriptURLPolicy: policy,
      } as never);
      const onError = vi.fn();
      await launchTracked('tok', ttOptions({ trustedTypesPolicy: policy }, onError));
      await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
      expect(createCanvasRecordConfig).toHaveBeenCalledWith({ trustedTypesPolicy: policy });
      expect(canBuildCanvasWorker).toHaveBeenCalledWith(policy);
      const given = (
        registerReplay.mock.calls[0]?.[2] as { canvas?: { workerScriptURLPolicy?: unknown } }
      ).canvas;
      expect(given?.workerScriptURLPolicy).toBe(policy);
      expect(ttNotices(onError)).toEqual([]);
    });

    it('with no policy given, the probe gets none (the recorder falls back to its own)', async () => {
      await launchTracked('tok', ttOptions(true));
      await vi.waitFor(() => expect(canBuildCanvasWorker).toHaveBeenCalledTimes(1));
      expect(canBuildCanvasWorker).toHaveBeenCalledWith(undefined);
    });

    it('a probe that throws counts as a refusal', async () => {
      canBuildCanvasWorker.mockImplementation(() => {
        throw new Error('boom');
      });
      const onError = vi.fn();
      await launchTracked('tok', ttOptions(true, onError));
      await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
      expect((registerReplay.mock.calls[0]?.[2] as { canvas?: unknown }).canvas).toBeUndefined();
      expect(ttNotices(onError)).toHaveLength(1);
    });

    it('hands options.onError to the probe: a throwing trustedTypes getter is reported, canvas stays ON', async () => {
      const boom = new Error('hostile trustedTypes');
      vi.stubGlobal('trustedTypes', undefined);
      Object.defineProperty(globalThis, 'trustedTypes', {
        configurable: true,
        get() {
          throw boom;
        },
      });
      const onError = vi.fn();
      try {
        await launchTracked('tok', domReplayOptions({ replay: { canvas: true }, onError }));
        await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
      } finally {
        Reflect.deleteProperty(globalThis, 'trustedTypes');
      }
      expect(onError).toHaveBeenCalledWith(boom);
      expect(canBuildCanvasWorker).not.toHaveBeenCalled();
      expect((registerReplay.mock.calls[0]?.[2] as { canvas?: unknown }).canvas).toBeDefined();
    });

    it('a page without Trusted Types is never probed: canvas stays ON', async () => {
      canBuildCanvasWorker.mockReturnValue(false);
      const onError = vi.fn();
      await launchTracked('tok', ttOptions(true, onError, null));
      await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
      expect(canBuildCanvasWorker).not.toHaveBeenCalled();
      expect((registerReplay.mock.calls[0]?.[2] as { canvas?: unknown }).canvas).toBeDefined();
      expect(ttNotices(onError)).toEqual([]);
    });

    it.each([
      undefined,
      false,
    ])('canvas %j never probes the page: no notice, no add-on', async (canvas) => {
      canBuildCanvasWorker.mockReturnValue(false);
      const onError = vi.fn();
      await launchTracked('tok', ttOptions(canvas, onError));
      await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
      expect(canBuildCanvasWorker).not.toHaveBeenCalled();
      expect(createCanvasRecordConfig).not.toHaveBeenCalled();
      expect(ttNotices(onError)).toEqual([]);
    });

    it("fps 'all' builds no worker: never probed, canvas stays ON, no notice", async () => {
      canBuildCanvasWorker.mockReturnValue(false);
      createCanvasRecordConfig.mockReturnValueOnce({
        recordCanvas: true,
        sampling: { canvas: 'all' },
        dataURLOptions: { type: 'image/webp', quality: 0.6 },
      } as never);
      const onError = vi.fn();
      await launchTracked('tok', ttOptions({ fps: 'all' }, onError));
      await vi.waitFor(() => expect(createCanvasRecordConfig).toHaveBeenCalledWith({ fps: 'all' }));
      await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
      expect(canBuildCanvasWorker).not.toHaveBeenCalled();
      expect((registerReplay.mock.calls[0]?.[2] as { canvas?: unknown }).canvas).toBeDefined();
      expect(ttNotices(onError)).toEqual([]);
    });
  });

  it('enables canvas with default options when replay.canvas is `true`', async () => {
    await launchTracked('tok', domReplayOptions({ replay: { canvas: true } }));
    await vi.waitFor(() => expect(createCanvasRecordConfig).toHaveBeenCalledWith({}));
  });

  it('does NOT load @bugsee/replay-canvas when canvas is off (replay without canvas)', async () => {
    await launchTracked('tok', domReplayOptions({ replay: true }));
    await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
    expect(createCanvasRecordConfig).not.toHaveBeenCalled();
    const opts = registerReplay.mock.calls[0]?.[2] as { canvas?: unknown };
    expect(opts.canvas).toBeUndefined();
  });

  it('does NOT load @bugsee/replay-canvas when replay.canvas is explicitly false', async () => {
    await launchTracked('tok', domReplayOptions({ replay: { canvas: false } }));
    await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
    expect(createCanvasRecordConfig).not.toHaveBeenCalled(); // explicit opt-out must not load the add-on
    const opts = registerReplay.mock.calls[0]?.[2] as { canvas?: unknown };
    expect(opts.canvas).toBeUndefined();
  });

  it('forwards blockAllCanvas through to the replay masking options', async () => {
    await launchTracked('tok', domReplayOptions({ replay: { blockAllCanvas: true } }));
    await vi.waitFor(() => expect(registerReplay).toHaveBeenCalledTimes(1), REPLAY_LOADED);
    const opts = registerReplay.mock.calls[0]?.[2] as { blockAllCanvas?: boolean };
    expect(opts.blockAllCanvas).toBe(true); // not stripped by the canvas destructure; flows to masking
  });

  // --- SSR / pre-render: no DOM ------------------------------------------------------------------
  //
  // `@bugsee/browser` is launched in DOM-less hosts for real: all five meta-framework adapters
  // (nextjs/nuxt/remix/sveltekit/astro) server-render. Now that replay is an opt-OUT, a missing DOM check
  // means every server render dynamic-imports ~56KB of rrweb, calls record(), throws, and the rejection is
  // swallowed by `.catch(onError)` when no onError is configured.
  it('does NOT register replay when there is no DOM (SSR / pre-render), and stays silent', async () => {
    const onError = vi.fn();
    await launchTracked('tok', baseOptions({ onError })); // the default path — and no document anywhere
    await new Promise((r) => setTimeout(r, 10));
    expect(registerReplay).not.toHaveBeenCalled();
    // Silence is deliberate: a DOM-less host is not a misconfiguration, and this is the DEFAULT path — an
    // onError here would fire on every single server render for behaving exactly as designed.
    expect(onError).not.toHaveBeenCalled();
    expect(createCanvasRecordConfig).not.toHaveBeenCalled();
  });

  it('does NOT register replay without a DOM even when replay is explicitly opted IN', async () => {
    // Meta-framework integrations share ONE options object across the server and the client render, so an
    // explicit `replay: true` reaches the server render too. It cannot conjure a DOM — skip, silently.
    const onError = vi.fn();
    await launchTracked('tok', baseOptions({ replay: { canvas: true }, onError }));
    await new Promise((r) => setTimeout(r, 10));
    expect(registerReplay).not.toHaveBeenCalled();
    expect(createCanvasRecordConfig).not.toHaveBeenCalled(); // nor the canvas add-on chunk
    expect(onError).not.toHaveBeenCalled();
  });

  // Kept LAST in this block: it swaps the module mocks out and back around a fresh module registry.
  //
  // What makes both the opt-out and the SSR gate worth having is that rrweb (~56KB) is never even loaded —
  // the reason the import is dynamic in the first place. `registerReplay` not having been called would ALSO
  // pass if the chunk were fetched and the registration merely skipped (that is precisely what the self-skip
  // inside @bugsee/replay does), so count module EVALUATIONS. The positive control at the end is what makes
  // the zeros meaningful.
  //
  // All three cases share ONE fresh registry deliberately: a second `vi.resetModules()` + `vi.doMock()` pass
  // in a follow-up test does not reliably re-run a factory for a module the first pass already
  // instantiated, so a split would count evaluations against a stale mock (observed: replay stuck at 0
  // while canvas counted 1).
  it('never EVALUATES @bugsee/replay unless replay is on AND there is a DOM (bundle guarantee)', async () => {
    vi.resetModules();
    const evaluated = { canvas: 0, replay: 0 };
    vi.doMock('@bugsee/replay', () => {
      evaluated.replay += 1;
      return { registerReplay: vi.fn() };
    });
    vi.doMock('@bugsee/replay-canvas', () => {
      evaluated.canvas += 1;
      return { createCanvasRecordConfig: vi.fn(() => ({})) };
    });
    try {
      const fresh = await import('./launch');

      // (1) The errors-only opt-out, with a DOM present — so this measures the opt-out and nothing else.
      const off = await fresh.launch('tok', domReplayOptions({ carrier: {}, replay: false }));
      await new Promise((r) => setTimeout(r, 10));
      expect(evaluated.replay).toBe(0); // the chunk was never fetched/evaluated
      await off.stop();

      // (2) SSR / pre-render: opted IN explicitly (the shared server+client config case) and DOM-less.
      const ssr = await fresh.launch('tok', baseOptions({ carrier: {}, replay: { canvas: true } }));
      await new Promise((r) => setTimeout(r, 10));
      expect(evaluated.replay).toBe(0); // no rrweb chunk fetched on a server render
      expect(evaluated.canvas).toBe(0); // nor the canvas add-on
      await ssr.stop();

      // (3) Positive control: the SAME fresh module DOES evaluate both once a document is present — so the
      // zeros above are real absences, not a broken counter or a launch that died before the import.
      const dom = await fresh.launch(
        'tok',
        domReplayOptions({ carrier: {}, replay: { canvas: true } }),
      );
      // ONE wait covering both: the canvas add-on is imported inside replay's own `.then()`, so it lands
      // strictly after replay does — reading it inline races. The explicit budget follows the repo's
      // slow-runner convention (vitest's 1 s waitFor default is short under a loaded parallel `turbo run`).
      await vi.waitFor(
        () => {
          expect(evaluated.replay).toBe(1);
          expect(evaluated.canvas).toBe(1);
        },
        { timeout: 5000 },
      );
      await dom.stop();
    } finally {
      // Restore the file-level mocks for the tests that follow (doUnmock would hand them the REAL module).
      vi.doMock('@bugsee/replay', () => ({ registerReplay }));
      vi.doMock('@bugsee/replay-canvas', () => ({ createCanvasRecordConfig }));
      vi.resetModules();
    }
  });
});

// An injectable trigger pipeline.
//
// Symmetric with the `captureStore` seam that already exists. @bugsee/electron needs it because a renderer
// must FORWARD its incidents to the main process rather than assembling a bundle from its streaming store —
// which yields nothing — and uploading under a foreign session id.
// @bugsee/webview solves the same problem, but only because it composes its client directly via
// createClient; a full browser SDK cannot do that without duplicating this entire module.
describe('launchCore — triggerPipeline seam', () => {
  it('routes reports through an injected pipeline instead of assembling + uploading', async () => {
    const reported: unknown[] = [];
    const client = (
      await launchCore(
        'tok',
        baseOptions({
          triggerPipeline: {
            report: async (request: unknown) => {
              reported.push(request);
              return { ok: true };
            },
          },
        } as Partial<BugseeLaunchOptions>),
      )
    ).client;
    await client.logException(new Error('renderer boom'));
    expect(reported).toHaveLength(1);
    expect(JSON.stringify(reported[0])).toContain('renderer boom');
    await client.stop();
  });

  it('falls back to the built-in assemble+upload pipeline when none is injected', async () => {
    // The compatibility guarantee: every existing consumer is untouched.
    const transport = uploadTransport();
    const client = (await launchCore('tok', baseOptions({ transport }))).client;
    await client.logException(new Error('boom'));
    await client.flush();
    expect(transport.mock.calls.some(([url]) => String(url).includes('/v2/issues'))).toBe(true);
    await client.stop();
  });
});

// WAVE 6.2 — the page-lifecycle flush, wired.
//
// `installPageHideFlush` is unit-tested on its own; these assert launch actually CONNECTS it to something,
// because the failure this fixes was precisely that the SDK listened to `pagehide` and then did nothing
// with it. Each test observes a real consequence — a store flushed, a listener removed — not the mere
// presence of a listener.
describe('flush on page hide', () => {
  /** A capture store that records whether its pending durable writes were committed. */
  const flushableStore = () => {
    const store = memStore();
    store.flush = vi.fn(() => Promise.resolve());
    return store;
  };

  it('commits the capture store’s pending writes when the page hides', async () => {
    const win = fakeWindow();
    const captureStore = flushableStore();
    await launchTracked('tok', baseOptions({ window: win.win, captureStore }));
    win.emit('pagehide', {});
    expect(captureStore.flush).toHaveBeenCalled();
  });

  it('tells the scheduler the page is leaving BEFORE flushing (pagehide fires ahead of visibility turning hidden, #519)', async () => {
    const win = fakeWindow();
    const order: string[] = [];
    const captureStore = flushableStore();
    (captureStore.flush as ReturnType<typeof vi.fn>).mockImplementation(() => {
      order.push('flush');
      return Promise.resolve();
    });
    await launchTracked(
      'tok',
      baseOptions({
        window: win.win,
        captureStore,
        scheduler: {
          setInterval: () => 'h',
          clearInterval: () => undefined,
          markLeaving: () => order.push('leaving'),
        } as never,
      }),
    );
    win.emit('pagehide', {});
    expect(order).toEqual(['leaving', 'flush']);
  });

  it('flushes the CLIENT too, draining a report that is still assembling', async () => {
    // Committing the capture store is only half of it. A report can be mid-assembly when the page hides,
    // and an assembling report has not reached the durable queue yet — `client.flush()` is what awaits it
    // (packages/core/src/client.ts: uploadPipeline.flush alone misses reports with no upload enqueued).
    // Without this leg, the last crash before a tab is backgrounded is the one most likely to be lost.
    const win = fakeWindow();
    const client = await launchTracked(
      'tok',
      baseOptions({ window: win.win, captureStore: memStore() }),
    );
    const flush = vi.spyOn(client, 'flush').mockResolvedValue(true);
    win.emit('pagehide', {});
    expect(flush).toHaveBeenCalled();
  });

  // Round 15: a logged report waits one task before assembly (the crash of the same task may upgrade it). A page hide must not wait
  // for that task (the page may be frozen before it runs): its flush ends the wait. Here the task NEVER comes (a MessageChannel that
  // delivers nothing), so only the page hide can send the report.
  it('a logged report still waiting for the next task is sent at a page hide', async () => {
    const posted: string[] = [];
    vi.stubGlobal(
      'MessageChannel',
      class {
        port1 = { onmessage: null, close: () => {} };
        port2 = { postMessage: () => posted.push('posted'), close: () => {} };
      },
    );
    try {
      const win = fakeWindow();
      const transport = uploadTransport();
      const client = await launchTracked(
        'tok',
        baseOptions({ window: win.win, captureStore: memStore(), transport }),
      );
      const pending = client.logException(new Error('logged as the tab hides'));
      await vi.waitFor(() => expect(posted).toEqual(['posted'])); // held: waiting for a task that never comes
      expect(transport.mock.calls.some(([url]) => String(url).includes('/v2/issues'))).toBe(false);
      win.emit('pagehide', {});
      expect(await pending).toEqual({ ok: true });
      expect(transport.mock.calls.some(([url]) => String(url).includes('/v2/issues'))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not flush on a visibilitychange back to VISIBLE', async () => {
    const win = fakeWindow();
    const doc = fakeWindow();
    const captureStore = flushableStore();
    await launchTracked(
      'tok',
      baseOptions({
        window: win.win,
        document: Object.assign(doc.win, { visibilityState: 'visible' }) as unknown as Document,
        captureStore,
      }),
    );
    doc.emit('visibilitychange', {});
    expect(captureStore.flush).not.toHaveBeenCalled();
  });

  it('removes the page-hide listener on stop()', async () => {
    const win = fakeWindow();
    const captureStore = flushableStore();
    // System events off, so the `pagehide` listeners in play are the flush hook's and the worker-session
    // observer's (it parks its channel for the bfcache) — the system-event SOURCE also listens for one, and
    // counting it would hide a leak in either.
    const client = await launchTracked(
      'tok',
      baseOptions({ window: win.win, captureStore, captureSystemEvents: false }),
    );
    expect(win.count('pagehide')).toBe(2);
    await client.stop();
    expect(win.count('pagehide')).toBe(0);
    // stop() itself commits the store once (the shutdown flush); the hook must add nothing after that.
    const flushesAtStop = vi.mocked(captureStore.flush as () => Promise<void>).mock.calls.length;
    win.emit('pagehide', {});
    expect(captureStore.flush).toHaveBeenCalledTimes(flushesAtStop); // …and it is genuinely disconnected
  });

  it('a failing flush never throws back into the browser’s dispatch', async () => {
    const win = fakeWindow();
    const onError = vi.fn();
    const captureStore = memStore();
    captureStore.flush = () => {
      throw new Error('commit failed');
    };
    await launchTracked('tok', baseOptions({ window: win.win, captureStore, onError }));
    expect(() => win.emit('pagehide', {})).not.toThrow();
    expect(onError).toHaveBeenCalled();
  });
});

// RelaunchedAfterCrash is told only when recovery finds a dead sibling's unsettled incident marker.
describe('launch — RelaunchedAfterCrash needs evidence', () => {
  const run = async (seed: (idb: IDBFactory, locks: LockManagerLike) => Promise<void>) => {
    const idb = new IDBFactory();
    const locks = fakeWebLocks();
    await seed(idb, locks);
    const seen: string[] = [];
    const { fn: transport } = recordingTransport();
    await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        clock: recoveryClock,
        scheduler: noopScheduler,
        indexedDB: idb,
        locks,
        lifecycleEventsListener: (type) => seen.push(type),
      }),
    );
    // let the dead-sibling recovery finish (its marker is swept when it is done). The event can lag on a slow
    // machine, so wait for it for a bounded time; the cases that expect silence simply run out the clock.
    const deadline = Date.now() + 1500;
    while (!seen.includes(LifecycleEvents.RelaunchedAfterCrash) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 50));
    return seen;
  };

  it('is emitted once, after Launched, when a dead sibling left an incident marker', async () => {
    const seen = await run(async (idb) => {
      await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, true);
      await seedSibling(idb, 'deadsib2', 600, { m: 'pre-crash-2' }, true);
    });
    expect(seen).toEqual([
      LifecycleEvents.Launching,
      LifecycleEvents.Launched,
      LifecycleEvents.RelaunchedAfterCrash,
    ]);
  });

  it('is NOT emitted for a dead sibling with capture but no incident marker', async () => {
    const seen = await run(async (idb) => {
      await seedSibling(idb, 'deadsib', 500, { m: 'just capture' }, false);
    });
    expect(seen).not.toContain(LifecycleEvents.RelaunchedAfterCrash);
  });

  it('is NOT emitted for a LIVE sibling that has an incident marker', async () => {
    const seen = await run(async (idb, locks) => {
      createWebLockLiveness(locks).holdSelf(instanceLockName('tok', 'livesib'));
      await seedSibling(idb, 'livesib', 700, { m: 'live' }, true);
    });
    expect(seen).not.toContain(LifecycleEvents.RelaunchedAfterCrash);
  });

  it('is NOT told to a client that has been stopped before the recovery got there', async () => {
    const idb = new IDBFactory();
    const locks = fakeWebLocks();
    await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, true);
    const seen: string[] = [];
    const client = await launchTracked(
      'tok',
      baseOptions({
        transport: recordingTransport().fn,
        persist: true,
        clock: recoveryClock,
        scheduler: noopScheduler,
        indexedDB: idb,
        locks,
        lifecycleEventsListener: (type) => seen.push(type),
      }),
    );
    await client.stop(); // the recovery is still reading IndexedDB: it will find the marker after this
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).not.toContain(LifecycleEvents.RelaunchedAfterCrash);
    expect(seen).toContain(LifecycleEvents.Stopped);
  });

  it('is NOT emitted on a first launch with nothing behind it', async () => {
    expect(await run(async () => {})).toEqual([
      LifecycleEvents.Launching,
      LifecycleEvents.Launched,
    ]);
  });
});

describe('app identity resolution', () => {
  const metaDocument = (meta: Record<string, string>) =>
    ({
      ...fakeWindow().win,
      querySelector: (selector: string) => {
        const name = /meta\[name="([^"]+)"\]/.exec(selector)?.[1] ?? '';
        const content = meta[name];
        return content === undefined ? null : { getAttribute: () => content };
      },
    }) as unknown as Document;

  const launchApp = async (over: Partial<BugseeLaunchOptions> = {}) => {
    const { client, internals } = await launchCore('tok', baseOptions({ carrier: {}, ...over }));
    clients.push(client);
    return {
      app: internals?.getEnvironment().app,
      version: internals?.appVersion,
      build: internals?.appBuild,
    };
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses the build-time constants and forwards them on the internals', async () => {
    vi.stubGlobal('__BUGSEE_APP_VERSION__', '4.5.6');
    vi.stubGlobal('__BUGSEE_APP_BUILD__', '777');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await launchApp();
    expect(out.app).toMatchObject({ version: '4.5.6', build: '777' });
    expect([out.version, out.build]).toEqual(['4.5.6', '777']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('lets explicit options win over the build-time constants', async () => {
    vi.stubGlobal('__BUGSEE_APP_VERSION__', '4.5.6');
    vi.stubGlobal('__BUGSEE_APP_BUILD__', '777');
    const out = await launchApp({ appVersion: '1.0.0', appBuild: '5' });
    expect(out.app).toMatchObject({ version: '1.0.0', build: '5' });
  });

  it('reads <meta name="bugsee:app-version|app-build"> from the page document', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await launchApp({
      document: metaDocument({ 'bugsee:app-version': '8.1.0', 'bugsee:app-build': '812' }),
    });
    expect(out.app).toMatchObject({ version: '8.1.0', build: '812' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('prefers the build-time constant over a meta tag', async () => {
    vi.stubGlobal('__BUGSEE_APP_VERSION__', '4.5.6');
    const out = await launchApp({
      document: metaDocument({ 'bugsee:app-version': '8.1.0', 'bugsee:app-build': '812' }),
    });
    expect(out.app).toMatchObject({ version: '4.5.6', build: '812' });
  });

  it('warns exactly once when no version can be found, and falls back to the defaults', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await launchApp({ document: metaDocument({}) });
    expect(out.app).toMatchObject({ version: '0.0.0', build: '0' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('app version');
    const text = String(warn.mock.calls[0]?.[0]);
    expect(text).toContain('appVersion');
    expect(text).toContain('Vite or webpack plugin');
    expect(text).toContain('__BUGSEE_APP_VERSION__');
    expect(text).toContain('bugsee:app-version');
    expect(text).not.toMatch(/\bBUGSEE_APP_VERSION\b/);
  });

  it('survives a window without a document', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = await launchApp({ window: fakeWindow().win });
    expect(out.app).toMatchObject({ version: '0.0.0' });
  });
});

describe('launch — environment.app.uptime_s (snapshot at session start)', () => {
  it('stamps the probe value ONCE at launch; later environment builds do not drift', async () => {
    let seconds = 0.4;
    const spy = vi.fn(() => seconds);
    const { client, internals } = await launchCore(
      'tok',
      baseOptions({
        carrier: {},
        captureStore: memStore(),
        systemProbe: { ...probe, uptimeSeconds: spy },
      }),
    );
    clients.push(client);
    seconds = 900;
    expect(internals?.getEnvironment().app?.uptime_s).toBe(0);
    expect(internals?.getEnvironment().app?.uptime_s).toBe(0);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('a probe whose uptimeSeconds throws omits the field and reports to onError; launch survives', async () => {
    const onError = vi.fn();
    const boom = new Error('probe broke');
    const { client, internals } = await launchCore(
      'tok',
      baseOptions({
        carrier: {},
        captureStore: memStore(),
        onError,
        systemProbe: {
          ...probe,
          uptimeSeconds: () => {
            throw boom;
          },
        },
      }),
    );
    clients.push(client);
    expect('uptime_s' in (internals?.getEnvironment().app ?? {})).toBe(false);
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('omits the key when the probe has no clock', async () => {
    const { client, internals } = await launchCore(
      'tok',
      baseOptions({ carrier: {}, captureStore: memStore() }),
    );
    clients.push(client);
    expect('uptime_s' in (internals?.getEnvironment().app ?? {})).toBe(false);
  });
});

describe("launch — a Bugsee worker's echoed uncaught error (#265)", () => {
  const workerUrl = 'https://app.test/worker.js';
  const echo = (over: Record<string, unknown> = {}) => ({
    error: null,
    message: 'Uncaught Error: boom',
    filename: workerUrl,
    lineno: 1,
    colno: 1,
    ...over,
  });
  const puts = (transport: ReturnType<typeof uploadTransport>) =>
    transport.mock.calls.filter(([url]) => url === 'https://s3.test/put');
  const settle = () => new Promise((r) => setTimeout(r, 60));

  it('drops the echo of a worker that announced itself, but still reports other errors', async () => {
    const w = fakeWindow();
    const transport = uploadTransport();
    const stopAnnouncing = announceWorkerSession({ url: workerUrl });
    const client = await launchTracked('tok', baseOptions({ window: w.win, transport }));
    await settle(); // the page's query reached the already-running worker and its answer came back
    try {
      w.emit('error', echo());
      await client.flush();
      expect(puts(transport)).toHaveLength(0);
      w.emit(
        'error',
        echo({ filename: 'https://app.test/app.js', message: 'Uncaught Error: page' }),
      );
      await client.flush();
      expect(puts(transport)).toHaveLength(1);
      expect(w.count('pageshow')).toBe(2); // the observer parks its channel across bfcache navigations + the application tracker's page_restored
    } finally {
      stopAnnouncing();
    }
  });

  it('forwards a failing channel to onError', async () => {
    const onError = vi.fn();
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        constructor() {
          throw new Error('no channel');
        }
      },
    );
    await launchTracked('tok', baseOptions({ onError }));
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'no channel' }));
  });

  it('reports the echo when no worker announced itself', async () => {
    const w = fakeWindow();
    const transport = uploadTransport();
    const client = await launchTracked('tok', baseOptions({ window: w.win, transport }));
    await settle();
    w.emit('error', echo());
    await client.flush();
    expect(puts(transport)).toHaveLength(1);
  });
});

// --- abnormal tab termination (#600): a dead page session is reported ONCE, on the next launch -------

describe('launch — abnormal termination', () => {
  /** A page: its window + document, with the events a browser fires and the tab's sessionStorage. */
  function page(over: { visibility?: DocumentVisibilityState; wasDiscarded?: boolean } = {}) {
    const w = fakeWindow();
    const docListeners = new Map<string, Set<(event: Event) => void>>();
    const doc = {
      visibilityState: over.visibility ?? 'visible',
      wasDiscarded: over.wasDiscarded ?? false,
      addEventListener: (type: string, l: (event: Event) => void) => {
        docListeners.set(type, (docListeners.get(type) ?? new Set()).add(l));
      },
      removeEventListener: (type: string, l: (event: Event) => void) => {
        docListeners.get(type)?.delete(l);
      },
    };
    return {
      win: Object.assign(w.win, {
        location: { href: 'https://shop.test/cart?token=abc123&step=2' },
        sessionStorage: sessionStorageFake,
      }) as unknown as Window,
      doc: doc as unknown as Document,
      raw: doc,
      pagehide: (persisted = false) => w.emit('pagehide', { persisted }),
      pageshow: (persisted: boolean) => w.emit('pageshow', { persisted }),
      hide: () => {
        doc.visibilityState = 'hidden';
        for (const l of [...(docListeners.get('visibilitychange') ?? [])]) l({} as Event);
      },
    };
  }
  let sessionStorageFake: {
    getItem(k: string): string | null;
    setItem(k: string, v: string): void;
  };
  beforeEach(() => {
    const items = new Map<string, string>();
    sessionStorageFake = {
      getItem: (k) => items.get(k) ?? null,
      setItem: (k, v) => void items.set(k, v),
    };
    // The origin's localStorage, shared by every page of a test: the marker journal that makes a clean exit's removal survive the page.
    const local = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      get length() {
        return local.size;
      },
      key: (n: number) => [...local.keys()][n] ?? null,
      getItem: (k: string) => local.get(k) ?? null,
      setItem: (k: string, v: string) => void local.set(k, v),
      removeItem: (k: string) => void local.delete(k),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const termination = (
    idb: IDBFactory,
    locks: LockManagerLike,
    p: ReturnType<typeof page>,
    wallNow = 1000,
    over: Partial<BugseeLaunchOptions> = {},
  ) => {
    const recorded = recordingTransport();
    return {
      recorded,
      launch: () =>
        launchTracked(
          'tok',
          baseOptions({
            transport: recorded.fn,
            persist: true,
            clock: { wallNow: () => wallNow, monotonicNow: () => 0 },
            scheduler: noopScheduler,
            indexedDB: idb,
            locks,
            window: p.win,
            document: p.doc,
            carrier: {}, // one tab = one process Carrier: each launch here is its own page
            ...over,
          }),
        ),
    };
  };
  const markerCount = async (idb: IDBFactory): Promise<number> =>
    (await markerStoreFor(idb).loadAll()).length;
  const filesOf = (put: Uint8Array) => unzipSync(put);
  const json = (put: Uint8Array, name: string) =>
    JSON.parse(strFromU8(filesOf(put)[name] as Uint8Array)) as Record<string, unknown>;

  it('the report says when the dead session started, was last seen, and how long before this launch', async () => {
    const idb = new IDBFactory();
    const first = termination(idb, fakeWebLocks(), page(), 1_000_000);
    await first.launch();
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
    const second = termination(idb, fakeWebLocks(), page(), 1_090_000); // 90 s of wall time later
    await second.launch();
    await vi.waitFor(() => expect(second.recorded.puts).toHaveLength(1));
    const manifest = JSON.stringify(json(second.recorded.puts[0] as Uint8Array, 'manifest.json'));
    expect(manifest).toMatch(/exit_last_heartbeat"?:\s*1000000\b/);
    expect(manifest).toMatch(/exit_session_started"?:\s*1000000\b/);
    expect(manifest).toMatch(/exit_last_heartbeat_age_ms"?:\s*90000\b/);
  });

  it('a page that dies without a clean exit is reported once, as a probable AppExit crash, by the next launch', async () => {
    const idb = new IDBFactory();
    const first = termination(idb, fakeWebLocks(), page());
    await first.launch();
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1)); // the record is durable
    // The tab dies: its Web Locks are gone with it (a fresh lock manager), nothing else runs.
    const locks2 = fakeWebLocks();
    const second = termination(idb, locks2, page());
    await second.launch();
    await vi.waitFor(() => expect(second.recorded.puts).toHaveLength(1));
    const put = second.recorded.puts[0] as Uint8Array;
    const request = json(put, 'request.json');
    expect(request).toMatchObject({
      type: 'crash',
      summary: 'Application process exited',
      severity: 5, // blocker
    });
    expect(request.labels).toEqual(['AppExit::Unknown', 'probable']);
    const crash = json(put, 'crash.json');
    expect(crash).toMatchObject({
      handled: false,
      exception: { name: 'AppExit', domain: 'AppExit::Unknown' },
    });
    const manifest = JSON.stringify(json(put, 'manifest.json'));
    expect(manifest).toContain('exit_probable');
    expect(manifest).toContain('exit_last_heartbeat_age_ms');
    expect(manifest).toContain('exit_visibility');
    // the address went through the sanitizer: the token never reaches the report
    expect(manifest).toContain('/cart');
    expect(manifest).not.toContain('abc123');
    // delivered, so the record is retired and never reported again
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1)); // only the SECOND page's own record remains
    // a THIRD launch (the second page still holds its lock) finds nothing left to file: the report is not filed twice
    const third = termination(idb, locks2, page());
    await third.launch();
    await new Promise((r) => setTimeout(r, 50));
    expect(third.recorded.puts).toHaveLength(0);
    expect(second.recorded.puts).toHaveLength(1);
  });

  it('two tabs launching at once file it exactly once (the dead instance is recovered under its lock)', async () => {
    const idb = new IDBFactory();
    await termination(idb, fakeWebLocks(), page()).launch();
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
    const shared = fakeWebLocks(); // the two new tabs see each other's locks
    const a = termination(idb, shared, page());
    const b = termination(idb, shared, page());
    await Promise.all([a.launch(), b.launch()]);
    await vi.waitFor(() =>
      expect(a.recorded.puts.length + b.recorded.puts.length).toBeGreaterThanOrEqual(1),
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(a.recorded.puts.length + b.recorded.puts.length).toBe(1);
  });

  it.each([
    [
      'a normal close / reload / navigation (pagehide)',
      (p: ReturnType<typeof page>) => p.pagehide(false),
    ],
    ['a bfcache entry (pagehide persisted)', (p: ReturnType<typeof page>) => p.pagehide(true)],
  ])('%s files nothing', async (_name, leave) => {
    const idb = new IDBFactory();
    const p = page();
    await termination(idb, fakeWebLocks(), p).launch();
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
    leave(p);
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(0));
    const second = termination(idb, fakeWebLocks(), page());
    await second.launch();
    await new Promise((r) => setTimeout(r, 50));
    expect(second.recorded.puts).toHaveLength(0);
  });

  it('a bfcache restore (pageshow persisted) arms the record again, so a crash after it IS reported', async () => {
    const idb = new IDBFactory();
    const p = page();
    await termination(idb, fakeWebLocks(), p).launch();
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
    p.pagehide(true);
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(0));
    p.pageshow(true);
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
    const second = termination(idb, fakeWebLocks(), page());
    await second.launch();
    await vi.waitFor(() => expect(second.recorded.puts).toHaveLength(1));
  });

  it('stop() is a clean exit', async () => {
    const idb = new IDBFactory();
    const first = termination(idb, fakeWebLocks(), page());
    const client = await first.launch();
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
    await client.stop(0);
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(0));
    const second = termination(idb, fakeWebLocks(), page());
    await second.launch();
    await new Promise((r) => setTimeout(r, 50));
    expect(second.recorded.puts).toHaveLength(0);
  });

  it('a tab last seen HIDDEN (a discard looks the same) is not reported', async () => {
    const idb = new IDBFactory();
    const p = page();
    await termination(idb, fakeWebLocks(), p).launch();
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
    p.hide(); // the last thing the page does; then the browser discards it: no pagehide, no cleanup
    await new Promise((r) => setTimeout(r, 30));
    const second = termination(idb, fakeWebLocks(), page());
    await second.launch();
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1)); // the hidden record is dropped, the new one remains
    await new Promise((r) => setTimeout(r, 50));
    expect(second.recorded.puts).toHaveLength(0);
  });

  it('a discard restore (document.wasDiscarded) drops the record of the session it replaces', async () => {
    const idb = new IDBFactory();
    await termination(idb, fakeWebLocks(), page()).launch(); // same tab: the sessionStorage is shared
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
    const second = termination(idb, fakeWebLocks(), page({ wasDiscarded: true }));
    await second.launch();
    // recovery has run once the dead record is gone (only this page's own remains), and it filed nothing
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(second.recorded.puts).toHaveLength(0);
  });

  it('two app tokens in one tab each keep their own predecessor id', async () => {
    const idb = new IDBFactory();
    const idb2 = new IDBFactory();
    await termination(idb, fakeWebLocks(), page()).launch();
    await launchTracked(
      'tok2',
      baseOptions({
        persist: true,
        indexedDB: idb2,
        locks: fakeWebLocks(),
        carrier: {},
        window: page().win,
        document: page().doc,
      }),
    );
    const first = sessionStorageFake.getItem(pageSessionKey('tok'));
    const other = sessionStorageFake.getItem(pageSessionKey('tok2'));
    expect(first).toBeTruthy();
    expect(other).toBeTruthy();
    expect(first).not.toBe(other);
    // a discard restore of the first app's page is still recognised: its predecessor was not overwritten by the other token
    const second = termination(idb, fakeWebLocks(), page({ wasDiscarded: true }));
    await second.launch();
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(second.recorded.puts).toHaveLength(0);
    expect(sessionStorageFake.getItem(pageSessionKey('tok2'))).toBe(other);
    // and a discard restore of the OTHER app's page is suppressed too (its predecessor survived the first app's relaunch)
    const secondOther = recordingTransport();
    await launchTracked(
      'tok2',
      baseOptions({
        transport: secondOther.fn,
        persist: true,
        indexedDB: idb2,
        locks: fakeWebLocks(),
        carrier: {},
        window: page().win,
        document: page({ wasDiscarded: true }).doc,
      }),
    );
    const store2 = createIdbBlobStore({
      databaseName: markerDatabaseName('tok2'),
      storeName: 'markers',
      indexedDB: idb2,
    });
    await vi.waitFor(async () => expect(await store2.loadAll()).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(secondOther.puts).toHaveLength(0);
  });

  it('an application urlSanitizer that throws costs the record its route only, and is told', async () => {
    const idb = new IDBFactory();
    const errors: string[] = [];
    await launchTracked(
      'tok',
      baseOptions({
        persist: true,
        indexedDB: idb,
        locks: fakeWebLocks(),
        carrier: {},
        window: page().win,
        document: page().doc,
        urlSanitizer: () => {
          throw new Error('hook broke');
        },
        onError: (error: unknown) => errors.push((error as Error).message),
      }),
    );
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
    expect(errors).toContain('hook broke');
    const [entry] = await markerStoreFor(idb).loadAll();
    const text = new TextDecoder().decode(entry?.[1]);
    expect(text).toContain('exit_probable');
    expect(text).not.toContain('exit_route');
  });

  it('a blocked sessionStorage costs only the discard link, and is reported', async () => {
    const errors: string[] = [];
    const p = page();
    (p.win as unknown as { sessionStorage: unknown }).sessionStorage = {
      getItem: () => {
        throw new Error('storage-blocked');
      },
      setItem: () => {
        throw new Error('storage-blocked');
      },
    };
    const idb = new IDBFactory();
    await termination(idb, fakeWebLocks(), p, 1000, {
      onError: (e: unknown) => errors.push((e as Error).message),
    }).launch();
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1)); // the record is still written
    expect(errors).toContain('storage-blocked');
  });

  it('a record write the store refuses is reported, not thrown into the page', async () => {
    const errors: string[] = [];
    const real = IDBObjectStore.prototype.put;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (
        value instanceof Uint8Array &&
        new TextDecoder().decode(value).includes('exit_probable')
      ) {
        throw new Error('record-refused');
      }
      return real.call(this, value, key);
    });
    try {
      await termination(new IDBFactory(), fakeWebLocks(), page(), 1000, {
        onError: (e: unknown) => errors.push((e as Error).message),
      }).launch();
      await vi.waitFor(() => expect(errors).toContain('record-refused'));
    } finally {
      spy.mockRestore();
    }
  });

  it('a dead page session that could not be re-stamped is still reported, and the failure is told', async () => {
    const idb = new IDBFactory();
    await termination(idb, fakeWebLocks(), page(), 1_000_000).launch();
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
    const errors: string[] = [];
    const real = IDBObjectStore.prototype.put;
    const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (value instanceof Uint8Array && new TextDecoder().decode(value).includes('age_ms')) {
        throw new Error('stamp-failed');
      }
      return real.call(this, value, key);
    });
    try {
      const second = termination(idb, fakeWebLocks(), page(), 1_090_000, {
        onError: (e: unknown) => errors.push((e as Error).message),
      });
      await second.launch();
      await vi.waitFor(() => expect(second.recorded.puts).toHaveLength(1));
      await vi.waitFor(() => expect(errors).toContain('stamp-failed'));
    } finally {
      spy.mockRestore();
    }
  });

  it('recover:false writes no record at all, and nothing into the page sessionStorage', async () => {
    const idb = new IDBFactory();
    await launchTracked(
      'tok',
      baseOptions({
        persist: true,
        recover: false,
        indexedDB: idb,
        locks: fakeWebLocks(),
        carrier: {},
        window: page().win,
      }),
    );
    await new Promise((r) => setTimeout(r, 100)); // an asynchronous write would have landed by now
    expect(await markerCount(idb)).toBe(0);
    expect(sessionStorageFake.getItem(pageSessionKey('tok'))).toBeNull();
  });

  it('the record holds nothing the application supplied: no global attributes, no user identifier', async () => {
    const idb = new IDBFactory();
    const p = page();
    const client = await launchTracked(
      'tok',
      baseOptions({
        persist: true,
        indexedDB: idb,
        locks: fakeWebLocks(),
        carrier: {},
        window: p.win,
        document: p.doc,
      }),
    );
    client.setUserIdentifier('carol@example.test');
    client.setAttribute('plan', 'enterprise-secret');
    p.hide(); // a state change rewrites the record
    await new Promise((r) => setTimeout(r, 100));
    const [entry] = await markerStoreFor(idb).loadAll();
    const text = new TextDecoder().decode(entry?.[1]);
    expect(text).toContain('exit_probable');
    expect(text).not.toContain('carol@example.test');
    expect(text).not.toContain('enterprise-secret');
  });

  /** Launch one page over a fresh store with extra options; the marker JSON it leaves (after the first write). */
  const recordWith = async (
    over: Partial<BugseeLaunchOptions>,
    expectRecord = true,
  ): Promise<string | undefined> => {
    const idb = new IDBFactory();
    const p = page();
    Object.defineProperty(p.win, 'performance', {
      value: Object.create(globalThis.performance, {
        memory: { value: { usedJSHeapSize: 777 } },
      }),
    });
    await launchTracked(
      'tok',
      baseOptions({
        persist: true,
        indexedDB: idb,
        locks: fakeWebLocks(),
        carrier: {},
        window: p.win,
        document: p.doc,
        ...over,
      }),
    );
    if (!expectRecord) {
      await new Promise((r) => setTimeout(r, 150));
      expect(await markerCount(idb)).toBe(0);
      return undefined;
    }
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
    const [entry] = await markerStoreFor(idb).loadAll();
    return new TextDecoder().decode(entry?.[1]);
  };

  it('detectCrashes:false writes no record: it is a crash report, and that is the opt-out', async () => {
    await recordWith({ detectCrashes: false } as Partial<BugseeLaunchOptions>, false);
  });

  it('captureSystemTraces:false keeps the address and the heap size out of the record', async () => {
    const text = await recordWith({ captureSystemTraces: false } as Partial<BugseeLaunchOptions>);
    expect(text).toContain('exit_probable');
    expect(text).not.toContain('exit_route');
    expect(text).not.toContain('exit_js_heap_bytes');
  });

  it('an invalid urlSanitizer is ignored as for the url trace: the default-sanitized route, told once', async () => {
    const errors: unknown[] = [];
    const text = await recordWith({
      urlSanitizer: true,
      onError: (e: unknown) => errors.push(e),
    } as unknown as Partial<BugseeLaunchOptions>);
    expect(text).toContain('exit_route');
    expect(text).not.toContain('abc123');
    // told ONCE, by the url trace's own validation; the record neither repeats it nor drops its route over it
    expect(
      errors.filter((e) => String((e as Error).message).includes('urlSanitizer')),
    ).toHaveLength(1);
  });

  it("the app's reportDefaultCrashPriority is the record's severity", async () => {
    const text = await recordWith({ reportDefaultCrashPriority: 'low' });
    expect(text).toContain('"severity":"low"');
  });

  it("the heartbeat runs on the host's injected scheduler", async () => {
    const heartbeats = async (over: Partial<BugseeLaunchOptions>, expectRecord: boolean) => {
      const intervals: number[] = [];
      await recordWith(
        {
          scheduler: {
            setInterval: (_cb: () => void, ms: number) => {
              intervals.push(ms);
              return 'h';
            },
            clearInterval: () => {},
          },
          ...over,
        },
        expectRecord,
      );
      return intervals.filter((ms) => ms === 60_000).length;
    };
    const without = await heartbeats(
      { detectCrashes: false } as Partial<BugseeLaunchOptions>,
      false,
    );
    const withIt = await heartbeats({}, true);
    expect(withIt).toBe(without + 1); // the record's own heartbeat, and nothing else, differs
  });

  it('records the page JS heap where the browser exposes one', async () => {
    const idb = new IDBFactory();
    const p = page();
    Object.defineProperty(p.win, 'performance', {
      value: Object.create(globalThis.performance, {
        memory: { value: { usedJSHeapSize: 123_456 } },
      }),
    });
    await launchTracked(
      'tok',
      baseOptions({
        persist: true,
        indexedDB: idb,
        locks: fakeWebLocks(),
        carrier: {},
        window: p.win,
        document: p.doc,
      }),
    );
    await vi.waitFor(async () => {
      const [entry] = await markerStoreFor(idb).loadAll();
      expect(new TextDecoder().decode(entry?.[1])).toContain('"exit_js_heap_bytes":123456');
    });
  });

  it("detectCrashes:false drops a dead sibling's record instead of reporting it, and tells no RelaunchedAfterCrash", async () => {
    const idb = new IDBFactory();
    await termination(idb, fakeWebLocks(), page()).launch();
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1)); // the dead page's record
    const seen: string[] = [];
    const optedOut = termination(idb, fakeWebLocks(), page(), 1000, {
      detectCrashes: false,
      lifecycleEventsListener: (type: string) => seen.push(type),
    } as Partial<BugseeLaunchOptions>);
    await optedOut.launch();
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(0)); // consumed, and no record of its own
    expect(optedOut.recorded.puts).toHaveLength(0);
    expect(seen).not.toContain(LifecycleEvents.RelaunchedAfterCrash);
  });

  it('detectCrashes:false drops only the record: an incident the dead page left beside it is still reported and told', async () => {
    const idb = new IDBFactory();
    await termination(idb, fakeWebLocks(), page()).launch();
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
    // an ordinary incident marker in the same dead instance: the record's JSON, without the reserved origin, under another id
    const [entry] = await markerStoreFor(idb).loadAll();
    const [key, bytes] = entry as [string, Uint8Array];
    const incident = JSON.parse(new TextDecoder().decode(bytes)) as {
      request: { id: string; source: { origin?: string }; report: { attributes?: unknown } };
    };
    incident.request.id = 'incident-1';
    incident.request.source.origin = undefined;
    incident.request.report.attributes = {};
    await markerStoreFor(idb).put(
      key.replace(/[^/]*$/, 'incident-1'),
      new TextEncoder().encode(JSON.stringify(incident)),
    );
    const seen: string[] = [];
    const optedOut = termination(idb, fakeWebLocks(), page(), 1000, {
      detectCrashes: false,
      lifecycleEventsListener: (type: string) => seen.push(type),
    } as Partial<BugseeLaunchOptions>);
    await optedOut.launch();
    await vi.waitFor(() => expect(optedOut.recorded.puts).toHaveLength(1)); // the incident, not the record
    expect(
      JSON.stringify(json(optedOut.recorded.puts[0] as Uint8Array, 'request.json')),
    ).not.toContain('exit_probable');
    expect(seen).toContain(LifecycleEvents.RelaunchedAfterCrash);
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(0));
  });

  it('without a localStorage journal no record is written (a clean exit could not reliably remove it)', async () => {
    vi.stubGlobal('localStorage', undefined);
    const idb = new IDBFactory();
    await launchTracked(
      'tok',
      baseOptions({
        persist: true,
        indexedDB: idb,
        locks: fakeWebLocks(),
        carrier: {},
        window: page().win,
        document: page().doc,
      }),
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(await markerCount(idb)).toBe(0);
  });

  it("a page with no localStorage journal leaves a dead sibling's record for one that has it: no report, no RelaunchedAfterCrash", async () => {
    const idb = new IDBFactory();
    await termination(idb, fakeWebLocks(), page()).launch();
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1)); // the dead page's record
    const journal = (globalThis as { localStorage?: unknown }).localStorage;
    vi.stubGlobal('localStorage', undefined); // this page cannot see a clean exit's tombstone
    const seen: string[] = [];
    const blind = termination(idb, fakeWebLocks(), page(), 1000, {
      lifecycleEventsListener: (type: string) => seen.push(type),
    });
    await blind.launch();
    await new Promise((r) => setTimeout(r, 300));
    expect(blind.recorded.puts).toHaveLength(0);
    expect(seen).not.toContain(LifecycleEvents.RelaunchedAfterCrash);
    expect(await markerCount(idb)).toBe(1); // still there: nothing was written either, and the dead page's record stays
    vi.stubGlobal('localStorage', journal); // a page that can judge it
    const judged: string[] = [];
    const judge = termination(idb, fakeWebLocks(), page(), 1000, {
      lifecycleEventsListener: (type: string) => judged.push(type),
    });
    await judge.launch();
    await vi.waitFor(() => expect(judge.recorded.puts).toHaveLength(1));
    expect(judged).toContain(LifecycleEvents.RelaunchedAfterCrash);
  });

  it('without Web Locks no record is written (nothing could ever recover or remove it)', async () => {
    const idb = new IDBFactory();
    const items = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      get length() {
        return items.size;
      },
      key: (n: number) => [...items.keys()][n] ?? null,
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
      removeItem: (k: string) => void items.delete(k),
    }); // a page with localStorage (the journal works) but no Web Locks
    vi.stubGlobal(
      'navigator',
      Object.create(globalThis.navigator, { locks: { value: undefined } }),
    ); // Node ships navigator.locks; a browser without Web Locks has none
    try {
      await launchTracked(
        'tok',
        baseOptions({ persist: true, indexedDB: idb, carrier: {}, window: page().win }),
      );
      await new Promise((r) => setTimeout(r, 100));
      expect(await markerCount(idb)).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a collector KILL verdict removes the record: a switched-off SDK leaves nothing to report', async () => {
    const idb = new IDBFactory();
    const transport = vi.fn<HttpTransport>(async (url: string) => {
      if (url.endsWith('/v2/sessions')) {
        return { status: 200, headers: {}, body: jsonBody({ access_token: 'access' }) };
      }
      return {
        status: 200,
        headers: {},
        body: jsonBody({ ok: false, error: { type: 'KillSdk', message: 'off', code: 99099 } }),
      } satisfies HttpResponse;
    });
    const client = await launchTracked(
      'tok',
      baseOptions({
        transport,
        persist: true,
        indexedDB: idb,
        locks: fakeWebLocks(),
        carrier: {},
        window: page().win,
        document: page().doc,
      }),
    );
    await vi.waitFor(async () => expect(await markerCount(idb)).toBeGreaterThanOrEqual(1));
    await client.logException(new Error('trips the kill verdict'));
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(0));
  });

  describe('RelaunchedAfterCrash', () => {
    const relaunched = async (visibility: 'visible' | 'hidden'): Promise<boolean> => {
      const idb = new IDBFactory();
      const p = page();
      await termination(idb, fakeWebLocks(), p).launch();
      await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
      if (visibility === 'hidden') p.hide();
      await new Promise((r) => setTimeout(r, 30));
      const seen: string[] = [];
      const recorded = recordingTransport();
      await launchTracked(
        'tok',
        baseOptions({
          transport: recorded.fn,
          persist: true,
          clock: recoveryClock,
          scheduler: noopScheduler,
          indexedDB: idb,
          locks: fakeWebLocks(),
          carrier: {},
          window: page().win,
          document: page().doc,
          lifecycleEventsListener: (type) => seen.push(type),
        }),
      );
      await new Promise((r) => setTimeout(r, 300));
      return seen.includes(LifecycleEvents.RelaunchedAfterCrash);
    };

    it('is told for a dead page session that was visible', async () => {
      expect(await relaunched('visible')).toBe(true);
    });

    it('is NOT told for one the vetting dropped (last seen hidden): judged BEFORE the evidence is counted', async () => {
      expect(await relaunched('hidden')).toBe(false);
    });
  });

  it('captureUrl:false keeps the page address out of the record', async () => {
    const idb = new IDBFactory();
    await launchTracked(
      'tok',
      baseOptions({
        persist: true,
        indexedDB: idb,
        locks: fakeWebLocks(),
        carrier: {},
        window: page().win,
        document: page().doc,
        captureUrl: false,
      }),
    );
    await vi.waitFor(async () => expect(await markerCount(idb)).toBe(1));
    const [entry] = await markerStoreFor(idb).loadAll();
    const text = new TextDecoder().decode(entry?.[1]);
    expect(text).toContain('exit_probable');
    expect(text).not.toContain('exit_route');
    expect(text).not.toContain('shop.test');
  });
});

// A failed launch past the point where the termination sentinel, the page-hide flush and the launch recovery are armed (#787).
describe('failed launch teardown (#787)', () => {
  const memLocalStorage = () => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, String(v)),
      removeItem: (k: string) => void m.delete(k),
      key: (i: number) => [...m.keys()][i] ?? null,
      get length() {
        return m.size;
      },
      clear: () => m.clear(),
    };
  };
  /** A carrier whose version slot refuses a defined client: setCarrierClient throws just before launch returns. */
  const refusingCarrier = () => {
    const slots = new Map<string, Record<string, unknown>>();
    const registry = new Proxy(Object.create(null) as Record<string, unknown>, {
      get(_t, key) {
        if (typeof key !== 'string') return undefined;
        let slot = slots.get(key);
        if (slot === undefined) {
          let client: unknown;
          slot = { version: key, interceptors: new Map() };
          Object.defineProperty(slot, 'client', {
            get: () => client,
            set: (v: unknown) => {
              if (v !== undefined) throw new Error('carrier refused');
              client = v;
            },
            enumerable: true,
          });
          slots.set(key, slot);
        }
        return slot;
      },
    });
    return { __BUGSEE__: registry };
  };
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const setup = (over: Partial<BugseeLaunchOptions> = {}) => {
    vi.stubGlobal('localStorage', memLocalStorage()); // the marker journal: the sentinel is armed
    const page = fakeWindow();
    const doc = fakeWindow();
    (doc.win as unknown as { visibilityState: string }).visibilityState = 'visible';
    const order: string[] = [];
    const held: string[] = [];
    const locks: LockManagerLike = {
      request(name, options, callback) {
        if (options.ifAvailable) return Promise.resolve(callback({ name }));
        held.push(name);
        void Promise.resolve(callback({ name })).then(() => order.push('release'));
        return new Promise<never>(() => {});
      },
    };
    let openQueue!: () => void;
    const ready = new Promise<void>((resolve) => {
      openQueue = () => {
        order.push('recovery-open');
        resolve();
      };
    });
    const map = new Map<string, Uint8Array>();
    const bundleStore = {
      put: (id: string, b: Uint8Array) => void map.set(id, b),
      list: () => [...map.keys()],
      read: (id: string) => map.get(id),
      remove: (id: string) => void map.delete(id),
      whenReady: ready, // recovery waits on it: stays pending until the test lets it go
    };
    const options = baseOptions({
      window: page.win as never,
      document: doc.win as unknown as Document,
      carrier: refusingCarrier(),
      persist: true,
      indexedDB: new IDBFactory(),
      locks,
      bundleStore: bundleStore as BundleStore,
      ...over,
    });
    return { page, order, held, openQueue, options };
  };

  it('tears down the sentinel and the page-hide flush, and releases the locks only after the recovery settled', async () => {
    const { page, order, held, openQueue, options } = setup();
    await expect(launch('tok', options)).rejects.toThrow('carrier refused');
    expect(page.count('pageshow')).toBe(0); // only the sentinel listens to it
    expect(page.count('pagehide')).toBe(0); // the page-hide flush is out as well
    await new Promise((r) => setTimeout(r, 40));
    expect(held.length).toBeGreaterThan(0);
    expect(order).toEqual([]); // the recovery is still pending: nothing is released under it
    openQueue();
    await vi.waitFor(() => {
      expect(order.filter((e) => e === 'release')).toHaveLength(held.length);
    });
    expect(order[0]).toBe('recovery-open');
  });

  it('a throw in the setup between the coexistence and the guarded build still releases the locks and keeps the launch error (#804)', async () => {
    const { order, held, options } = setup();
    // Read AFTER the instance lock was taken (the build's coexistence step) and before the failed-launch guard opens.
    const clock = {
      now: () => Date.now(),
      wallNow: (): number => {
        throw new Error('clock refused');
      },
    };
    const hostile = { ...options, clock } as unknown as BugseeLaunchOptions;
    await expect(launch('tok', hostile)).rejects.toThrow('clock refused');
    expect(held.length).toBeGreaterThan(0); // the lock really was taken before the throw
    await vi.waitFor(() => {
      expect(order.filter((e) => e === 'release')).toHaveLength(held.length);
    });
  });

  it('a throw before the guarded build also ends the deferred permissions probe (#804)', async () => {
    const query = vi.fn(async () => ({ state: 'denied' }));
    vi.stubGlobal('navigator', { userAgent: 'test', permissions: { query } });
    vi.stubGlobal('screen', { width: 100, height: 200 });
    const idle: Array<() => void> = [];
    const page = fakeWindow();
    const win = Object.create(page.win as object, {
      requestIdleCallback: { value: (cb: () => void) => idle.push(cb) },
    });
    const clock = {
      now: () => Date.now(),
      wallNow: (): number => {
        throw new Error('clock refused');
      },
    };
    await expect(
      launch(
        'tok',
        baseOptions({
          systemProbe: undefined,
          window: win,
          capturePermissions: true,
          clock,
        } as unknown as Partial<BugseeLaunchOptions>),
      ),
    ).rejects.toThrow('clock refused');
    expect(idle).toHaveLength(1); // the probe really was armed before the throw
    idle[0]?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(query).not.toHaveBeenCalled();
  });

  it('a teardown step that throws (the profiler stop) neither skips the lock release nor replaces the launch error', async () => {
    class ThrowingProfiler {
      stop = (): Promise<never> => {
        throw new Error('profiler stop refused');
      };
    }
    vi.stubGlobal('Profiler', ThrowingProfiler);
    const onError = vi.fn();
    const { order, held, openQueue, options } = setup({ profiling: true, onError });
    await expect(launch('tok', options)).rejects.toThrow('carrier refused');
    expect(onError.mock.calls.some(([e]) => (e as Error).message === 'profiler stop refused')).toBe(
      true,
    ); // told to onError, not swallowed
    openQueue();
    await vi.waitFor(() => {
      expect(order.filter((e) => e === 'release')).toHaveLength(held.length);
    });
    expect(held.length).toBeGreaterThan(0);
  });

  it('a throwing flip-watch disconnect neither replaces the launch error nor skips the release', async () => {
    let disconnects = 0;
    vi.stubGlobal(
      'MutationObserver',
      class {
        observe() {}
        takeRecords() {
          return [];
        }
        disconnect() {
          disconnects += 1;
          throw new Error('disconnect refused');
        }
      },
    );
    const onError = vi.fn();
    const { order, held, openQueue, options } = setup({ captureInteractions: false, onError });
    await expect(launch('tok', options)).rejects.toThrow('carrier refused');
    expect(disconnects).toBe(1); // released once, and its disconnect threw
    expect(onError.mock.calls.some(([e]) => (e as Error).message === 'disconnect refused')).toBe(
      true,
    );
    openQueue();
    await vi.waitFor(() => {
      expect(order.filter((e) => e === 'release')).toHaveLength(held.length);
    });
    expect(held.length).toBeGreaterThan(0);
  });

  it('a capture store whose flush rejects does not skip the recovery wait before the release', async () => {
    const idb = new IDBFactory();
    const order: string[] = [];
    let gateOpen: () => void = () => {};
    const gate = new Promise<void>((r) => {
      gateOpen = r;
    });
    let probes = 0;
    let phase: 'sibling' | 'failing' = 'sibling';
    const locks: LockManagerLike = {
      request(name, options, callback) {
        if (options.ifAvailable) {
          if (phase === 'sibling') return Promise.resolve(callback(null));
          probes += 1; // the dead-sibling scan probing a lock: parked until the test opens the gate
          return gate.then(() => callback(null));
        }
        if (phase === 'failing') {
          void Promise.resolve(callback({ name })).then(() => order.push('release'));
        } else {
          void callback({ name });
        }
        return new Promise<never>(() => {});
      },
    };
    const openDb = (name: string) =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const r = idb.open(name);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    // 1) a sibling instance on the same database that stays alive and leaves a bundle queued (its upload fails).
    const sibling = await launch(
      'tok',
      baseOptions({
        window: fakeWindow().win as never,
        transport: async () => ({ status: 503, headers: {}, body: new Uint8Array() }),
        captureNetwork: false,
        persist: true,
        indexedDB: idb,
        locks,
      }),
    );
    void sibling.logException(new Error('left queued')).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 300));
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__; // the failing launch is a different page: its own carrier slot
    let siblingId = '';
    let dbName = '';
    for (const d of await idb.databases()) {
      const db = await openDb(d.name as string);
      if (db.objectStoreNames.contains('bundles')) dbName = d.name as string;
      if (db.objectStoreNames.contains('markers')) {
        const keys = await new Promise<unknown[]>((resolve) => {
          const r = db.transaction('markers').objectStore('markers').getAllKeys();
          r.onsuccess = () => resolve(r.result as unknown[]);
        });
        if (keys.length > 0) siblingId = String(keys[0]).split('/')[0] as string;
      }
      db.close();
    }
    expect(siblingId).not.toBe('');
    expect(dbName).not.toBe('');
    // A staged bundle under the sibling's id: the failing launch finds the sibling and probes its lock.
    const db = await openDb(dbName);
    const bundles = db.transaction('bundles', 'readwrite').objectStore('bundles');
    await new Promise<void>((resolve, reject) => {
      const r =
        bundles.keyPath === null
          ? bundles.put(new Uint8Array([1]), `${siblingId}/planted`)
          : bundles.put({ key: `${siblingId}/planted`, value: new Uint8Array([1]) });
      r.onsuccess = () => resolve();
      r.onerror = () => reject(r.error);
    });
    db.close();
    phase = 'failing';
    // 2) the failing launch: a store whose flush rejects, default IndexedDB stores (the lock is taken), a throw past the recovery start.
    const onError = vi.fn();
    const store = Object.assign(memStore(), {
      flush: () => {
        order.push('flush');
        return Promise.reject(new Error('flush failed'));
      },
    });
    await expect(
      launch(
        'tok',
        baseOptions({
          window: fakeWindow().win as never,
          captureNetwork: false,
          persist: true,
          indexedDB: idb,
          locks,
          captureStore: store,
          carrier: refusingCarrier(),
          onError,
        }),
      ),
    ).rejects.toThrow('carrier refused');
    await vi.waitFor(() => {
      expect(order).toContain('flush');
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(onError.mock.calls.some(([e]) => (e as Error).message === 'flush failed')).toBe(true); // told, not swallowed
    expect(probes).toBeGreaterThan(0); // the recovery is really pending on the sibling probe
    expect(order).not.toContain('release'); // a rejected flush must not let the release overtake it
    gateOpen();
    await vi.waitFor(() => {
      expect(order).toContain('release');
    });
    void sibling.stop(1); // its queued upload retries on a 503: nothing here waits for it
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
  });
});
