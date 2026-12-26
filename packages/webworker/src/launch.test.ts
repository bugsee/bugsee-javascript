import { version as packageVersion } from '../package.json' with { type: 'json' };
import 'fake-indexeddb/auto'; // polyfills indexedDB/IDBKeyRange for the persist (Service Worker) path
import { createWindowErrorProvider, type WindowEvents } from '@bugsee/browser';
import {
  type AsyncBlobStore,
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
  observeWorkerSessions,
} from '@bugsee/browser-utils';
import { createConsoleInterceptor } from '@bugsee/capture';
import {
  type BundleStore,
  BundleStoreToken,
  contributeServiceManifest,
  createCaptureExporter,
  createMemoryCaptureStore,
  createReportingRequest,
  createSystemClock,
  getCarrier,
  getOrCreateInterceptor,
  type HttpRequestOptions,
  type HttpResponse,
  type HttpTransport,
  isUserFrame,
  LifecycleEvents,
  parseV8Stack,
  ReportMarkerStoreToken,
  type Scheduler,
  type StoredEntry,
  serializeBundle,
} from '@bugsee/core';
import { Severity } from '@bugsee/protocol';
import { JSONStringify, strFromU8, unzipSync } from '@bugsee/util';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type BugseeWorkerLaunchOptions, launch } from './launch';
import { relaunch } from './relaunch';

// A passthrough spy, so the wiring of the opaque-error attribution's network source is observable.
vi.mock('@bugsee/browser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bugsee/browser')>();
  return { ...actual, createWindowErrorProvider: vi.fn(actual.createWindowErrorProvider) };
});

// A fresh IndexedDB per test so the persist path is isolated.
beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));

const memStore = () => createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });

// A memory BundleStore (the durable queue's backing store) that records put/remove for assertions.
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

const pendingBundle = (summary: string, reportId?: string): Uint8Array =>
  serializeBundle({
    request: {
      type: 'crash',
      summary,
      severity: Severity.Blocker,
      source: { type: 'crash', mechanism: 'uncaught' },
      created_on: '2026-06-29T00:00:00Z',
      environment: {
        platform: { type: 'web-worker', version: '1' },
        runtime: { type: 'web-worker', version: '' },
        sdk: { version: '0', type: 'javascript' },
      },
    },
    body: new Uint8Array([0x50, 0x4b, 1]),
    fileName: 'recovered.zip',
    // The incident this staged blob IS — what recovery reconciles against a still-pending report marker.
    ...(reportId !== undefined ? { reportId } : {}),
  });

const jsonBody = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));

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

const inertScheduler: Scheduler = {
  setInterval: () => 0 as unknown as ReturnType<Scheduler['setInterval']>,
  clearInterval: () => {},
};

// An in-memory Web Locks fake (node has no navigator.locks). Two sets, faithful to real `ifAvailable`
// semantics: `heldForever` = a LIVE instance's holdSelf lock; `inUse` = momentarily held during a
// recoverIfDead callback. A name in neither is "dead" (acquirable). `null` is yielded for a held/busy lock.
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

// A fake worker scope: records error/unhandledrejection listeners + dispatches synthetic events.
function fakeScope() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const scope: WindowEvents = {
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
  };
  return {
    scope,
    emit: (type: string, event: unknown) => {
      for (const l of listeners.get(type) ?? []) l(event as Event);
    },
    count: (type: string) => listeners.get(type)?.size ?? 0,
  };
}

const clients: ReturnType<typeof launch>[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

const track = (token: string, options: BugseeWorkerLaunchOptions) => {
  const client = launch(token, options);
  clients.push(client);
  return client;
};

const baseOptions = (over: Partial<BugseeWorkerLaunchOptions> = {}): BugseeWorkerLaunchOptions => ({
  transport: uploadTransport(),
  scheduler: inertScheduler,
  captureNetwork: false, // don't patch the real fetch global in unit tests
  globalScope: fakeScope().scope, // a benign scope so detection wiring doesn't read a real `self`
  ...over,
});

const findPut = (transport: ReturnType<typeof uploadTransport>) =>
  transport.mock.calls.find(([url]) => url === 'https://s3.test/put');

// The /v2/issues request body (request.json) — a JSON STRING (createIssue uses JSON.stringify).
const issueJson = (transport: ReturnType<typeof uploadTransport>) => {
  const call = transport.mock.calls.find(([url]) => url.endsWith('/v2/issues'));
  return JSON.parse((call?.[1] as HttpRequestOptions).body as string) as {
    summary?: string;
    environment: {
      platform: { type: string; version: string };
      runtime: { type: string; version: string };
      browser?: { type: string; version: string };
      app?: { package_id: string; version: string; build: string };
    };
  };
};

// --- capture recovery (#165): seed a sibling instance's prior crash into the shared IDB -------------------
const recoveryClock = { wallNow: () => 1000, monotonicNow: () => 0 }; // launch generation 1000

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

const logRecord = (data: unknown): StoredEntry => ({
  type: 'log',
  timestamp: 1,
  serialized: JSON.stringify({ timestamp: 1, data }),
});

const siblingGenerations = async (idb: IDBFactory, instanceId: string): Promise<Set<number>> => {
  const metas = await captureStoreFor(idb).readPrefix(`${instanceId}/m/`);
  return new Set(
    metas.map(([key]) => {
      const inner = key.slice(instanceId.length + 1); // `m/<gen>/<chunk>`
      return Number(inner.slice(2, inner.indexOf('/', 2)));
    }),
  );
};
const siblingMarkers = (idb: IDBFactory, instanceId: string): Promise<string[]> =>
  markerStoreFor(idb)
    .loadAll()
    .then((es) => es.map(([k]) => k).filter((k) => k.startsWith(`${instanceId}/`)));

// Seed a SIBLING instance's prior crash (a closed capture chunk + optionally a pending marker) under its own
// `"<instanceId>/"` prefix — exactly how that instance's own launch would have written it.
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

// #749: a worker has no setImmediate, so its report assembly was one long task. The default scheduler now takes a MESSAGE turn
// (a message, not a timer by choice: a hidden page's workers can be throttled, and a timer cannot be relied on to deliver a slice's continuation).
describe('report assembly pacing (#749)', () => {
  const slowClock = () => {
    let now = 0;
    return { wallNow: () => 1000, monotonicNow: () => (now += 20) }; // every reading is a whole slice
  };
  const countChannels = () => {
    const Real = globalThis.MessageChannel;
    const made = { count: 0 };
    vi.stubGlobal(
      'MessageChannel',
      class extends Real {
        constructor() {
          super();
          made.count += 1;
        }
      },
    );
    return made;
  };
  const lines = (n: number) => {
    for (let i = 0; i < n; i += 1) console.log(`pace-line ${i}`);
  };

  it('takes message turns between slices by default, and the report still carries every line', async () => {
    const made = countChannels();
    const transport = uploadTransport();
    const { scheduler: _inert, ...rest } = baseOptions({ transport, clock: slowClock() });
    const client = track('tok', rest);
    lines(6);
    const before = made.count;
    await client.logException(new Error('paced'));
    await client.flush();
    expect(made.count - before).toBeGreaterThan(1); // the hold's one turn, then the slices'
    const put = findPut(transport);
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    const text = strFromU8(files['logs.json'] as Uint8Array);
    for (let i = 0; i < 6; i += 1) expect(text).toContain(`pace-line ${i}`);
  });

  it("an injected scheduler is the application's: its (absent) yield is honoured, no turns taken", async () => {
    const made = countChannels();
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport, clock: slowClock() }));
    lines(6);
    const before = made.count;
    await client.logException(new Error('unpaced'));
    await client.flush();
    expect(made.count - before).toBe(1); // only the one-task hold of a logged report (#336)
  });
});

describe('launch — capture recovery (persist the rolling buffer)', () => {
  it('sends no user-agent header: a script-set one forces a CORS preflight the collector does not allow', async () => {
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport }));
    await client.logException(new Error('boom'));

    const session = transport.mock.calls.find(([url]) => url.endsWith('/v2/sessions'));
    const headers = (session?.[1] as HttpRequestOptions).headers as Record<string, string>;
    expect(headers['x-app-token']).toBe('tok');
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain('user-agent');
  });

  // #336: a logged report waits one task before assembly (the crash of the same task may upgrade it). The task NEVER comes here
  // (a MessageChannel that delivers nothing), so only the flush that ends every hold can send it.
  it('a logged report waits for the next task, and a flush sends it (the one-task hold, #336)', async () => {
    const posted: string[] = [];
    vi.stubGlobal(
      'MessageChannel',
      class {
        port1 = { onmessage: null, close: () => {} };
        port2 = { postMessage: () => posted.push('posted'), close: () => {} };
      },
    );
    try {
      const transport = uploadTransport();
      const client = track('tok', baseOptions({ transport }));
      const pending = client.logException(new Error('held-worker'));
      await vi.waitFor(() => expect(posted).toEqual(['posted']));
      expect(findPut(transport)).toBeUndefined();
      await client.flush();
      expect(await pending).toEqual({ ok: true });
      await vi.waitFor(() => expect(findPut(transport)).toBeDefined());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    [
      'JavaScriptCore (Safari worker, recorded from jsc)',
      'applicationCode@https://app.example.com/main.js:12:30\nglobal code@https://app.example.com/main.js:20:11',
    ],
    [
      'SpiderMonkey (Firefox worker)',
      'applicationCode@https://app.example.com/main.js:12:30\nasync*go@https://app.example.com/main.js:20:11',
    ],
  ])('crash.json frames are parsed from a %s stack, not left empty', async (_engine, stack) => {
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport }));
    const error = new Error('non-v8-stack');
    error.stack = stack;
    await client.logException(error);
    await vi.waitFor(() => expect(findPut(transport)).toBeDefined());
    const files = unzipSync((findPut(transport)?.[1] as HttpRequestOptions).body as Uint8Array);
    const crash = JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as {
      exception: { frames: { data: { member: string } }[] };
    };
    expect(crash.exception.frames[0]?.data.member).toBe('applicationCode');
    expect(crash.exception.frames).toHaveLength(2);
  });

  it('names the failed module in the crash frames of a logException of a failed dynamic import', async () => {
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport }));
    // Chrome ships only the header line as the stack: no frames.
    const message =
      'Failed to fetch dynamically imported module: https://app.example.com/chunk-ABC123.js';
    const error = new TypeError(message);
    error.stack = `TypeError: ${message}`;
    await client.logException(error);
    await vi.waitFor(() => expect(findPut(transport)).toBeDefined());
    const files = unzipSync((findPut(transport)?.[1] as HttpRequestOptions).body as Uint8Array);
    const crash = JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as {
      exception: { frames: { trace: string }[] };
    };
    expect(crash.exception.frames).toHaveLength(1);
    expect(crash.exception.frames[0]?.trace).toContain('chunk-ABC123.js');
  });

  it('persist ON (service-worker) registers the report-marker store', () => {
    const client = track(
      'tok',
      baseOptions({ platformType: 'service-worker', clock: recoveryClock }),
    );
    expect(client.getService(ReportMarkerStoreToken)).toBeDefined();
  });

  it('a web-worker (persist OFF) registers no marker store', () => {
    const client = track('tok', baseOptions()); // default web-worker
    expect(() => client.getService(ReportMarkerStoreToken)).toThrow();
  });

  it('a captureStore override disables durable capture (no marker store)', () => {
    const client = track(
      'tok',
      baseOptions({ platformType: 'service-worker', captureStore: memStore() }),
    );
    expect(() => client.getService(ReportMarkerStoreToken)).toThrow();
  });

  it('recover:false persists the buffer + bundle queue but records no markers', () => {
    const client = track(
      'tok',
      baseOptions({ platformType: 'service-worker', recover: false, clock: recoveryClock }),
    );
    expect(() => client.getService(ReportMarkerStoreToken)).toThrow(); // no marker store...
    expect(client.getService(BundleStoreToken)).toBeDefined(); // ...but the durable bundle store still wired
  });

  it('reportDefaultBugPriority applies to client.upload() in a worker too', async () => {
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport, reportDefaultBugPriority: 'critical' }));
    await client.upload({ summary: 'bug' });
    expect((issueJson(transport) as unknown as { severity: number }).severity).toBe(4);
    await client.upload({ summary: 'explicit', severity: 'medium' });
    const calls = transport.mock.calls.filter(([url]) => url.endsWith('/v2/issues'));
    expect(JSON.parse((calls[1]?.[1] as HttpRequestOptions).body as string).severity).toBe(2);
  });

  it('a memory-only (web-worker) launch records NO markers and reports no internal error', async () => {
    // The marker hook is handed to the core client only when there IS a marker store. Handing it over
    // unconditionally gives core `{ store: undefined }`, which it treats as present and then fails on at
    // every single report — swallowed into onError, so the only visible symptom is an internal error per
    // incident. A clean memory-only launch must produce none.
    const onError = vi.fn();
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport, onError })); // default web-worker → no markers
    await client.logException(new Error('memory-only incident'));
    await client.flush();
    expect(JSON.stringify(issueJson(transport))).toContain('memory-only incident'); // delivered…
    expect(onError).not.toHaveBeenCalled(); // …with nothing failing behind the scenes
  });

  it('persists the rolling capture buffer under a per-instance prefix in the per-token capture db', async () => {
    const idb = new IDBFactory();
    const tick: Array<() => void> = [];
    const scheduler: Scheduler = {
      setInterval: (cb: () => void) => {
        tick.push(cb);
        return 'h';
      },
      clearInterval: () => {},
    };
    track(
      'tok',
      baseOptions({
        platformType: 'service-worker',
        scheduler,
        indexedDB: idb,
        clock: recoveryClock,
        transport: uploadTransport(),
      }),
    );
    console.log('persist-me'); // a captured log → written to the durable chunk store as captured
    await new Promise((r) => setTimeout(r, 0));
    for (const cb of tick) cb(); // a tick closes the part (rewrites its durable meta)
    await vi.waitFor(async () => {
      const keys = await captureStoreFor(idb).keys('');
      expect(keys.length).toBeGreaterThan(0); // a plain memory store would persist nothing here
      expect(keys.every((k) => /^[0-9a-f]{32}\//.test(k))).toBe(true); // every key under an <instanceId>/ prefix
    });
  });

  it('persists the rolling capture buffer in the bugsee Storage Bucket when the worker has one', async () => {
    const bucketIdb = new IDBFactory();
    const open = vi.fn(() => Promise.resolve({ indexedDB: bucketIdb }));
    const tick: Array<() => void> = [];
    const scheduler: Scheduler = {
      setInterval: (cb: () => void) => {
        tick.push(cb);
        return 'h';
      },
      clearInterval: () => {},
    };
    track(
      'tok',
      baseOptions({
        platformType: 'service-worker',
        scheduler,
        storageBuckets: { open },
        clock: recoveryClock,
        transport: uploadTransport(),
      }),
    );
    console.log('persist-me-in-the-bucket');
    await new Promise((r) => setTimeout(r, 0));
    for (const cb of tick) cb();
    await vi.waitFor(async () => {
      expect((await captureStoreFor(bucketIdb).keys('')).length).toBeGreaterThan(0);
    });
    expect(open).toHaveBeenCalledWith('bugsee', expect.anything());
  });

  it('writes a recovery marker for a live incident through the launch wiring', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const client = track(
      'tok',
      baseOptions({ platformType: 'service-worker', clock: recoveryClock }),
    );
    const putSpy = vi.spyOn(client.getService(ReportMarkerStoreToken), 'put');
    await client.logException(new Error('live boom'));
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy.mock.calls[0]?.[0]?.generation).toBe(1000); // this launch's capture generation
    expect(putSpy.mock.calls[0]?.[0]?.request.report.summary).toBe('live boom');
  });

  it('recovers a DEAD sibling incident (rebuild + upload from its preserved chunks) + sweeps its marker', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, true); // a crashed activation's pending incident
    const transport = uploadTransport();
    track(
      'tok',
      baseOptions({
        transport,
        platformType: 'service-worker',
        clock: recoveryClock,
        indexedDB: idb,
        locks: fakeWebLocks(),
        onError: vi.fn(),
      }),
    );
    await vi.waitFor(() => expect(findPut(transport)).toBeDefined());
    const files = unzipSync((findPut(transport)?.[1] as HttpRequestOptions).body as Uint8Array);
    expect(JSON.parse(strFromU8(files['logs.json'] as Uint8Array))).toEqual([{ m: 'pre-crash' }]);
    await vi.waitFor(async () => expect(await siblingMarkers(idb, 'deadsib')).toEqual([])); // marker swept
  });

  // Recovery double-upload: the worker gets the SAME reconciliation as the browser tier (one
  // implementation, in `browser-utils`'s `Coexistence`): a sibling killed between the durable stage and the
  // upload settling leaves BOTH a staged bundle and its incident's marker, and that must be ONE upload.
  it('uploads an incident exactly ONCE when a dead sibling left both its staged bundle and its marker', async () => {
    const idb = new IDBFactory();
    const shared = createIdbBlobStore({
      databaseName: coexistenceDatabaseName('tok'),
      indexedDB: idb,
    });
    await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, true); // marker + chunks for inc-deadsib
    await shared.put('deadsib/staged', pendingBundle('inc-deadsib (staged)', 'inc-deadsib'));

    const transport = uploadTransport();
    track(
      'tok',
      baseOptions({
        transport,
        platformType: 'service-worker',
        clock: recoveryClock,
        indexedDB: idb,
        locks: fakeWebLocks(),
        onError: vi.fn(),
      }),
    );

    await vi.waitFor(() => expect(findPut(transport)).toBeDefined());
    await new Promise((r) => setTimeout(r, 20)); // give an (erroneous) second delivery a chance to land
    expect(transport.mock.calls.filter(([url]) => url === 'https://s3.test/put')).toHaveLength(1);
    expect(issueJson(transport).summary).toBe('inc-deadsib (staged)'); // the staged artifact, not a rebuild
    await vi.waitFor(async () => expect(await siblingMarkers(idb, 'deadsib')).toEqual([]));
    await vi.waitFor(async () =>
      expect((await shared.loadAll()).some(([k]) => k === 'deadsib/staged')).toBe(false),
    );
  });

  // An explicit `bundleStore` BYPASSES coexistence: it is the integrator's own store, stable across
  // activations, so it holds the previous one's staged bundle while that incident's marker still sits in the
  // dead activation's IndexedDB namespace. Replaying it blind and then rebuilding from the marker uploaded
  // the incident twice, with differing payloads.
  it('uploads an incident ONCE when an injected bundle store holds the blob a dead sibling’s marker covers', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, true); // marker inc-deadsib + chunks
    const { store, map } = bundleMemStore();
    map.set('staged', pendingBundle('inc-deadsib (staged)', 'inc-deadsib'));

    const transport = uploadTransport();
    track(
      'tok',
      baseOptions({
        transport,
        platformType: 'service-worker',
        bundleStore: store,
        clock: recoveryClock,
        indexedDB: idb,
        locks: fakeWebLocks(),
      }),
    );

    await vi.waitFor(() => expect(map.size).toBe(0)); // the staged blob was delivered and freed
    await new Promise((r) => setTimeout(r, 20)); // let a second (wrong) upload land if it is going to
    expect(transport.mock.calls.filter(([url]) => url === 'https://s3.test/put')).toHaveLength(1);
    expect(issueJson(transport).summary).toBe('inc-deadsib (staged)'); // the staged artifact, not a rebuild
    await vi.waitFor(async () => expect(await siblingMarkers(idb, 'deadsib')).toEqual([])); // retired
  });

  // The SAME wiring under a RETRYABLE failure — the only condition under which routing a recovered
  // blob back through the durable queue is visible. `pipeline: baseUploadPipeline` →
  // `pipeline: durable ?? baseUploadPipeline` survived every suite across several review passes because every
  // platform test used an accepting transport: the second copy the durable queue stages on the way IN is
  // removed the instant the upload succeeds, so the duplicate never outlives the pass. On a 503 it does —
  // and the next activation uploads that incident twice, from two blobs, with differing payloads.
  it('re-stages NOTHING in the injected store when a recovered blob’s upload fails retryably', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, true); // marker inc-deadsib + chunks
    const { store, map, puts } = bundleMemStore();
    map.set('staged', pendingBundle('inc-deadsib (staged)', 'inc-deadsib'));
    // 503 on the session call: RETRYABLE, so the attempt never settles — the blob is kept, which is
    // exactly when a re-staged second copy would survive to the next activation.
    const transport = vi.fn<HttpTransport>(async (url: string) => ({
      status: url.endsWith('/v2/sessions') ? 503 : 200,
      headers: {},
      body: new Uint8Array(),
    }));

    const client = track(
      'tok',
      baseOptions({
        transport,
        platformType: 'service-worker',
        bundleStore: store,
        clock: recoveryClock,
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
    // A repeat stop answers for the REAL drain, which is the retry backoff described above: the shared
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

    const transport = uploadTransport();
    track(
      'tok',
      baseOptions({
        transport,
        platformType: 'service-worker',
        bundleStore: store,
        clock: recoveryClock,
        indexedDB: idb,
        locks: fakeWebLocks(),
      }),
    );

    await vi.waitFor(() => expect(map.size).toBe(0));
    await new Promise((r) => setTimeout(r, 20)); // let a third (wrong) upload land if it is going to
    expect(transport.mock.calls.filter(([url]) => url === 'https://s3.test/put')).toHaveLength(2);
  });

  // The reconciliation reads the injected store through the SAME sync BundleStore contract the worker's own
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

    const transport = uploadTransport();
    track(
      'tok',
      baseOptions({
        transport,
        platformType: 'service-worker',
        bundleStore: createPersistentBundleStore(blob),
        clock: recoveryClock,
        indexedDB: idb,
        locks: fakeWebLocks(),
      }),
    );

    await vi.waitFor(() => expect(findPut(transport)).toBeDefined(), { timeout: 2000 });
    await new Promise((r) => setTimeout(r, 40));
    expect(transport.mock.calls.filter(([url]) => url === 'https://s3.test/put')).toHaveLength(1);
    expect(issueJson(transport).summary).toBe('inc-deadsib (staged)'); // the staged artifact, not a rebuild
  });

  // The other half of the same wiring: the unfiltered pass that follows the scan must still take the blobs
  // NO dead sibling's markers claimed, or an injected store would stop being recovered at all.
  it('still replays an injected store’s unclaimed blob after the dead-sibling scan', async () => {
    const idb = new IDBFactory();
    const { store, map } = bundleMemStore();
    map.set('orphan', pendingBundle('nobody-claims-me', 'inc-other'));

    const transport = uploadTransport();
    track(
      'tok',
      baseOptions({
        transport,
        platformType: 'service-worker',
        bundleStore: store,
        clock: recoveryClock,
        indexedDB: idb,
        locks: fakeWebLocks(),
      }),
    );

    await vi.waitFor(() => expect(map.size).toBe(0));
    expect(issueJson(transport).summary).toBe('nobody-claims-me');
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
  // could have worked. Before that change, the test failed on the mutation only incidentally, through the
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

  // The case the previous fix's set-emptiness key silently DELETED.
  it('delivers BOTH a marker-only incident and a staged bundle belonging to another incident', async () => {
    const idb = new IDBFactory();
    const shared = createIdbBlobStore({
      databaseName: coexistenceDatabaseName('tok'),
      indexedDB: idb,
    });
    await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, true); // marker for inc-deadsib
    await shared.put('deadsib/other', pendingBundle('a DIFFERENT incident', 'inc-other'));

    const transport = uploadTransport();
    track(
      'tok',
      baseOptions({
        transport,
        platformType: 'service-worker',
        clock: recoveryClock,
        indexedDB: idb,
        locks: fakeWebLocks(),
        onError: vi.fn(),
      }),
    );

    await vi.waitFor(() =>
      expect(transport.mock.calls.filter(([url]) => url === 'https://s3.test/put')).toHaveLength(2),
    ); // both incidents, never one
    await vi.waitFor(async () => expect(await shared.loadAll()).toEqual([]));
    await vi.waitFor(async () => expect(await siblingMarkers(idb, 'deadsib')).toEqual([]));
  });

  it('recovers a DEAD sibling incident but NEVER touches a LIVE one', async () => {
    const idb = new IDBFactory();
    const locks = fakeWebLocks();
    createWebLockLiveness(locks).holdSelf(instanceLockName('tok', 'livesib')); // a still-open tab holds its lock
    await seedSibling(idb, 'deadsib', 500, { m: 'dead-crash' }, true);
    await seedSibling(idb, 'livesib', 700, { m: 'live-buffer' }, true);
    const transport = uploadTransport();
    track(
      'tok',
      baseOptions({
        transport,
        platformType: 'service-worker',
        clock: recoveryClock,
        indexedDB: idb,
        locks,
        onError: vi.fn(),
      }),
    );
    await vi.waitFor(() => expect(findPut(transport)).toBeDefined());
    // ONLY the dead sibling is rebuilt + delivered; its marker is swept.
    const files = unzipSync((findPut(transport)?.[1] as HttpRequestOptions).body as Uint8Array);
    expect(JSON.parse(strFromU8(files['logs.json'] as Uint8Array))).toEqual([{ m: 'dead-crash' }]);
    await vi.waitFor(async () => expect(await siblingMarkers(idb, 'deadsib')).toEqual([]));
    // The LIVE sibling's marker + capture generation are completely untouched (the multi-tab sweep guarantee).
    expect(await siblingMarkers(idb, 'livesib')).toEqual(['livesib/inc-livesib']);
    expect((await siblingGenerations(idb, 'livesib')).has(700)).toBe(true);
    expect(transport.mock.calls.filter(([url]) => url === 'https://s3.test/put')).toHaveLength(1);
  });

  it("recovers a dead sibling's incident WHATEVER generation it recorded under (the -1 sentinel)", async () => {
    // `currentGeneration: -1` means "no generation in this sibling's data is the live one, so every one
    // of them is eligible" — a marker whose generation equals `currentGeneration` is SKIPPED
    // (packages/core/src/capture-recovery.ts:51). Passing anything a real generation could equal (a
    // wall-clock ms, or a small counter after an injected clock) silently drops that sibling's incident.
    // The value below is arbitrary on purpose: recovery must not depend on it.
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 1, { m: 'gen-one-crash' }, true);
    const transport = uploadTransport();
    track(
      'tok',
      baseOptions({
        transport,
        platformType: 'service-worker',
        clock: recoveryClock,
        indexedDB: idb,
        locks: fakeWebLocks(),
        onError: vi.fn(),
      }),
    );
    await vi.waitFor(() => expect(findPut(transport)).toBeDefined());
    const files = unzipSync((findPut(transport)?.[1] as HttpRequestOptions).body as Uint8Array);
    expect(JSON.parse(strFromU8(files['logs.json'] as Uint8Array))).toEqual([
      { m: 'gen-one-crash' },
    ]);
  });

  it('bounds the DURABLE (IndexedDB) rolling buffer too, not just the in-memory one', async () => {
    // The persist path builds a different store (createIdbChunkCaptureStore) and got its own copy of the
    // bounds argument; replacing that whole argument object with `{}` — an unbounded Service Worker
    // buffer growing in IndexedDB until the origin quota kills it — passed every other test here.
    const idb = new IDBFactory();
    const transport = uploadTransport();
    const ticks: Array<() => void> = [];
    const scheduler: Scheduler = {
      setInterval: (cb: () => void) => {
        ticks.push(cb);
        return 'h' as unknown as ReturnType<Scheduler['setInterval']>;
      },
      clearInterval: () => {},
    };
    const client = track(
      'tok',
      baseOptions({
        transport,
        scheduler,
        indexedDB: idb,
        platformType: 'service-worker',
        clock: recoveryClock,
        maxDataSize: 0.0001, // ≈ 104 bytes
      }),
    );
    console.log(`OLDEST-DURABLE${'x'.repeat(400)}`);
    await new Promise((r) => setTimeout(r, 0));
    for (const cb of ticks) {
      cb(); // close the part holding it
    }
    console.log(`NEWEST-DURABLE${'x'.repeat(400)}`);
    await new Promise((r) => setTimeout(r, 0));
    await client.logException(new Error('durable bounds probe'));
    await client.flush();
    await vi.waitFor(() => expect(findPut(transport)).toBeDefined());
    const files = unzipSync((findPut(transport)?.[1] as HttpRequestOptions).body as Uint8Array);
    const logs = strFromU8(files['logs.json'] as Uint8Array);
    expect(logs).toContain('NEWEST-DURABLE');
    expect(logs).not.toContain('OLDEST-DURABLE'); // evicted by the byte ceiling
  });

  it('sweeps a DEAD sibling with capture but NO incident, uploading nothing', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 500, { m: 'orphan' }, false); // chunks, but NO marker
    const transport = uploadTransport();
    // No onError here → also covers the recovery path's onError-absent branch.
    track(
      'tok',
      baseOptions({
        transport,
        platformType: 'service-worker',
        clock: recoveryClock,
        indexedDB: idb,
        locks: fakeWebLocks(),
      }),
    );
    await vi.waitFor(async () =>
      expect((await siblingGenerations(idb, 'deadsib')).has(500)).toBe(false),
    ); // capture generation swept
    expect(findPut(transport)).toBeUndefined(); // no incident → nothing uploaded
  });
});

describe('launch (webworker)', () => {
  it('uploads a bundle on logException through the full worker path (session→issue→PUT)', async () => {
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport }));
    await client.logException(new Error('worker boom'));
    await client.flush();
    expect(JSON.stringify(issueJson(transport))).toContain('worker boom');
    const put = findPut(transport);
    expect(put).toBeDefined();
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    expect(Object.keys(files).length).toBeGreaterThan(0);
  });

  it('reports the web-worker runtime type by default', async () => {
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport }));
    await client.logException(new Error('x'));
    await client.flush();
    expect(issueJson(transport).environment.runtime.type).toBe('web-worker');
  });

  it('honors an overridden platformType (service-worker)', async () => {
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport, platformType: 'service-worker' }));
    await client.logException(new Error('x'));
    await client.flush();
    expect(issueJson(transport).environment.runtime.type).toBe('service-worker');
  });

  it('threads the system probe (userAgent) into the environment', async () => {
    const transport = uploadTransport();
    const client = track(
      'tok',
      baseOptions({
        transport,
        systemProbe: {
          userAgent: () =>
            'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
          uaDataPlatform: () => undefined,
          locale: () => 'en-GB',
          utcOffsetMinutes: () => 0,
          deviceMemoryBytes: () => undefined,
          cpuCount: () => undefined,
        },
      }),
    );
    await client.logException(new Error('x'));
    await client.flush();
    // The injected agent has to reach the envelope, and it now does so DERIVED rather than verbatim —
    // asserting on the OS and the browser proves the probe was threaded AND that the parse ran on it.
    const env = issueJson(transport).environment;
    expect(env.platform.type).toBe('linux');
    expect(env.browser).toEqual({ type: 'Chrome', version: '119.0.0.0' });
  });

  it('tags every SDK request with x-bugsee-internal', async () => {
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport }));
    await client.logException(new Error('x'));
    await client.flush();
    expect((findPut(transport)?.[1] as HttpRequestOptions).headers?.['x-bugsee-internal']).toBe(
      '1',
    );
  });

  it('captures console output as log entries', async () => {
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport }));
    console.log('hello-worker');
    await client.logException(new Error('x'));
    await client.flush();
    const files = unzipSync((findPut(transport)?.[1] as HttpRequestOptions).body as Uint8Array);
    const logsFile = Object.keys(files).find((n) => n.includes('log'));
    expect(logsFile).toBeDefined();
    expect(strFromU8(files[logsFile as string] as Uint8Array)).toContain('hello-worker');
  });

  // A worker runs in the SAME engine as the page that spawned it, so it needs the browser tier's
  // dialect-dispatching `parseStack`, not core's V8-only default. `Error.captureStackTrace` exists on
  // Firefox and Safari too, so a stack IS produced there — in the `fn@loc` dialect, which the V8 parser
  // yields ZERO frames for, silently dropping exactly the thing `console.trace()` is called for.
  it('parses a console.trace stack in the Firefox/Safari dialect (the injected stackParser)', async () => {
    // `Error.captureStackTrace` is a V8 extension the DOM lib does not declare — cast to reach it (it is
    // the same object, so vi.restoreAllMocks() puts the real one back).
    const errorCtor = Error as unknown as { captureStackTrace: (target: object) => void };
    vi.spyOn(errorCtor, 'captureStackTrace').mockImplementation((target: object) => {
      (target as { stack?: string }).stack =
        'handler@https://app.test/x.js:4:2\n@https://app.test/y.js:9:1';
    });
    const store = memStore();
    track('tok', baseOptions({ captureStore: store }));

    console.trace('traced-in-firefox');

    const logs = (await createCaptureExporter(store).drain()).get('log');
    const message = String((logs?.[0]?.data as { message?: string }).message);
    expect(message).toContain('traced-in-firefox');
    expect(message).toContain('at handler (https://app.test/x.js:4:2)'); // frames recovered, not dropped
    expect(message).toContain('at <anonymous> (https://app.test/y.js:9:1)');
  });

  it('detects a global error on the worker scope → uploads an UNHANDLED ERROR report (the worker survives: never a crash)', async () => {
    const transport = uploadTransport();
    const s = fakeScope();
    const client = track('tok', baseOptions({ transport, globalScope: s.scope }));
    expect(s.count('error')).toBe(1); // the error detection provider registered
    s.emit('error', { error: new Error('worker uncaught') });
    await client.flush();
    expect(JSON.stringify(issueJson(transport))).toContain('worker uncaught');
    expect(issueJson(transport)).toMatchObject({
      type: 'error',
      source: { type: 'error', mechanism: 'uncaught' },
    });
    await vi.waitFor(() => expect(findPut(transport)).toBeDefined());
    const files = unzipSync((findPut(transport)?.[1] as HttpRequestOptions).body as Uint8Array);
    expect(
      (JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as { handled: boolean }).handled,
    ).toBe(false);
  });

  it('catch + logException + rethrow in one task is ONE report: the uncaught error is the same incident, now unhandled (#336, #659)', async () => {
    const transport = uploadTransport();
    const s = fakeScope();
    const client = track('tok', baseOptions({ transport, globalScope: s.scope }));
    const error = new Error('rethrown-worker');
    const pending = client.logException(error);
    for (let i = 0; i < 50; i += 1) await Promise.resolve(); // WebKit: the queued microtasks run first
    s.emit('error', { error });
    await pending;
    await client.flush();
    const issues = transport.mock.calls.filter(([url]) => String(url).includes('/v2/issues'));
    expect(issues).toHaveLength(1);
    expect(JSONStringify(issueJson(transport))).toContain('rethrown-worker');
    expect((issueJson(transport) as { type?: string }).type).toBe('error');
    await vi.waitFor(() => expect(findPut(transport)).toBeDefined());
    const files = unzipSync((findPut(transport)?.[1] as HttpRequestOptions).body as Uint8Array);
    expect(
      (JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as { handled: boolean }).handled,
    ).toBe(false);
  });

  it('detects an unhandledrejection on the worker scope → uploads an error report', async () => {
    const transport = uploadTransport();
    const s = fakeScope();
    const client = track('tok', baseOptions({ transport, globalScope: s.scope }));
    expect(s.count('unhandledrejection')).toBe(1);
    s.emit('unhandledrejection', { reason: new Error('worker floating') });
    await client.flush();
    expect(JSON.stringify(issueJson(transport))).toContain('worker floating');
  });

  describe('flood control of detected errors (limitDetectedReports)', () => {
    const run = async (limitDetectedReports: unknown) => {
      const transport = uploadTransport();
      const s = fakeScope();
      const client = track(
        'tok',
        baseOptions({
          transport,
          globalScope: s.scope,
          ...(limitDetectedReports !== undefined
            ? { limitDetectedReports: limitDetectedReports as boolean }
            : {}),
        }),
      );
      for (let i = 0; i < 8; i++) s.emit('error', { error: 'NS_ERROR_NOT_INITIALIZED' });
      await client.flush();
      return transport.mock.calls.filter(([url]) => String(url).endsWith('/v2/issues')).length;
    };

    it('forwards the bag to the client: perSignature 2 sends 2 of 8 identical errors', async () => {
      expect(await run({ perSignature: 2 })).toBe(2);
    });

    it('is ON by default: 5 of 8', async () => {
      expect(await run(undefined)).toBe(5);
    });

    it('`false` sends all 8', async () => {
      expect(await run(false)).toBe(8);
    });

    // The budgets belong to the client: `relaunch()` builds a new one, so they start over (the README says so).
    it('relaunch() starts every budget over: 5 of 8, then 5 of 8 again', async () => {
      const transport = uploadTransport();
      const s = fakeScope();
      const carrier = {};
      const opts = () => baseOptions({ transport, globalScope: s.scope, carrier });
      const burst = async (client: { flush: () => Promise<boolean> }) => {
        for (let i = 0; i < 8; i++) s.emit('error', { error: 'NS_ERROR_NOT_INITIALIZED' });
        await client.flush();
        return transport.mock.calls.filter(([url]) => String(url).endsWith('/v2/issues')).length;
      };
      expect(await burst(track('tok', opts()))).toBe(5);
      const next = await relaunch(opts());
      clients.push(next);
      expect(await burst(next)).toBe(10);
    });
  });

  describe('rejection origin capture (captureRejectionOrigins)', () => {
    // `self === globalThis` in a worker, so the scope carries the worker's own Promise.
    const workerScope = () => {
      const fake = fakeScope();
      return { fake, scope: Object.assign(fake.scope, { Promise, Error }) };
    };
    const crashOf = (transport: ReturnType<typeof uploadTransport>) => {
      const files = unzipSync((findPut(transport)?.[1] as HttpRequestOptions).body as Uint8Array);
      return JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as {
        exception: { frames: { trace: string; origin?: string }[] };
      };
    };

    it('wraps the worker Promise by default and restores it on stop', async () => {
      const { scope } = workerScope();
      const client = track('tok', baseOptions({ globalScope: scope }));
      expect(scope.Promise).not.toBe(Promise);
      await client.stop();
      expect(scope.Promise).toBe(Promise);
    });

    it("registers the hook's own frames: a TypeError it raises for a non-callable executor is not the user's there", async () => {
      const { scope } = workerScope();
      const client = track('tok', baseOptions({ globalScope: scope }));
      const caught = await new scope.Promise(class NotCallable {} as unknown as () => void).catch(
        (e: unknown) => e,
      );
      const frames = parseV8Stack(String((caught as Error).stack));
      const hook = frames.filter((f) => f.function === 'instrumented');
      expect(hook.length).toBeGreaterThan(0);
      expect(hook.every((f) => !isUserFrame(f))).toBe(true);
      await client.stop();
    });

    it('leaves the Promise untouched when captureRejectionOrigins is false', () => {
      const { scope } = workerScope();
      track('tok', baseOptions({ globalScope: scope, captureRejectionOrigins: false }));
      expect(scope.Promise).toBe(Promise);
    });

    it('reports an unhandled string rejection at the call that rejected it', async () => {
      const transport = uploadTransport();
      const { fake, scope } = workerScope();
      const client = track('tok', baseOptions({ transport, globalScope: scope }));
      function syncJob(): Promise<never> {
        return scope.Promise.reject('worker string failure');
      }
      const promise = syncJob();
      promise.catch(() => undefined);
      fake.emit('unhandledrejection', { reason: 'worker string failure', promise });
      await client.flush();
      const crash = crashOf(transport);
      expect(crash.exception.frames[0]?.origin).toBe('call');
      expect(crash.exception.frames.some((f) => f.trace.includes('syncJob'))).toBe(true);
    });

    it('a header-only Error is located by the same frame parser as the report', async () => {
      const transport = uploadTransport();
      const { fake, scope } = workerScope();
      const client = track('tok', baseOptions({ transport, globalScope: scope }));
      const headerOnly = { name: 'Error', message: 'header only', stack: 'Error: header only' };
      function failingJob(): Promise<never> {
        return scope.Promise.reject(headerOnly);
      }
      const promise = failingJob();
      promise.catch(() => undefined);
      fake.emit('unhandledrejection', { reason: headerOnly, promise });
      await client.flush();
      expect(crashOf(transport).exception.frames.some((f) => f.trace.includes('failingJob'))).toBe(
        true,
      );
    });

    it('logException of a rejected header-only Error carries the call site too', async () => {
      const transport = uploadTransport();
      const { scope } = workerScope();
      const client = track('tok', baseOptions({ transport, globalScope: scope }));
      const headerOnly = { name: 'Error', message: 'header only', stack: 'Error: header only' };
      function queuedJob(): Promise<never> {
        return scope.Promise.reject(headerOnly);
      }
      const reason = await queuedJob().catch((e: unknown) => e);
      await client.logException(reason);
      expect(crashOf(transport).exception.frames.some((f) => f.trace.includes('queuedJob'))).toBe(
        true,
      );
    });

    it('a launch that throws after the hook went in does not leave the worker Promise wrapped', () => {
      const { scope } = workerScope();
      const scheduler = {
        setInterval: () => {
          throw new Error('scheduler refused');
        },
        clearInterval: () => {},
      };
      expect(() => launch('tok', baseOptions({ globalScope: scope, scheduler }))).toThrow(
        'scheduler refused',
      );
      expect(scope.Promise).toBe(Promise);
    });

    it('leaves a worker whose scope has no Promise alone', async () => {
      const scope = fakeScope().scope;
      const client = track('tok', baseOptions({ globalScope: scope }));
      expect('Promise' in scope).toBe(false); // nothing was installed on a scope that has none
      await client.stop();
      expect('Promise' in scope).toBe(false);
    });
  });

  it('a host the application vetoed with setNetworkEventFilter never appears in an opaque-error description', async () => {
    const slot = globalThis as unknown as { fetch?: (i: unknown) => Promise<unknown> };
    const real = slot.fetch;
    slot.fetch = async () => ({
      status: 503,
      statusText: 'Unavailable',
      redirected: false,
      headers: { forEach: () => {} },
      clone: () => ({ body: null }),
    });
    const transport = uploadTransport();
    const s = fakeScope();
    try {
      const client = track(
        'tok',
        baseOptions({ transport, globalScope: s.scope, captureNetwork: true }),
      );
      client.setNetworkEventFilter((event) =>
        String((event as { url?: unknown }).url).includes('payroll.corp.internal') ? null : event,
      );
      await (slot.fetch as (i: unknown) => Promise<unknown>)('https://payroll.corp.internal/x');
      await (slot.fetch as (i: unknown) => Promise<unknown>)('https://shop.test/cart');
      await new Promise((r) => setTimeout(r, 0));
      s.emit('error', { message: 'Script error.', filename: '', lineno: 0, colno: 0, error: null });
      await client.flush();
      const text = JSON.stringify(issueJson(transport));
      expect(text).toContain('shop.test');
      expect(text).not.toContain('payroll.corp.internal');
    } finally {
      slot.fetch = real;
    }
  });

  it('does not wire detection when detectCrashes is false', () => {
    const s = fakeScope();
    track('tok', baseOptions({ globalScope: s.scope, detectCrashes: false }));
    expect(s.count('error')).toBe(0); // the controllingOption gate kept the providers inert
    expect(s.count('unhandledrejection')).toBe(0);
  });

  describe('page-echo suppression (#265)', () => {
    const url = 'https://app.test/worker.js';
    const withLocation = (s: ReturnType<typeof fakeScope>) =>
      Object.assign(s.scope, { location: { href: url } });
    // BroadcastChannel delivery is asynchronous and its latency is the machine's, not ours: a fixed sleep is a race (#307).
    // A POSITIVE expectation (a message that must arrive) polls until it holds; `settle` is only for NEGATIVE ones
    // (nothing may arrive), where a late message can make the assertion pass wrongly but never fail it spuriously.
    const eventually = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 10 });
    const settle = () => new Promise((r) => setTimeout(r, 40));

    it('announces itself to a page observer while crash detection is on, and withdraws on stop', async () => {
      const page = observeWorkerSessions({});
      page.start();
      const s = fakeScope();
      const client = launch('tok', baseOptions({ globalScope: withLocation(s) }));
      try {
        await eventually(() => expect(page.owns(url)).toBe(true));
        await client.stop();
        await eventually(() => expect(page.owns(url)).toBe(false));
      } finally {
        // a failed poll must not leave an announcer running: its late message would break the next test
        await client.stop();
        page.stop();
      }
    });

    it('forwards a failing channel to onError', () => {
      const onError = vi.fn();
      vi.stubGlobal(
        'BroadcastChannel',
        class {
          constructor() {
            throw new Error('no channel');
          }
        },
      );
      track('tok', baseOptions({ globalScope: withLocation(fakeScope()), onError }));
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'no channel' }));
    });

    it('does not announce when detectCrashes is off, for a Service Worker, or without a script URL', async () => {
      const page = observeWorkerSessions({});
      page.start();
      track('tok', baseOptions({ globalScope: withLocation(fakeScope()), detectCrashes: false }));
      await settle();
      expect(page.owns(url)).toBe(false);
      track(
        'tok2',
        baseOptions({ globalScope: withLocation(fakeScope()), platformType: 'service-worker' }),
      );
      const posted: unknown[] = [];
      const spy = new BroadcastChannel('bugsee.worker-sessions');
      spy.onmessage = (e) => posted.push(e.data);
      track('tok3', baseOptions({ globalScope: fakeScope().scope }));
      await settle();
      expect(posted).toEqual([]); // no script URL: nothing announced at all
      spy.close();
      expect(page.owns(url)).toBe(false);
      page.stop();
    });
  });

  it('defaults the detection scope to the worker self (globalThis.self)', async () => {
    const transport = uploadTransport();
    const s = fakeScope();
    vi.stubGlobal('self', s.scope); // no globalScope injected → the `?? globalThis.self` default path
    const client = launch('tok', {
      transport,
      scheduler: inertScheduler,
      captureNetwork: false,
    });
    clients.push(client);
    expect(s.count('error')).toBe(1);
    s.emit('error', { error: new Error('from-self') });
    await client.flush();
    expect(JSON.stringify(issueJson(transport))).toContain('from-self');
  });

  it('skips detection when there is no worker scope (non-worker runtime)', async () => {
    vi.stubGlobal('self', undefined); // no scope at all → detection skipped, capture still works
    const transport = uploadTransport();
    const client = launch('tok', {
      transport,
      scheduler: inertScheduler,
      captureNetwork: false,
    });
    clients.push(client);
    await client.logException(new Error('still-captured'));
    await client.flush();
    expect(JSON.stringify(issueJson(transport))).toContain('still-captured');
  });

  it('accepts an injected clock + a DEFAULT scheduler (none injected)', async () => {
    const transport = uploadTransport();
    const client = launch('tok', {
      transport,
      captureNetwork: false,
      globalScope: fakeScope().scope,
      clock: createSystemClock(),
    });
    clients.push(client);
    await client.logException(new Error('default-scheduler incident'));
    await client.flush();
    // Assert the SDK actually WORKS on the real timer scheduler — `expect(client).toBeDefined()` (what
    // this test used to check) passes for any launch at all, including one wired to nothing.
    expect(JSON.stringify(issueJson(transport))).toContain('default-scheduler incident');
  });

  it('defaults to the fetch transport when none is injected', async () => {
    // Same reason: the old body only checked that launch() returned something. Stub the global `fetch`
    // the browser transport is built on and assert the SDK's own request actually went through it.
    const calls: Array<[string, RequestInit | undefined]> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return new Response(JSON.stringify({ access_token: 'access' }), { status: 200 });
    });
    const client = launch('tok', { captureNetwork: false, globalScope: fakeScope().scope });
    clients.push(client);
    await client.logException(new Error('x'));
    await client.flush();
    expect(calls[0]?.[0]).toBe('https://api.bugsee.com/v2/sessions');
    expect(
      (calls[0]?.[1]?.headers as Record<string, string> | undefined)?.['x-bugsee-internal'],
    ).toBe('1'); // …and still internal-tagged, so the SDK never captures its own traffic
  });

  it('threads the app identity (id/version/build) into the environment', async () => {
    const transport = uploadTransport();
    const client = track(
      'tok',
      baseOptions({ transport, appId: 'com.acme.worker', appVersion: '2.0.0', appBuild: '99' }),
    );
    await client.logException(new Error('x'));
    await client.flush();
    expect(issueJson(transport).environment.app).toMatchObject({
      package_id: 'com.acme.worker',
      version: '2.0.0',
      build: '99',
    });
  });

  it('runs contributed service manifests (extension wiring) at launch', () => {
    const carrier = {}; // a fresh carrier so the manifest is isolated to this launch
    const ran = vi.fn();
    contributeServiceManifest(() => ran(), carrier);
    track('tok', baseOptions({ carrier }));
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('a service-worker defaults persist ON → registers a durable BundleStore', () => {
    const client = track('tok', baseOptions({ platformType: 'service-worker' }));
    expect(client.getService(BundleStoreToken)).toBeDefined(); // IndexedDB durable queue wired
  });

  // `options.persist ?? default` made `'false'` (truthy) PERSIST capture to IndexedDB. Persisting collects
  // more data, so only boolean `true` turns it on and any other value is OFF (even on a Service Worker, whose
  // default is on) and is reported.
  it.each([
    0,
    '',
    'false',
    'true',
    1,
    null,
  ])('persist=%j (invalid) is OFF even for a service-worker, and reports', (bad) => {
    const onError = vi.fn();
    const client = track(
      'tok',
      baseOptions({ platformType: 'service-worker', persist: bad as never, onError }),
    );
    expect(() => client.getService(BundleStoreToken)).toThrow(); // memory-only
    expect(
      onError.mock.calls.filter((c) =>
        String((c[0] as Error).message).startsWith('persist must be a boolean'),
      ),
    ).toHaveLength(1);
  });

  it('persist: true forces durable storage on a web-worker, false forces memory on a service-worker', () => {
    expect(
      track('tok', baseOptions({ persist: true, carrier: {} })).getService(BundleStoreToken),
    ).toBeDefined();
    const sw = track(
      'tok',
      baseOptions({ platformType: 'service-worker', persist: false, carrier: {} }),
    );
    expect(() => sw.getService(BundleStoreToken)).toThrow();
  });

  it('a web-worker defaults persist OFF → no durable BundleStore', () => {
    const client = track('tok', baseOptions()); // default web-worker
    expect(() => client.getService(BundleStoreToken)).toThrow(); // not registered (memory-only)
  });

  it('persists then removes a bundle through the durable queue on a successful upload', async () => {
    const { store, puts, map } = bundleMemStore();
    const client = track(
      'tok',
      baseOptions({ transport: uploadTransport(), bundleStore: store, captureStore: memStore() }),
    );
    await client.logException(new Error('boom'));
    await vi.waitFor(() => expect(puts.length).toBeGreaterThan(0)); // persisted BEFORE upload
    await vi.waitFor(() => expect(map.size).toBe(0)); // removed after a successful upload
  });

  it('recovers (re-uploads) a bundle a prior activation left in the durable store', async () => {
    const { store, map } = bundleMemStore();
    map.set('leftover-1', pendingBundle('a prior SW crash')); // seed a leftover (the worker died mid-upload)
    const transport = uploadTransport();
    track(
      'tok',
      baseOptions({ transport, bundleStore: store, captureStore: memStore(), onError: vi.fn() }),
    );
    await vi.waitFor(() => expect(map.has('leftover-1')).toBe(false)); // recovered → uploaded → removed
    expect(transport.mock.calls.some(([url]) => url === 'https://s3.test/put')).toBe(true);
  });

  it('does not recover when recover is false (the leftover stays)', async () => {
    const { store, map } = bundleMemStore();
    map.set('leftover-2', pendingBundle('a prior SW crash'));
    track('tok', baseOptions({ bundleStore: store, captureStore: memStore(), recover: false }));
    await new Promise((r) => setTimeout(r, 5));
    expect(map.has('leftover-2')).toBe(true); // never recovered
  });

  it("recovers a DEAD sibling instance's leftover bundle from the shared origin store", async () => {
    const idb = new IDBFactory();
    // Seed a dead sibling's bundle under its own instance prefix in the per-token coexistence database.
    const shared = createIdbBlobStore({
      databaseName: coexistenceDatabaseName('tok'),
      indexedDB: idb,
    });
    await shared.put('deadsib/b1', pendingBundle('a prior tab crash'));

    const transport = uploadTransport();
    track(
      'tok',
      baseOptions({
        transport,
        platformType: 'service-worker', // persist ON (no bundleStore override → real coexistence layer)
        captureStore: memStore(),
        indexedDB: idb,
        locks: fakeWebLocks(),
        onError: vi.fn(),
      }),
    );

    await vi.waitFor(() =>
      expect(transport.mock.calls.some(([url]) => url === 'https://s3.test/put')).toBe(true),
    );
    await vi.waitFor(async () =>
      expect((await shared.loadAll()).some(([k]) => k === 'deadsib/b1')).toBe(false),
    ); // dead sibling's bundle re-uploaded → removed
    expect(issueJson(transport).summary).toBe('a prior tab crash'); // the SEEDED bundle was delivered
  });

  it('SKIPS a LIVE sibling (lock held) while recovering a DEAD one — end to end', async () => {
    const idb = new IDBFactory();
    const locks = fakeWebLocks();
    // A live sibling holds its lock (a tab that is still open); a dead one never did.
    createWebLockLiveness(locks).holdSelf(instanceLockName('tok', 'livesib'));
    const shared = createIdbBlobStore({
      databaseName: coexistenceDatabaseName('tok'),
      indexedDB: idb,
    });
    await shared.put('deadsib/b1', pendingBundle('dead tab crash'));
    await shared.put('livesib/b2', pendingBundle('live tab, in flight'));

    const transport = uploadTransport();
    track(
      'tok',
      baseOptions({
        transport,
        platformType: 'service-worker',
        captureStore: memStore(),
        indexedDB: idb,
        locks,
        onError: vi.fn(),
      }),
    );

    await vi.waitFor(async () =>
      expect((await shared.loadAll()).some(([k]) => k === 'deadsib/b1')).toBe(false),
    ); // dead sibling recovered
    expect(issueJson(transport).summary).toBe('dead tab crash'); // ONLY the dead one was delivered
    expect((await shared.loadAll()).some(([k]) => k === 'livesib/b2')).toBe(true); // live sibling untouched
  });

  it('is a per-worker singleton — a repeat launch is ignored (and onError-warned)', () => {
    const onError = vi.fn();
    const first = track('tok', baseOptions({ onError }));
    const second = launch('tok', baseOptions({ onError }));
    expect(second).toBe(first);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String((onError.mock.calls[0]?.[0] as Error).message)).toMatch(/more than once/);
  });
});

// WAVE 4.2 — a Service Worker must not have to be TOLD it is a Service Worker.
//
// `platformType` defaulted to 'web-worker', and `persist` derives from it. So a developer who installs the
// SDK in a Service Worker the documented way — and has no reason to know the option exists — silently got
// memory-only capture, losing everything each time the worker is terminated for idleness. That is precisely
// the "feature that silently does nothing" class: nothing errors, nothing warns, the data is just gone.
//
// `isServiceWorker()` has existed in @bugsee/util the whole time and had ZERO callers.
describe('Service Worker detection', () => {
  const withGlobal = async (present: boolean, run: () => Promise<void>): Promise<void> => {
    const g = globalThis as { ServiceWorkerGlobalScope?: unknown };
    const had = 'ServiceWorkerGlobalScope' in g;
    const prev = g.ServiceWorkerGlobalScope;
    if (present) {
      g.ServiceWorkerGlobalScope = class {};
    } else {
      delete g.ServiceWorkerGlobalScope;
    }
    try {
      await run();
    } finally {
      if (had) {
        g.ServiceWorkerGlobalScope = prev;
      } else {
        delete g.ServiceWorkerGlobalScope;
      }
    }
  };

  it('reports runtime.type `service-worker` without being told', async () => {
    await withGlobal(true, async () => {
      const transport = uploadTransport();
      const client = track('tok', baseOptions({ transport }));
      await client.logException(new Error('x'));
      await client.flush();
      expect(issueJson(transport).environment.runtime.type).toBe('service-worker');
    });
  });

  it('still reports `web-worker` in a plain Web Worker', async () => {
    await withGlobal(false, async () => {
      const transport = uploadTransport();
      const client = track('tok', baseOptions({ transport }));
      await client.logException(new Error('x'));
      await client.flush();
      expect(issueJson(transport).environment.runtime.type).toBe('web-worker');
    });
  });

  it('turns PERSISTENCE on for a detected Service Worker — the half that actually matters', async () => {
    // Reporting `runtime.type: 'service-worker'` is cosmetic on its own. `persist` is what makes the
    // worker durable, and it must derive from the DETECTED type: deriving it from the raw option instead
    // leaves a detected Service Worker still running memory-only, which is the whole defect. A mutation
    // doing exactly that passed every other test in this block.
    await withGlobal(true, async () => {
      const client = track('tok', baseOptions({ clock: recoveryClock }));
      expect(client.getService(ReportMarkerStoreToken)).toBeDefined();
    });
  });

  it('leaves persistence OFF in a plain Web Worker', async () => {
    await withGlobal(false, async () => {
      const client = track('tok', baseOptions({ clock: recoveryClock }));
      expect(() => client.getService(ReportMarkerStoreToken)).toThrow();
    });
  });

  it('an EXPLICIT platformType still wins over detection', async () => {
    await withGlobal(true, async () => {
      const transport = uploadTransport();
      const client = track('tok', baseOptions({ transport, platformType: 'web-worker' }));
      await client.logException(new Error('x'));
      await client.flush();
      expect(issueJson(transport).environment.runtime.type).toBe('web-worker');
    });
  });
});

// The URL every request is sent to, the token that authorizes it, and the SDK version the backend keys the
// SDK by are all resolved in launch() from module constants — and were asserted by NOTHING. The suite's
// fake transport matches routes with `endsWith('/v2/sessions')`, so an empty (or wrong) endpoint, an empty
// SDK version and a dropped app token all sailed through it: mutations blanking DEFAULT_ENDPOINT and
// SDK_VERSION, and one replacing the whole `createBugseeApi` config with `{}`, each survived the full suite.
describe('launch — endpoint / app token / SDK version wiring', () => {
  const callTo = (transport: ReturnType<typeof uploadTransport>, suffix: string) =>
    transport.mock.calls.find(([url]) => url.endsWith(suffix));

  it('sends every API request to the default https://api.bugsee.com origin', async () => {
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport }));
    await client.logException(new Error('x'));
    await client.flush();
    expect(callTo(transport, '/v2/sessions')?.[0]).toBe('https://api.bugsee.com/v2/sessions');
    expect(callTo(transport, '/v2/issues')?.[0]).toBe('https://api.bugsee.com/v2/issues');
  });

  it('routes to an explicit endpoint override instead', async () => {
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport, endpoint: 'https://eu.bugsee.test' }));
    await client.logException(new Error('x'));
    await client.flush();
    expect(callTo(transport, '/v2/sessions')?.[0]).toBe('https://eu.bugsee.test/v2/sessions');
    expect(callTo(transport, '/v2/issues')?.[0]).toBe('https://eu.bugsee.test/v2/issues');
  });

  it('authorizes with the launch app token (header + session body)', async () => {
    const transport = uploadTransport();
    const client = track('my-app-token', baseOptions({ transport }));
    await client.logException(new Error('x'));
    await client.flush();
    const session = callTo(transport, '/v2/sessions')?.[1] as HttpRequestOptions;
    expect(session.headers?.['x-app-token']).toBe('my-app-token');
    expect(JSON.parse(session.body as string)).toMatchObject({ app_token: 'my-app-token' });
  });

  it('reports the package SDK version in environment.sdk.version by default', async () => {
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport }));
    await client.logException(new Error('x'));
    await client.flush();
    expect(
      (issueJson(transport).environment as unknown as { sdk: { version: string } }).sdk.version,
    ).toBe(packageVersion);
  });

  it('honors an explicit sdkVersion override in the environment it reports', async () => {
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport, sdkVersion: '9.9.9' }));
    await client.logException(new Error('x'));
    await client.flush();
    expect(
      (issueJson(transport).environment as unknown as { sdk: { version: string } }).sdk.version,
    ).toBe('9.9.9');
  });
});

// The two bounds on the rolling buffer — `maxDataSize` (MB → bytes) and `maxRecordingTime` (s → ms) — are
// the only thing keeping a long-lived worker's capture from growing without limit, and the whole
// `storeBounds` object could be replaced with `{}` (unbounded), the MB conversion divided instead of
// multiplied, and the `maxDataSize` option definition deleted, without a single test noticing.
describe('launch — rolling capture bounds (maxDataSize / maxRecordingTime)', () => {
  // A scheduler whose interval callback is driven by hand: the client's tick is what CLOSES the current
  // part, and only a closed part can be evicted (by the byte cap or the time window).
  const manualTicker = () => {
    const ticks: Array<() => void> = [];
    const scheduler: Scheduler = {
      setInterval: (cb: () => void) => {
        ticks.push(cb);
        return 'h' as unknown as ReturnType<Scheduler['setInterval']>;
      },
      clearInterval: () => {},
    };
    return {
      scheduler,
      tick: () => {
        for (const cb of ticks) {
          cb();
        }
      },
    };
  };

  const settle = () => new Promise((r) => setTimeout(r, 0));

  const uploadedLogs = async (
    client: ReturnType<typeof launch>,
    transport: ReturnType<typeof uploadTransport>,
  ): Promise<string> => {
    await client.logException(new Error('bounds probe'));
    await client.flush();
    const files = unzipSync((findPut(transport)?.[1] as HttpRequestOptions).body as Uint8Array);
    const name = Object.keys(files).find((n) => n.includes('log')) as string;
    return strFromU8(files[name] as Uint8Array);
  };

  const bigLog = (marker: string) => `${marker}${'x'.repeat(400)}`;

  it('evicts the oldest closed part once the byte ceiling is exceeded (maxDataSize is in MEGABYTES)', async () => {
    const transport = uploadTransport();
    const { scheduler, tick } = manualTicker();
    // 0.0001 MB ≈ 104 bytes — smaller than a single one of the ~400-byte log lines below.
    const client = track('tok', baseOptions({ transport, scheduler, maxDataSize: 0.0001 }));
    console.log(bigLog('OLDEST-ENTRY'));
    await settle();
    tick(); // closes the part holding the oldest entry (an OPEN part is never evicted)
    console.log(bigLog('NEWEST-ENTRY'));
    await settle();
    const logs = await uploadedLogs(client, transport);
    expect(logs).toContain('NEWEST-ENTRY'); // the live part always survives (soft bound)
    expect(logs).not.toContain('OLDEST-ENTRY'); // …the closed one over the ceiling did not
  });

  it('keeps everything when the same capture fits the ceiling (the MB→bytes conversion is a multiply)', async () => {
    const transport = uploadTransport();
    const { scheduler, tick } = manualTicker();
    // 1 MB = 1_048_576 bytes: the same ~800 bytes of capture now fits comfortably. Divide instead of
    // multiply anywhere in `maxDataSize * 1024 * 1024` and this becomes a sub-byte ceiling that evicts.
    const client = track('tok', baseOptions({ transport, scheduler, maxDataSize: 1 }));
    console.log(bigLog('OLDEST-ENTRY'));
    await settle();
    tick();
    console.log(bigLog('NEWEST-ENTRY'));
    await settle();
    const logs = await uploadedLogs(client, transport);
    expect(logs).toContain('OLDEST-ENTRY');
    expect(logs).toContain('NEWEST-ENTRY');
  });

  it('keeps an entry captured 5 s ago inside the DEFAULT 60 s window (maxRecordingTime is in SECONDS)', async () => {
    const transport = uploadTransport();
    const { scheduler, tick } = manualTicker();
    let now = 0;
    const clock = { wallNow: () => now, monotonicNow: () => now };
    const client = track('tok', baseOptions({ transport, scheduler, clock }));
    console.log('INSIDE-WINDOW');
    await settle();
    now = 1000;
    tick(); // close the part at t=1s
    now = 5000;
    tick(); // …and tick again 4 s later: 5 s in, still far inside a 60 s window
    await settle();
    const logs = await uploadedLogs(client, transport);
    expect(logs).toContain('INSIDE-WINDOW'); // a seconds→ms divide would make the window 0.06 ms
  });

  it('drops an entry that falls out of an explicit 1 s maxRecordingTime window', async () => {
    const transport = uploadTransport();
    const { scheduler, tick } = manualTicker();
    let now = 0;
    const clock = { wallNow: () => now, monotonicNow: () => now };
    const client = track('tok', baseOptions({ transport, scheduler, clock, maxRecordingTime: 1 }));
    console.log('OUTSIDE-WINDOW');
    await settle();
    now = 1000;
    tick();
    now = 5000;
    tick(); // 5 s later: outside a 1 s window (+ the one-part grace) → evicted
    console.log('STILL-RECORDING');
    await settle();
    const logs = await uploadedLogs(client, transport);
    expect(logs).not.toContain('OUTSIDE-WINDOW');
    expect(logs).toContain('STILL-RECORDING'); // the option shortened the window, it did not stop capture
  });
});

// stop() is not the core client's stop: launch WRAPS it to release the per-worker singleton slot, and that
// wrapper is the only thing that lets a worker re-launch (a Service Worker script re-evaluated on a new
// activation, or a test/host that tears the SDK down and brings it back). Emptying the whole wrapper body
// left every test in this file green.
describe('launch — stop() releases the singleton', () => {
  it('returns the core stop result and stops the client', async () => {
    const client = launch('tok', baseOptions({ carrier: {} }));
    expect(client.isLaunched()).toBe(true);
    // Awaited as a value rather than via `.resolves` so a wrapper that returns nothing fails on the
    // assertion (expected undefined to be true) instead of on expect()'s own argument check.
    expect(await client.stop()).toBe(true); // delegates to the core stop (not a swallowed no-op)
    expect(client.isLaunched()).toBe(false);
  });

  it('lets a later launch() start a FRESH client on the same carrier (no repeat-launch warning)', async () => {
    const carrier = {};
    const onError = vi.fn();
    const first = launch('tok', baseOptions({ carrier, onError }));
    await first.stop();

    const transport = uploadTransport();
    const second = track('tok', baseOptions({ carrier, onError, transport }));
    expect(second).not.toBe(first); // the carrier slot was cleared → a real new launch
    expect(onError).not.toHaveBeenCalled(); // …so it is NOT treated as a duplicate launch
    // And the fresh client is fully wired, not a stopped husk.
    await second.logException(new Error('after-relaunch'));
    await second.flush();
    expect(JSON.stringify(issueJson(transport))).toContain('after-relaunch');
  });

  it('ignores a repeat launch when no onError sink was supplied (the warning is optional)', () => {
    const carrier = {};
    const first = track('tok', baseOptions({ carrier, onError: undefined }));
    expect(() => launch('tok', baseOptions({ carrier, onError: undefined }))).not.toThrow();
    expect(launch('tok', baseOptions({ carrier }))).toBe(first);
  });
});

// Network capture is half of what a worker SDK is for (a Service Worker sits ON the network path), and
// every test above turns it OFF to keep the real `fetch` global unpatched — so nothing exercised the
// wiring: the whole `installNetworkCapture({ carrier, captureBodies, maxBodyBytes })` argument object
// could be replaced with `{}` and the body-capture default flipped to false with the suite still green.
// These use a private carrier + a stubbed `fetch`, so the leaf interceptors are fresh per test and the
// real global is never touched.
describe('launch — network capture wiring', () => {
  const drainNetwork = async (store: ReturnType<typeof memStore>) =>
    (await createCaptureExporter(store).drain()).get('network');

  const stubFetch = (body: string, extraHeaders: Record<string, string> = {}) => {
    const slot = globalThis as unknown as { fetch?: unknown };
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/plain', ...extraHeaders },
        }),
    );
    return () =>
      (slot.fetch as (i: unknown, init?: unknown) => Promise<unknown>)(
        'https://api.example.test/orders?token=secret',
        { method: 'POST' },
      );
  };

  // The response-body amendment is emitted asynchronously (a second `complete` event once the bounded
  // clone read settles), so poll until the capture contains the awaited marker rather than guessing a
  // number of ticks. `settled` is the last-read snapshot, used for the negative assertions.
  const networkJson = async (
    store: ReturnType<typeof memStore>,
    awaited: string,
  ): Promise<string> => {
    let settled = '[]';
    await vi.waitFor(async () => {
      settled = JSON.stringify((await drainNetwork(store)) ?? []);
      expect(settled).toContain(awaited);
    });
    return settled;
  };

  it('hands the window error provider the network source only when captureNetwork is on', () => {
    const spy = vi.mocked(createWindowErrorProvider);
    vi.stubGlobal('fetch', async () => new Response('x'));
    track('tok', baseOptions({ captureNetwork: true, carrier: {} }));
    expect(spy.mock.calls.at(-1)?.[2]).toBeDefined();
    track('tok', baseOptions({ captureNetwork: false, carrier: {} }));
    expect(spy.mock.calls.at(-1)?.[2]).toBeUndefined();
  });

  it('leaves fetch untouched when captureNetwork is off (opaque-error attribution must not patch it)', () => {
    const original = async () => new Response('x');
    vi.stubGlobal('fetch', original);
    track('tok', baseOptions({ captureNetwork: false, carrier: {} }));
    expect((globalThis as unknown as { fetch?: unknown }).fetch).toBe(original);
  });

  it('captures a fetch — url, method and the RESPONSE BODY (bodies default ON)', async () => {
    const store = memStore();
    const doFetch = stubFetch('the-response-payload');
    track('tok', baseOptions({ captureNetwork: true, captureStore: store, carrier: {} }));
    await doFetch();
    const json = await networkJson(store, 'the-response-payload'); // bodies default to ON
    expect(json).toContain('api.example.test/orders');
    expect(json).toContain('POST');
    expect(json).not.toContain('secret'); // …and the provider still redacts the URL's token param
  });

  it('captures the request but NOT the body when captureNetworkBodies is off', async () => {
    const store = memStore();
    const doFetch = stubFetch('the-response-payload');
    track(
      'tok',
      baseOptions({
        captureNetwork: true,
        captureNetworkBodies: false,
        captureStore: store,
        carrier: {},
      }),
    );
    await doFetch();
    const json = await networkJson(store, 'api.example.test/orders'); // still captured…
    expect(json).not.toContain('the-response-payload'); // …without the body
  });

  // Content-Length is set deliberately: it selects the interceptor's known-over-cap fast skip. The
  // streaming variant (no Content-Length, body read until it exceeds the cap) is currently unable to
  // report `size_too_large` at all — `readBoundedBody`'s `await reader.cancel()`
  // (packages/capture/src/fetch-interceptor.ts) is a CLONE (tee-branch) cancel, which per the WHATWG tee
  // algorithm only settles once the app's branch is also cancelled/consumed, so the amendment event
  // never fires. That is a defect in @bugsee/capture, not in this package's wiring.
  it('refuses to read a response bigger than maxNetworkBodySize', async () => {
    const store = memStore();
    const doFetch = stubFetch('x'.repeat(200), { 'content-length': '200' });
    track(
      'tok',
      baseOptions({
        captureNetwork: true,
        maxNetworkBodySize: 8,
        captureStore: store,
        carrier: {},
      }),
    );
    await doFetch();
    // The bounded read gives up instead of buffering it, and says why.
    const json = await networkJson(store, 'size_too_large');
    expect(json).not.toContain('x'.repeat(200));
  });

  // "Interceptors must not alter app behavior" (binding, docs): with body capture off the SDK must not
  // even CLONE the app's response — cloning tees the body stream, which changes buffering/backpressure
  // for the application. The captured output alone cannot show this (the provider strips bodies a second
  // time), so assert the observable side effect on the app's own Response object.
  it('does not clone the app response at all when body capture is off', async () => {
    const clones: boolean[] = [];
    const makeResponse = () => {
      const response = new Response('the-response-payload', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
      const original = response.clone.bind(response);
      response.clone = () => {
        clones.push(true);
        return original();
      };
      return response;
    };
    vi.stubGlobal('fetch', async () => makeResponse());
    const doFetch = () =>
      (globalThis as unknown as { fetch: (u: string) => Promise<unknown> }).fetch(
        'https://api.example.test/orders',
      );

    const off = memStore();
    track(
      'tok',
      baseOptions({
        captureNetwork: true,
        captureNetworkBodies: false,
        captureStore: off,
        carrier: {},
      }),
    );
    await doFetch();
    await new Promise((r) => setTimeout(r, 10));
    expect(clones).toEqual([]); // never touched the app's stream

    const on = memStore();
    track('tok2', baseOptions({ captureNetwork: true, captureStore: on, carrier: {} }));
    await doFetch();
    await networkJson(on, 'the-response-payload'); // …and with capture on it does read a clone
    expect(clones.length).toBeGreaterThan(0);
  });

  it('registers the interceptor singletons on the INJECTED carrier (one patch per global)', () => {
    const carrier = {};
    track('tok', baseOptions({ carrier }));
    const registry = getCarrier(carrier).interceptors;
    expect(registry.get('console')).toBeDefined(); // the console→log source, keyed for cross-package reuse
    expect(registry.get('fetch')).toBeDefined();
    // console + the 6 cross-runtime network leaves (fetch/xhr/sendBeacon/websocket/sse/webtransport).
    // No DOM input source and no node-http: this is the DOM-less worker composition.
    expect([...registry.keys()].sort()).toEqual([
      'console',
      'fetch',
      'sendbeacon',
      'sse',
      'websocket',
      'webtransport',
      'xhr',
    ]);
  });

  it('detectHttpErrors: reports a 5xx fetch once per endpoint+status, ignores a 4xx, off by default', async () => {
    // The interceptor wraps whatever `fetch` is at activation: switch the status through a variable.
    let status = 503;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('x', { status })),
    );
    const offTransport = uploadTransport();
    const off = track('tok-off', baseOptions({ transport: offTransport, carrier: {} }));
    await fetch('https://api.example.com/orders');
    await off.flush();
    expect(offTransport.mock.calls.some(([url]) => url.endsWith('/v2/issues'))).toBe(false);

    status = 404;
    const transport = uploadTransport();
    const client = track(
      'tok',
      baseOptions({ transport, captureNetwork: true, detectHttpErrors: true, carrier: {} }),
    );
    await fetch('https://api.example.com/orders/1');
    await client.flush();
    expect(transport.mock.calls.some(([url]) => url.endsWith('/v2/issues'))).toBe(false);
    status = 503;
    await fetch('https://api.example.com/orders/1');
    await fetch('https://api.example.com/orders/2');
    await client.flush();
    expect(issueJson(transport).summary).toBe('HTTP 503');
    expect(transport.mock.calls.filter(([url]) => url.endsWith('/v2/issues'))).toHaveLength(1);
  });

  it('reuses a console interceptor already on the carrier instead of installing a second one', () => {
    const carrier = {};
    const existing = getOrCreateInterceptor('console', () => createConsoleInterceptor(), carrier);
    track('tok', baseOptions({ carrier }));
    expect(getCarrier(carrier).interceptors.get('console')).toBe(existing); // same instance, one patch
  });
});

// RelaunchedAfterCrash is told only when recovery finds a dead sibling's unsettled incident marker.
describe('launch — RelaunchedAfterCrash needs evidence', () => {
  const run = async (withMarker: boolean, siblings = 1) => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, withMarker);
    if (siblings > 1) await seedSibling(idb, 'deadsib2', 600, { m: 'pre-crash-2' }, withMarker);
    const seen: string[] = [];
    track(
      'tok',
      baseOptions({
        transport: uploadTransport(),
        platformType: 'service-worker',
        clock: recoveryClock,
        indexedDB: idb,
        locks: fakeWebLocks(),
        lifecycleEventsListener: (type) => seen.push(type),
      }),
    );
    // The dead-sibling recovery reads IndexedDB asynchronously and can lag arbitrarily on a loaded CI runner,
    // so a fixed sleep raced it (the RelaunchedAfterCrash flake). Wait for the event for a bounded time; the
    // cases that expect silence simply run out the clock. A short tail lets a (wrong) second emission land.
    const deadline = Date.now() + 1500;
    while (!seen.includes(LifecycleEvents.RelaunchedAfterCrash) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 50));
    return seen;
  };

  it('is emitted once, after Launched, when a dead sibling left an incident marker', async () => {
    expect(await run(true)).toEqual([
      LifecycleEvents.Launching,
      LifecycleEvents.Launched,
      LifecycleEvents.RelaunchedAfterCrash,
    ]);
  });

  it('is emitted ONCE however many dead siblings left an incident marker', async () => {
    const seen = await run(true, 2);
    expect(seen.filter((type) => type === LifecycleEvents.RelaunchedAfterCrash)).toHaveLength(1);
  });

  it('is NOT told to a client that has been stopped before the recovery got there', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadsib', 500, { m: 'pre-crash' }, true);
    const seen: string[] = [];
    const client = track(
      'tok',
      baseOptions({
        transport: uploadTransport(),
        platformType: 'service-worker',
        clock: recoveryClock,
        indexedDB: idb,
        locks: fakeWebLocks(),
        lifecycleEventsListener: (type) => seen.push(type),
      }),
    );
    await client.stop();
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).not.toContain(LifecycleEvents.RelaunchedAfterCrash);
  });

  it('is NOT emitted when the dead sibling left only capture', async () => {
    expect(await run(false)).toEqual([LifecycleEvents.Launching, LifecycleEvents.Launched]);
  });
});

// A page session's abnormal-termination record (#600) is judged by a PAGE: a worker (no `document`, no localStorage journal) must neither
// report it nor take it as evidence of a crash, and must leave it in place for a page.
describe('launch — a page session termination record left by a dead sibling', () => {
  it('is neither uploaded nor counted as a crash by a worker, and stays for a page to judge', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadpage', 500, { m: 'page capture' }, false);
    const record = {
      generation: 500,
      request: createReportingRequest({
        source: { type: 'crash', mechanism: 'uncaught', origin: 'abnormal-termination' },
        id: 'page-crash-id',
      }),
      attributes: {},
      userIdentifier: null,
    };
    record.request.report.attributes = { exit_probable: true, exit_foreground: false };
    await markerStoreFor(idb).put(
      'deadpage/page-crash-id',
      new TextEncoder().encode(JSON.stringify(record)),
    );
    const seen: string[] = [];
    const transport = uploadTransport();
    // The dead sibling's recovery runs under its own lock: wait until that request has FINISHED, so the negative checks below
    // run after the scan reached the page record, not after a guess.
    const base = fakeWebLocks();
    const recovered: string[] = [];
    const locks: LockManagerLike = {
      request: (name, options, callback) => {
        const result = base.request(name, options, callback);
        if (options.ifAvailable) void result.then(() => recovered.push(name));
        return result;
      },
    };
    track(
      'tok',
      baseOptions({
        transport,
        platformType: 'service-worker',
        clock: recoveryClock,
        indexedDB: idb,
        locks,
        lifecycleEventsListener: (type) => seen.push(type),
      }),
    );
    await vi.waitFor(() => expect(recovered.some((name) => name.includes('deadpage'))).toBe(true), {
      timeout: 4000,
    });
    expect(seen).not.toContain(LifecycleEvents.RelaunchedAfterCrash);
    expect(transport.mock.calls.filter(([url]) => String(url).endsWith('/v2/issues'))).toHaveLength(
      0,
    );
    const keys = (await markerStoreFor(idb).loadAll()).map(([key]) => key);
    expect(keys).toEqual(['deadpage/page-crash-id']);
  });

  it('still tells RelaunchedAfterCrash for, and uploads, an incident left beside a page record, and leaves only the record', async () => {
    const idb = new IDBFactory();
    await seedSibling(idb, 'deadmix', 500, { m: 'mixed capture' }, true); // an incident marker: inc-deadmix
    const record = {
      generation: 500,
      request: createReportingRequest({
        source: { type: 'crash', mechanism: 'uncaught', origin: 'abnormal-termination' },
        id: 'page-crash-id',
      }),
      attributes: {},
      userIdentifier: null,
    };
    record.request.report.attributes = { exit_probable: true, exit_foreground: true };
    await markerStoreFor(idb).put(
      'deadmix/page-crash-id',
      new TextEncoder().encode(JSON.stringify(record)),
    );
    const seen: string[] = [];
    const transport = uploadTransport();
    track(
      'tok',
      baseOptions({
        transport,
        platformType: 'service-worker',
        clock: recoveryClock,
        indexedDB: idb,
        locks: fakeWebLocks(),
        lifecycleEventsListener: (type) => seen.push(type),
      }),
    );
    await vi.waitFor(
      () =>
        expect(
          transport.mock.calls.filter(([url]) => String(url).endsWith('/v2/issues')),
        ).toHaveLength(1),
      { timeout: 4000 },
    );
    expect(seen).toContain(LifecycleEvents.RelaunchedAfterCrash);
    await vi.waitFor(async () =>
      expect((await markerStoreFor(idb).loadAll()).map(([key]) => key)).toEqual([
        'deadmix/page-crash-id',
      ]),
    );
  });
});

describe('app identity resolution', () => {
  const reportedApp = async (over: Partial<BugseeWorkerLaunchOptions> = {}) => {
    const transport = uploadTransport();
    const client = track('tok', baseOptions({ transport, carrier: {}, ...over }));
    await client.logException(new Error('x'));
    await client.flush();
    return issueJson(transport).environment.app;
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses the build-time constants and does not warn', async () => {
    vi.stubGlobal('__BUGSEE_APP_VERSION__', '4.5.6');
    vi.stubGlobal('__BUGSEE_APP_BUILD__', '777');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await reportedApp()).toMatchObject({ version: '4.5.6', build: '777' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('lets explicit options win over the build-time constants', async () => {
    vi.stubGlobal('__BUGSEE_APP_VERSION__', '4.5.6');
    vi.stubGlobal('__BUGSEE_APP_BUILD__', '777');
    expect(await reportedApp({ appVersion: '1.0.0', appBuild: '5' })).toMatchObject({
      version: '1.0.0',
      build: '5',
    });
  });

  it('warns exactly once when no version can be found, and falls back to the defaults', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await reportedApp()).toMatchObject({ version: '0.0.0', build: '0' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('app version');
    const text = String(warn.mock.calls[0]?.[0]);
    expect(text).toContain('appVersion');
    expect(text).toContain('Vite or webpack plugin');
    expect(text).toContain('__BUGSEE_APP_VERSION__');
    expect(text).not.toContain('bugsee:app-version');
    expect(text).not.toMatch(/\bBUGSEE_APP_VERSION\b/);
  });
});

// ---- #831: sub-resource rows from Resource Timing ---------------------------------------------------------------------------
describe('captureResourceTiming (worker)', () => {
  const observers: unknown[] = [];
  const callbacks: Array<(l: { getEntries(): unknown[] }) => void> = [];
  const stubObserver = () => {
    class PO {
      static supportedEntryTypes = ['resource'];
      constructor(cb: (l: { getEntries(): unknown[] }) => void) {
        observers.push(this);
        callbacks.push(cb);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('PerformanceObserver', PO);
  };
  afterEach(() => {
    observers.length = 0;
    callbacks.length = 0;
  });

  it('stop() writes the entries still held for the failed-load check before the pipeline stops', async () => {
    stubObserver();
    const store = memStore();
    const client = track(
      'tok',
      baseOptions({ captureNetwork: true, captureResourceTiming: true, captureStore: store }),
    );
    for (const cb of callbacks) {
      cb({
        getEntries: () => [
          {
            name: 'https://cdn.example.com/cross.png',
            initiatorType: 'img',
            startTime: performance.now() - 50,
            duration: 40,
            responseEnd: performance.now() - 10,
            responseStatus: 0,
          },
        ],
      });
    }
    await client.stop();
    const rows = ((await createCaptureExporter(store).drain()).get('network') ?? []).map(
      (r) => r.data as { mechanism?: string; type?: string },
    );
    expect(rows.filter((r) => r.mechanism === 'resource').map((r) => r.type)).toEqual([
      'before',
      'complete',
    ]);
  });

  it('is ON by default in workers (owner decision 2026-12-26), and `false` opts out', async () => {
    stubObserver();
    const first = track('tok', baseOptions({ captureNetwork: true }));
    expect(observers).toHaveLength(1);
    await first.stop(); // a second launch on the same carrier would return the running client without reading the option
    observers.length = 0;
    track('tok', baseOptions({ captureNetwork: true, captureResourceTiming: false }));
    expect(observers).toHaveLength(0);
  });

  it('captureResourceTiming:true observes the worker timeline under captureNetwork', () => {
    stubObserver();
    track('tok', baseOptions({ captureNetwork: true, captureResourceTiming: true }));
    expect(observers).toHaveLength(1);
  });

  it('a non-boolean value fails closed and is reported', () => {
    stubObserver();
    const errors: Error[] = [];
    track(
      'tok',
      baseOptions({
        captureNetwork: true,
        captureResourceTiming: 1 as never,
        onError: (e: unknown) => errors.push(e as Error),
      }),
    );
    expect(observers).toHaveLength(0);
    expect(errors.some((e) => /captureResourceTiming must be a boolean/.test(e.message))).toBe(
      true,
    );
  });
});
