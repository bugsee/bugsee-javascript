import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http, { createServer, type Server } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { TraceProducer } from '@bugsee/capture';
import {
  applyDebugIds,
  asInternalClient,
  type BundleStore,
  BundleStoreToken,
  CaptureDataEntryBase,
  CaptureStoreToken,
  ChunkStorageToken,
  type Clock,
  ContextProviderToken,
  type CrashpadSessionMarker,
  contributeServiceManifest,
  createCaptureExporter,
  createFileChunkBackend,
  createMemoryCaptureStore,
  createReportingRequest,
  defaultScheduler,
  defineService,
  getCarrier,
  type HarvestedDump,
  type HttpRequestOptions,
  type HttpResponse,
  type HttpTransport,
  isUserFrame,
  type NativeCrashSource,
  parseLocation,
  parseV8Stack,
  ReportMarkerStoreToken,
  type StackFrame,
  type StoredEntry,
  serializeBundle,
  serviceToken,
  setDebugIdRegistrationVerifier,
  setStackAppRoot,
  TransportToken,
} from '@bugsee/core';
import {
  createFsChunkStorage,
  createNodeCrashpadSessionMarkerStore,
  createNodeReportMarkerStore,
} from '@bugsee/node-utils';
import { createTransaction, type Transaction } from '@bugsee/performance';
import {
  BugseeOption,
  type EnvironmentEnvelope,
  type FileType,
  optionKeyToWire,
  type RequestJson,
  Severity,
  type TraceName,
} from '@bugsee/protocol';
import {
  processTrackerFor,
  resetProcessTracker,
  resetStorageTracker,
  storageTrackerFor,
} from '@bugsee/trackers/node';
import { strFromU8, unzipSync } from '@bugsee/util';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { hashAppToken } from './data-location';
import { type SystemProbe, SystemProbeToken } from './environment';
import type { HangLevel } from './event-loop-watchdog';
import { type BugseeLaunchOptions, launch, launchCore, type NodeRuntime, relaunch } from './launch';
import { createNodeRequestContextStore, RequestContextStoreToken } from './request-context-store';
import { createNodeSystemTraceProducers } from './trace-producers';

/** A test-only contributed service token (an "extension"). */
const DemoExtToken = serviceToken<{ storeIsRegistered: boolean }>('demoExt');

// --- fakes -------------------------------------------------------------------------------------

function fakeProcess(onExit?: (code?: number) => void) {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const exit = vi.fn(onExit);
  const kill = vi.fn();
  const written: string[] = [];
  const deferred: Array<() => void> = [];
  const proc: NodeRuntime = {
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return proc;
    },
    off(event: string, listener: (...args: unknown[]) => void) {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((l) => l !== listener),
      );
      return proc;
    },
    // Modelled because the process POLICY depends on both: `listeners` is how the SDK tells the host's
    // handlers from its own (so it never exits a process the host meant to keep alive), and `stderr` is
    // where Node's suppressed default output has to be reproduced.
    listeners: (event: string) => [...(listeners.get(event) ?? [])],
    stderr: { write: (text: string) => written.push(text) },
    exit,
    kill,
    pid: process.pid,
    emit: (event: string, ...args: unknown[]) => {
      for (const l of [...(listeners.get(event) ?? [])]) l(...args);
    },
    nextTick: (callback: () => void) => deferred.push(callback),
  } as unknown as NodeRuntime;
  return {
    proc,
    /** What the SDK scheduled with `nextTick`. */
    deferred,
    exit,
    kill,
    stderr: written,
    /** Register a listener the SDK does NOT own, standing in for the host app's own handler. */
    addHostListener: (event: string) => {
      const list = listeners.get(event) ?? [];
      list.push(() => {});
      listeners.set(event, list);
    },
    fire: (event: string, ...args: unknown[]) => {
      for (const l of [...(listeners.get(event) ?? [])]) {
        l(...args);
      }
    },
    count: (event: string) => listeners.get(event)?.length ?? 0,
  };
}

// Wraps (never replaces) the registry accessor so a launch-level test can prove the opt-in disk producer is built
// through it. Behaviour is untouched: the spy forwards to the real function.
vi.mock('@bugsee/trackers/node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@bugsee/trackers/node')>();
  return { ...actual, storageTrackerFor: vi.fn(actual.storageTrackerFor) };
});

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

const fixedClock: Clock = { wallNow: () => 1000, monotonicNow: () => 0 };

const fakeScheduler = () => {
  const calls: Array<{ cb: () => void; ms: number }> = [];
  return {
    scheduler: {
      setInterval: (cb: () => void, ms: number) => {
        calls.push({ cb, ms });
        return `h${calls.length}`;
      },
      clearInterval: () => {},
    },
    calls,
  };
};

const jsonBody = (obj: unknown): Uint8Array => new Uint8Array(Buffer.from(JSON.stringify(obj)));
// A transport that satisfies the full upload path (session → issue → signed PUT) and records calls.
function uploadTransport() {
  const fn = vi.fn<HttpTransport>(async (url: string, _options: HttpRequestOptions = {}) => {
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
  return fn;
}

// The crash/rejection exit runs only AFTER the report flush settles (real async I/O), so how long it takes is load-dependent.
// `vi.waitFor` defaults to a 1 s budget, which a loaded CI runner overran (#443). Poll for the SAME outcome with a budget
// well inside the per-test timeout instead; a genuinely missing exit still fails, just later.
const waitForExit = (exit: ReturnType<typeof vi.fn>, timeout = 20_000) =>
  vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1), { timeout, interval: 10 });

// --- harness -----------------------------------------------------------------------------------

const clients: ReturnType<typeof launch>[] = [];
afterEach(async () => {
  // Stop every launched client so the console interceptor unpatches the global console.
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  for (const dir of privateDataDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  resetProcessTracker(); // the per-process ProcessTracker singleton must not carry one test's seams into the next
  resetStorageTracker(); // ...nor the StorageTracker's data dir / statfs seam
  vi.restoreAllMocks();
  // Reset the process Carrier so each test builds fresh interceptor singletons (default global path).
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

const launchTracked = (token: string, options: BugseeLaunchOptions) => {
  const client = launch(token, options);
  clients.push(client);
  return client;
};

// Common injected seams: deterministic, no real process / network / perf_hooks; network capture off
// so the real node:http / fetch globals are never patched in unit tests.
const baseOptions = (over: Partial<BugseeLaunchOptions> = {}): BugseeLaunchOptions => ({
  process: fakeProcess().proc,
  transport: uploadTransport(),
  systemProbe: probe,
  systemMetricsSampler: () => [{ name: 'process_memory_rss', value: 42 }],
  captureNetwork: false,
  captureRejectionOrigins: false, // never patch the real global Promise in a unit test; the rejection block opts in with a fake realm
  // Hang detection stays ON (its default) but never watches the REAL event loop: a loaded machine blocks a test's main thread past the
  // 3 s threshold, and the real watchdog then sent AppHang reports into tests that count uploads (reproduced: a 6 s block gave 3
  // uploads for 1). The hang tests inject their own watchdog.
  hangWatchdogFactory: () => ({ start() {}, stop() {} }),
  // A PRIVATE data folder per launch: without one every launch under 'tok' shares os.tmpdir()/bugsee/<hash of 'tok'>, which holds dead
  // instance subtrees of other runs (and other tests) that launch then RECOVERS, so a test counting uploads got 3 for 1 (2 in 9 runs).
  // A test about the default root or about 'memory' says so (`dataDir: undefined`, `dataRootBase`, `capturedDataStore`).
  ...('dataDir' in over || 'dataRootBase' in over || 'capturedDataStore' in over
    ? {}
    : { dataDir: privateDataDir() }),
  ...over,
});

const privateDataDirs: string[] = [];
function privateDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bugsee-launch-test-'));
  privateDataDirs.push(dir);
  return dir;
}

const drain = async (store: ReturnType<typeof createMemoryCaptureStore>, type: FileType) =>
  (await createCaptureExporter(store).drain()).get(type);

const memStore = () => createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY });

/** `type/mechanism` of every report created through `transport`. */
const issueTypes = (transport: ReturnType<typeof uploadTransport>): unknown[] =>
  transport.mock.calls
    .filter(([url]) => String(url).endsWith('/v2/issues'))
    .map(([, options]) => {
      const body = JSON.parse((options as HttpRequestOptions).body as string);
      return `${body.type}/${body.source.mechanism}`;
    });

// In-memory durable BundleStore + live map/put-log for assertions.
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
// A serialized pending bundle (as a prior crashed run would have left on disk).
const pendingBundle = (summary: string, reportId?: string): Uint8Array => {
  const request: RequestJson = {
    type: 'crash',
    summary,
    severity: Severity.Blocker,
    source: { type: 'crash', mechanism: 'uncaught' },
    created_on: '2026-05-29T00:00:00Z',
    environment: {
      platform: { type: 'node', version: '1' },
      runtime: { type: 'node', version: '' },
      sdk: { version: '0', type: 'javascript' },
    },
  };
  return serializeBundle({
    request,
    body: new Uint8Array([0x50, 0x4b, 1]),
    fileName: 'recovered.zip',
    // The incident this blob IS — the durable frame's own field, so recovery can reconcile it against a
    // still-pending report marker instead of reporting both.
    ...(reportId !== undefined ? { reportId } : {}),
  });
};

describe('launch', () => {
  it('returns a launched client', () => {
    const client = launchTracked('tok', baseOptions({ captureStore: memStore() }));
    expect(client.isLaunched()).toBe(true);
  });

  it('registers the HTTP transport as a resolvable service that internal-tags requests', async () => {
    const transport = uploadTransport();
    const client = launchTracked('tok', baseOptions({ transport, captureStore: memStore() }));
    const svc = client.getService(TransportToken); // the internal container resolves the node transport
    expect(typeof svc).toBe('function');
    await svc('https://x.test/v2/sessions', {});
    // The resolved service is the internal-tagged wrapper over the injected transport.
    const lastCall = transport.mock.calls.at(-1);
    expect((lastCall?.[1] as HttpRequestOptions).headers?.['x-bugsee-internal']).toBe('1');
  });

  it('registers the systemProbe and captureStore as resolvable container services', () => {
    const store = memStore();
    const client = launchTracked('tok', baseOptions({ systemProbe: probe, captureStore: store }));
    expect(client.getService(SystemProbeToken)).toBe(probe);
    expect(client.getService(CaptureStoreToken)).toBe(store);
  });

  it('wires a request-context store as both the node store service and the core context provider', () => {
    const client = launchTracked(
      'tok',
      baseOptions({ captureStore: memStore(), detectHangs: false }),
    );
    const store = client.getService(RequestContextStoreToken);
    expect(typeof store.run).toBe('function');
    expect(typeof store.setUser).toBe('function');
    // The SAME instance is the core ContextProvider that feeds the aggregator/report merge.
    expect(client.getService(ContextProviderToken)).toBe(store);
  });

  it("hands the launch's onError to the default request-context store (a refused write is told, not thrown)", () => {
    const errors: unknown[] = [];
    const client = launchTracked(
      'tok',
      baseOptions({ captureStore: memStore(), detectHangs: false, onError: (e) => errors.push(e) }),
    );
    const store = client.getService(RequestContextStoreToken);
    store.run(Object.freeze({ contextId: 'c' }), () => {
      expect(() => store.setAttribute('k', 'v')).not.toThrow();
    });
    expect(errors.filter((e) => e instanceof TypeError)).toHaveLength(1);
  });

  it('honors an injected requestContextStore override', () => {
    const custom = createNodeRequestContextStore();
    const client = launchTracked(
      'tok',
      baseOptions({ captureStore: memStore(), detectHangs: false, requestContextStore: custom }),
    );
    expect(client.getService(RequestContextStoreToken)).toBe(custom);
    expect(client.getService(ContextProviderToken)).toBe(custom);
  });

  it('registers bundleStore + chunkStorage as services in file-backed (dataDir) mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-di-'));
    const client = launchTracked('tok', baseOptions({ dataDir: dir }));
    expect(typeof client.getService(BundleStoreToken).put).toBe('function');
    expect(typeof client.getService(ChunkStorageToken).append).toBe('function');
  });

  it('registers an injected bundleStore as the resolvable service (by identity)', () => {
    const { store } = bundleMemStore();
    const client = launchTracked(
      'tok',
      baseOptions({ bundleStore: store, captureStore: memStore() }),
    );
    expect(client.getService(BundleStoreToken)).toBe(store); // the exact instance the durable queue uses
  });

  it('does not register bundleStore/chunkStorage in in-memory mode', () => {
    // capturedDataStore: 'memory' → no on-disk location at all (disk is the default now), so neither the
    // durable bundle store nor the chunk medium is built/registered.
    const client = launchTracked(
      'tok',
      baseOptions({ captureStore: memStore(), capturedDataStore: 'memory' }),
    );
    expect(() => client.getService(BundleStoreToken)).toThrow();
    expect(() => client.getService(ChunkStorageToken)).toThrow();
  });

  it('runs a carrier-contributed service manifest against the launched container (auto-registration)', () => {
    // An "extension" contributes a manifest with NO knowledge of launch; its service wires itself from a
    // base service already in the internal container (DI), and is then resolvable like any other.
    contributeServiceManifest((internal) => {
      internal.addService(
        defineService(DemoExtToken, () => ({
          storeIsRegistered: internal.getService(CaptureStoreToken) !== undefined,
        })),
      );
    });
    const client = launchTracked('tok', baseOptions({ captureStore: memStore() }));
    expect(client.getService(DemoExtToken)).toEqual({ storeIsRegistered: true });
  });

  it('threads captureNetworkBodies to the fetch interceptor: bodies captured by default (clones)', async () => {
    const slot = globalThis as unknown as {
      fetch?: (i: unknown, init?: unknown) => Promise<unknown>;
    };
    const real = slot.fetch;
    const clone = vi.fn(() => ({ body: null }));
    slot.fetch = async () => ({
      status: 200,
      statusText: 'OK',
      redirected: false,
      headers: {},
      clone,
    });
    try {
      launchTracked('tok', baseOptions({ captureNetwork: true, captureStore: memStore() }));
      await (slot.fetch as (i: unknown) => Promise<unknown>)('https://x.test/');
      expect(clone).toHaveBeenCalled(); // captureNetworkBodies default true → response cloned for capture
    } finally {
      slot.fetch = real;
    }
  });

  it('threads captureNetworkBodies:false to the fetch interceptor: no body read (no clone)', async () => {
    const slot = globalThis as unknown as {
      fetch?: (i: unknown, init?: unknown) => Promise<unknown>;
    };
    const real = slot.fetch;
    const clone = vi.fn(() => ({ body: null }));
    slot.fetch = async () => ({
      status: 200,
      statusText: 'OK',
      redirected: false,
      headers: {},
      clone,
    });
    try {
      launchTracked(
        'tok',
        baseOptions({
          captureNetwork: true,
          captureNetworkBodies: false,
          captureStore: memStore(),
        }),
      );
      await (slot.fetch as (i: unknown) => Promise<unknown>)('https://x.test/');
      expect(clone).not.toHaveBeenCalled(); // option threaded through → interceptor skips the read
    } finally {
      slot.fetch = real;
    }
  });

  it('threads maxNetworkBodySize to the fetch interceptor: the read is bounded by the cap', async () => {
    // The interceptor's READ is bounded by maxNetworkBodySize (don't read more than needed). The
    // provider's gate would drop an over-cap body either way, so we assert the bound by counting how
    // many 1-byte chunks the clone stream was pulled for: cap 3 → ~4 pulls (stops early), not all 50.
    const slot = globalThis as unknown as {
      fetch?: (i: unknown, init?: unknown) => Promise<unknown>;
    };
    const real = slot.fetch;
    const TE = (
      globalThis as unknown as { TextEncoder: new () => { encode: (s: string) => Uint8Array } }
    ).TextEncoder;
    const RS = (globalThis as unknown as { ReadableStream: new (s: object) => unknown })
      .ReadableStream;
    let pulls = 0;
    slot.fetch = async () => ({
      status: 200,
      statusText: 'OK',
      redirected: false,
      headers: {
        forEach: (cb: (v: string, k: string) => void) => cb('text/plain', 'content-type'),
      },
      clone: () => ({
        body: new RS({
          pull(c: { enqueue: (x: unknown) => void; close: () => void }) {
            pulls += 1;
            if (pulls <= 50) {
              c.enqueue(new TE().encode('x')); // 1 byte per pull
            } else {
              c.close();
            }
          },
        }),
      }),
    });
    const store = memStore();
    try {
      launchTracked(
        'tok',
        baseOptions({ captureNetwork: true, maxNetworkBodySize: 3, captureStore: store }),
      );
      await (slot.fetch as (i: unknown) => Promise<unknown>)('https://x.test/');
      await new Promise<void>((r) =>
        (globalThis as unknown as { setTimeout: (cb: () => void, ms: number) => void }).setTimeout(
          r,
          0,
        ),
      );
      // cap 3 → reads 4 bytes then cancels. A non-threaded (default 20480) cap would drain all 50.
      expect(pulls).toBeLessThanOrEqual(5);
    } finally {
      slot.fetch = real;
    }
  });

  it('threads captureNetworkBodies to the node:http interceptor (off → no request-body amendment)', async () => {
    // Real loopback server: launch patches the real node:http; with captureNetworkBodies:false the
    // node:http interceptor must not capture the POST body (no override amendment).
    const server: Server = createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200);
        res.end('ok');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const store = memStore();
    try {
      launchTracked(
        'tok',
        baseOptions({ captureNetwork: true, captureNetworkBodies: false, captureStore: store }),
      );
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          `${origin}/x`,
          { method: 'POST', headers: { 'content-type': 'text/plain' } },
          (res) => {
            res.on('data', () => {});
            res.on('end', () => resolve());
          },
        );
        req.on('error', reject);
        req.end('a body');
      });
      await new Promise((resolve) => setImmediate(resolve));
      const overrides = (await drain(store, 'network'))?.filter(
        (e) => (e.data as { override?: boolean }).override === true,
      );
      expect(overrides ?? []).toEqual([]); // captureNetworkBodies:false threaded → no body captured
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('captures a node:http request body by default (captureNetworkBodies on)', async () => {
    const server: Server = createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200);
        res.end('ok');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const store = memStore();
    try {
      launchTracked('tok', baseOptions({ captureNetwork: true, captureStore: store }));
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          `${origin}/x`,
          { method: 'POST', headers: { 'content-type': 'text/plain' } },
          (res) => {
            res.on('data', () => {});
            res.on('end', () => resolve());
          },
        );
        req.on('error', reject);
        req.end('small body');
      });
      await new Promise((resolve) => setImmediate(resolve));
      const bodies = (await drain(store, 'network'))?.map(
        (e) => (e.data as { custom?: { body?: string } }).custom?.body,
      );
      expect(bodies).toContain('small body'); // node:http capture works end-to-end through launch
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  describe('a relaunch applies the CURRENT launch body policy to the node:http interceptor singleton (#839)', () => {
    /** One loopback POST through the real (patched) node:http; resolves with the request body the capture recorded. */
    async function postAndRead(
      options: Partial<BugseeLaunchOptions>,
      body: string,
      relaunchFrom?: Partial<BugseeLaunchOptions>,
    ): Promise<{ body: string | undefined; reason: string | undefined; read: boolean }> {
      const server: Server = createServer((req, res) => {
        req.on('data', () => {});
        req.on('end', () => {
          res.writeHead(200);
          res.end('ok');
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        if (relaunchFrom !== undefined) {
          // the FIRST launch: it creates the process-singleton interceptor with its policy, then stops
          const first = launchTracked(
            'tok',
            baseOptions({ captureNetwork: true, captureStore: memStore(), ...relaunchFrom }),
          );
          await first.stop();
        }
        const store = memStore();
        launchTracked(
          'tok',
          baseOptions({ captureNetwork: true, captureStore: store, ...options }),
        );
        await new Promise<void>((resolve, reject) => {
          const req = http.request(
            `${origin}/x`,
            { method: 'POST', headers: { 'content-type': 'text/plain' } },
            (res) => {
              res.on('data', () => {});
              res.on('end', () => resolve());
            },
          );
          req.on('error', reject);
          req.end(body);
        });
        await new Promise((resolve) => setImmediate(resolve));
        const sent = (await drain(store, 'network'))?.find(
          (e) => (e.data as { override?: boolean }).override === true,
        )?.data as { custom?: { body?: string; no_body_reason?: string } } | undefined;
        return {
          body: sent?.custom?.body,
          reason: sent?.custom?.no_body_reason,
          read: sent !== undefined,
        };
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    }

    it('on -> off: the relaunch that turns bodies OFF captures none (a privacy fail-open otherwise)', async () => {
      const seen = await postAndRead({ captureNetworkBodies: false }, 'secret body', {
        captureNetworkBodies: true,
      });
      expect(seen.body).toBeUndefined();
      expect(seen.read).toBe(false); // not merely a blanked body: the interceptor never read one
    });

    it('off -> on: the relaunch that turns bodies ON captures them', async () => {
      const seen = await postAndRead({ captureNetworkBodies: true }, 'now captured', {
        captureNetworkBodies: false,
      });
      expect(seen.body).toBe('now captured');
    });

    it('a smaller read limit on the relaunch is honored (over-cap is dropped)', async () => {
      const seen = await postAndRead({ maxNetworkBodySize: 5 }, 'way too long', {
        maxNetworkBodySize: 1000,
      });
      expect(seen.body).toBeUndefined();
      expect(seen.reason).toBe('size_too_large');
    });

    it('a larger read limit on the relaunch is honored', async () => {
      const seen = await postAndRead({ maxNetworkBodySize: 1000 }, 'way too long', {
        maxNetworkBodySize: 5,
      });
      expect(seen.body).toBe('way too long');
    });

    it('a relaunch that states nothing gets the defaults, not the previous launch policy', async () => {
      const seen = await postAndRead({}, 'default policy', { captureNetworkBodies: false });
      expect(seen.body).toBe('default policy');
    });
  });

  it('captures console output as log entries (captureLogs default on)', async () => {
    const store = memStore();
    launchTracked('tok', baseOptions({ captureStore: store }));
    console.log('hello-from-launch-test');
    const logs = await drain(store, 'log');
    expect(logs?.some((e) => JSON.stringify(e.data).includes('hello-from-launch-test'))).toBe(true);
  });

  it('applies a log filter set on the returned client (facade → carrier service → pipeline)', async () => {
    const store = memStore();
    const client = launchTracked('tok', baseOptions({ captureStore: store })); // global carrier
    client.setLogEventFilter((e) => ({ ...e, message: e.message.replace('secret', '***') }));
    console.log('my secret data');
    const logs = await drain(store, 'log');
    expect(logs?.some((e) => JSON.stringify(e.data).includes('***'))).toBe(true);
    expect(logs?.some((e) => JSON.stringify(e.data).includes('secret'))).toBe(false);
  });

  it('does not capture console output when captureLogs is disabled', async () => {
    const store = memStore();
    launchTracked('tok', baseOptions({ captureStore: store, captureLogs: false }));
    console.log('not-captured-by-launch-test');
    expect(await drain(store, 'log')).toBeUndefined(); // console never patched → no log stream
  });

  it('records the process_started system event on launch', async () => {
    const store = memStore();
    launchTracked('tok', baseOptions({ captureStore: store }));
    const events = await drain(store, 'events.system');
    expect(events?.map((e) => (e.data as { name: string }).name)).toContain('process_started');
  });

  describe('gc system event (C15)', () => {
    // Seeds the per-process ProcessTracker singleton (the one launch resolves) with a fake GC source + timer.
    const seedGc = () => {
      const fs = fakeScheduler();
      const calls: string[] = [];
      let interval = { count: 2, pauseMs: 5, maxPauseMs: 4 };
      processTrackerFor({
        scheduler: fs.scheduler,
        gc: {
          start: () => void calls.push('start'),
          stop: () => void calls.push('stop'),
          read: () => interval,
        },
      });
      return {
        calls,
        tick: () => fs.calls.at(-1)?.cb(),
        set: (i: typeof interval) => (interval = i),
      };
    };

    it('a default launch records `gc` in events.system from the shared tracker (quiet intervals write nothing)', async () => {
      const store = memStore();
      const gc = seedGc();
      launchTracked('tok', baseOptions({ captureStore: store }));
      expect(gc.calls).toEqual(['start']);
      gc.tick();
      gc.set({ count: 0, pauseMs: 0, maxPauseMs: 0 });
      gc.tick();
      const events = (await drain(store, 'events.system'))?.map(
        (e) => e.data as { name: string; params?: unknown },
      );
      expect(
        events?.filter((e) => e.name === 'gc').map(({ name, params }) => ({ name, params })),
      ).toEqual([{ name: 'gc', params: { count: 2, pauseMs: 5, maxPauseMs: 4 } }]);
    });

    it('a failing gc subscription is reported to the launch onError (the shared tracker reports through it)', () => {
      const fs = fakeScheduler();
      processTrackerFor({
        scheduler: fs.scheduler,
        gc: {
          start: () => {
            throw new Error('observer refused');
          },
          stop: () => {},
          read: () => undefined,
        },
      });
      const errors: unknown[] = [];
      // caller-supplied producers: nothing else hands this launch's reporter to the shared tracker
      launchTracked(
        'tok',
        baseOptions({
          systemMetricsSampler: undefined,
          systemTraceProducers: [],
          onError: (e) => void errors.push(e),
        }),
      );
      expect(errors.map((e) => (e as Error).message)).toContain('observer refused');
    });

    it('a throwing events listener is reported to the launch onError (the node events source is wired to it)', () => {
      const errors: unknown[] = [];
      launchTracked(
        'tok',
        baseOptions({
          onError: (e) => void errors.push(e),
          wrapSystemEventsSource: (inner) => {
            inner.on('event', () => {
              throw new Error('listener boom');
            });
            return inner;
          },
        }),
      );
      expect(errors.map((e) => (e as Error).message)).toContain('listener boom');
    });

    it('captureSystemEvents:false never arms the GC observer', async () => {
      const gc = seedGc();
      const client = launchTracked('tok', baseOptions({ captureSystemEvents: false }));
      expect(gc.calls).toEqual([]);
      await client.stop();
      expect(gc.calls).toEqual([]);
    });

    it('client.stop() releases the GC observer', async () => {
      const gc = seedGc();
      const client = launchTracked('tok', baseOptions());
      await client.stop();
      expect(gc.calls).toEqual(['start', 'stop']);
    });
  });

  describe('wrapSystemEventsSource (platform extension seam)', () => {
    type Src = import('@bugsee/capture').SystemEventSource;
    // A pass-through mux that also emits one extra event of its own; counts how often it is subscribed.
    const makeMux = (inner: Src, extra?: string) => {
      const listeners = new Set<(e: { name: string }) => void>();
      const calls = { on: 0, off: 0, offInner: undefined as (() => void) | undefined };
      const mux = {
        on: (name: 'event', l: (e: { name: string }) => void) => {
          calls.on++;
          listeners.add(l);
          calls.offInner = inner.on(name, (e) => l(e));
          if (extra !== undefined) l({ name: extra });
          return () => {
            calls.off++;
            listeners.delete(l);
            calls.offInner?.();
          };
        },
      } as unknown as Src;
      return { mux, calls, listeners };
    };

    it('lets the platform wrap the node events source; the provider consumes the wrapper', async () => {
      const store = memStore();
      let seenInner: Src | undefined;
      let made: ReturnType<typeof makeMux> | undefined;
      launchTracked(
        'tok',
        baseOptions({
          captureStore: store,
          wrapSystemEventsSource: (inner) => {
            seenInner = inner;
            made = makeMux(inner, 'platform_event');
            return made.mux;
          },
        }),
      );
      const names = (await drain(store, 'events.system'))?.map(
        (e) => (e.data as { name: string }).name,
      );
      expect(seenInner).toBeDefined();
      expect(made?.calls.on).toBe(1);
      expect(names).toContain('platform_event');
      expect(names?.filter((n) => n === 'process_started')).toHaveLength(1); // the node source still runs, once
    });

    it('captureSystemEvents:false: the wrapper is built but NEVER subscribed (no extra node handlers either)', async () => {
      const counts = (fp: ReturnType<typeof fakeProcess>) =>
        ['SIGTERM', 'SIGINT', 'warning', 'beforeExit', 'exit'].map((e) => fp.count(e));
      const plain = fakeProcess();
      const plainClient = launchTracked(
        'tok',
        baseOptions({ process: plain.proc, captureSystemEvents: false }),
      );
      const baseline = counts(plain); // read while live: stop() removes the handlers again
      await plainClient.stop();
      delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;

      const fp = fakeProcess();
      let made: ReturnType<typeof makeMux> | undefined;
      launchTracked(
        'tok',
        baseOptions({
          process: fp.proc,
          captureSystemEvents: false,
          wrapSystemEventsSource: (inner) => {
            made = makeMux(inner, 'platform_event');
            return made.mux;
          },
        }),
      );
      expect(made).toBeDefined();
      expect(made?.calls.on).toBe(0);
      // identical to the launch without a wrapper: the node source's handlers were never installed
      expect(counts(fp)).toEqual(baseline);
      // and enabling events DOES add them (the baseline above is not vacuous)
      delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
      const on = fakeProcess();
      launchTracked('tok2', baseOptions({ process: on.proc, wrapSystemEventsSource: (i) => i }));
      expect(on.count('warning')).toBe((counts(fp)[2] ?? 0) + 1);
    });

    it('client.stop() releases the wrapper subscription', async () => {
      let made: ReturnType<typeof makeMux> | undefined;
      const client = launchTracked(
        'tok',
        baseOptions({
          wrapSystemEventsSource: (inner) => {
            made = makeMux(inner);
            return made.mux;
          },
        }),
      );
      expect(made?.calls.off).toBe(0);
      await client.stop();
      expect(made?.calls.off).toBe(1);
    });

    it('a throwing wrap factory is reported and the plain node source is used', async () => {
      const store = memStore();
      const boom = new Error('wrap');
      const onError = vi.fn();
      launchTracked(
        'tok',
        baseOptions({
          captureStore: store,
          onError,
          wrapSystemEventsSource: () => {
            throw boom;
          },
        }),
      );
      expect(onError).toHaveBeenCalledWith(boom);
      const names = (await drain(store, 'events.system'))?.map(
        (e) => (e.data as { name: string }).name,
      );
      expect(names).toContain('process_started');
    });
  });

  it('takes an initial system-traces sample from the injected sampler', async () => {
    const store = memStore();
    launchTracked('tok', baseOptions({ captureStore: store }));
    const traces = await drain(store, 'traces.system');
    expect(traces?.map((e) => (e.data as { name: string }).name)).toContain('process_memory_rss');
  });

  it('does not capture system traces when disabled', async () => {
    const store = memStore();
    launchTracked('tok', baseOptions({ captureStore: store, captureSystemTraces: false }));
    expect(await drain(store, 'traces.system')).toBeUndefined();
  });

  it('delivers the crash bundle BEFORE exiting on uncaughtException (ordering)', async () => {
    const order: string[] = [];
    // Awaited as the signal itself. A vi.waitFor on it gave up after its 1 s wall-clock budget on a loaded runner (the crash path
    // assembles, compresses and checksums the bundle: 1727 ms in CI run 48533911114) before the exit it waited for had happened.
    let exited!: () => void;
    const exit = new Promise<void>((resolve) => {
      exited = resolve;
    });
    const fp = fakeProcess(() => {
      order.push('exit');
      exited();
    });
    // Record when the signed PUT (the bundle delivery) reaches the transport, relative to exit.
    const transport = vi.fn<HttpTransport>(async (url: string) => {
      if (url.endsWith('/v2/sessions')) {
        return { status: 200, headers: {}, body: jsonBody({ access_token: 'a' }) };
      }
      if (url.endsWith('/v2/issues')) {
        return {
          status: 200,
          headers: {},
          body: jsonBody({ endpoint: 'https://s3.test/put', issueId: 'i1', recordingId: 'r1' }),
        };
      }
      order.push('put');
      return { status: 200, headers: {}, body: new Uint8Array() } satisfies HttpResponse;
    });
    launchTracked(
      'tok',
      // The crash flush is bounded (default 3 s) and exits when the bound elapses, delivered or not: on a runner slower than that the
      // exit would legitimately come first. This test is about the order when delivery CAN finish, so the bound is out of its way.
      baseOptions({
        process: fp.proc,
        transport,
        captureStore: memStore(),
        shutdownTimeoutMs: 60_000,
      }),
    );
    fp.fire('uncaughtException', new Error('boom'));
    await exit;
    expect(fp.exit).toHaveBeenCalledWith(1);
    expect(order).toEqual(['put', 'exit']); // bundle delivered, THEN exit — not the reverse / parallel
  });

  // The ordering test above takes the bound out of its way; this pins the DEFAULT bound itself (3 s), observed through the flush
  // deadline timer it creates rather than through how long anything took.
  it('bounds the crash flush by 3 s when shutdownTimeoutMs is not given', async () => {
    let exited!: () => void;
    const exit = new Promise<void>((resolve) => {
      exited = resolve;
    });
    const fp = fakeProcess(() => exited());
    launchTracked('tok', baseOptions({ process: fp.proc, captureStore: memStore() }));
    const real = globalThis.setTimeout;
    const delays: Array<number | undefined> = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((cb: () => void, ms?: number) => {
      delays.push(ms);
      return real(cb, ms);
    }) as unknown as typeof setTimeout);
    fp.fire('uncaughtException', new Error('boom'));
    await exit;
    expect(fp.exit).toHaveBeenCalledWith(1);
    expect(delays).toContain(3_000);
  });

  it('an error logged with logException and rethrown to uncaughtException is ONE report, upgraded to the crash it was, and still exits 1', async () => {
    const fp = fakeProcess();
    const transport = uploadTransport();
    const client = launchTracked(
      'tok',
      baseOptions({ process: fp.proc, transport, captureStore: memStore() }),
    );
    const error = new Error('logged then rethrown');
    void client.logException(error);
    fp.fire('uncaughtException', error); // the SAME object reaches the detector
    await waitForExit(fp.exit);
    const issues = transport.mock.calls.filter(([url]) => url.endsWith('/v2/issues'));
    expect(issues).toHaveLength(1);
    expect(JSON.parse((issues[0]?.[1] as HttpRequestOptions).body as string)).toMatchObject({
      summary: 'logged then rethrown',
      type: 'crash',
      source: { type: 'crash', mechanism: 'uncaught' },
    });
  });

  it('a logged error rethrown to uncaughtException in a SURVIVING process is ONE report, filed as an error, not a crash', async () => {
    const fp = fakeProcess();
    fp.addHostListener('uncaughtException');
    const transport = uploadTransport();
    const client = launchTracked(
      'tok',
      baseOptions({ process: fp.proc, transport, captureStore: memStore() }),
    );
    const error = new Error('logged then rethrown, survived');
    void client.logException(error);
    fp.fire('uncaughtException', error); // the SAME object reaches the detector
    await client.flush();
    const issues = transport.mock.calls.filter(([url]) => String(url).endsWith('/v2/issues'));
    expect(issues).toHaveLength(1);
    expect(JSON.parse((issues[0]?.[1] as HttpRequestOptions).body as string)).toMatchObject({
      summary: 'logged then rethrown, survived',
      type: 'error',
    });
    expect(fp.exit).not.toHaveBeenCalled();
    const put = transport.mock.calls.find(([u]) => u === 'https://s3.test/put');
    const crash = JSON.parse(
      strFromU8(
        unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array)['crash.json'] as Uint8Array,
      ),
    ) as { handled: boolean };
    expect(crash.handled).toBe(false); // flipped from the logged (handled) state
  });

  it('installs the crash handler but does not exit when exitOnUncaught is false', async () => {
    const fp = fakeProcess();
    const transport = uploadTransport();
    launchTracked(
      'tok',
      baseOptions({ process: fp.proc, transport, captureStore: memStore(), exitOnUncaught: false }),
    );
    // The launch crash handler is installed alongside the uncaught detection provider (2 listeners);
    // deleting the handler would drop this to 1, so this pins the handler's presence.
    expect(fp.count('uncaughtException')).toBe(2);
    fp.fire('uncaughtException', new Error('boom'));
    await vi.waitFor(() => expect(transport.mock.calls.length).toBeGreaterThanOrEqual(3), {
      timeout: 20_000, // the crash report build alone took 1.7 s on a loaded runner (see above); default 1 s is not a bound
      interval: 10,
    });
    expect(fp.exit).not.toHaveBeenCalled();
  });

  // "Crash" means the process died (#679): the type of an uncaught exception is decided from whether the process will exit.
  describe('an uncaught exception is a crash only when the process will end', () => {
    const filed = async (
      extra: Partial<BugseeLaunchOptions>,
      hostListener: boolean,
    ): Promise<Record<string, unknown>> => {
      const fp = fakeProcess();
      if (hostListener) fp.addHostListener('uncaughtException');
      const transport = uploadTransport();
      const client = launchTracked(
        'tok',
        baseOptions({ process: fp.proc, transport, captureStore: memStore(), ...extra }),
      );
      fp.fire('uncaughtException', new Error('classify me'));
      await client.flush();
      const issues = transport.mock.calls.filter(([url]) => String(url).endsWith('/v2/issues'));
      expect(issues).toHaveLength(1);
      return JSON.parse((issues[0]?.[1] as HttpRequestOptions).body as string);
    };

    it('default options, no host listener: the SDK ends the process, so a crash', async () => {
      expect(await filed({}, false)).toMatchObject({
        type: 'crash',
        source: { type: 'crash', mechanism: 'uncaught' },
      });
    });

    it('a host uncaughtException listener: the process survives, so an unhandled error', async () => {
      expect(await filed({}, true)).toMatchObject({
        type: 'error',
        source: { type: 'error', mechanism: 'uncaught' },
      });
    });

    it('exitOnUncaught:false: the process survives, so an unhandled error', async () => {
      expect(await filed({ exitOnUncaught: false }, false)).toMatchObject({
        type: 'error',
        source: { type: 'error', mechanism: 'uncaught' },
      });
    });
  });

  // #691: the host's own listener logs and then ends the process. The report started as a surviving error; on a non-zero exit it is the
  // crash it was, if assembly has not read it yet.
  describe('a host uncaughtException listener that then ends the process', () => {
    const setup = () => {
      const fp = fakeProcess();
      fp.addHostListener('uncaughtException');
      const transport = uploadTransport();
      const client = launchTracked(
        'tok',
        baseOptions({ process: fp.proc, transport, captureStore: memStore() }),
      );
      return { fp, transport, client };
    };

    it('exit code 1 right after: ONE report, filed as the crash', async () => {
      const { fp, transport, client } = setup();
      fp.fire('uncaughtException', new Error('logged, then process.exit(1)'));
      fp.fire('exit', 1);
      await client.flush();
      expect(issueTypes(transport)).toEqual(['crash/uncaught']);
    });

    it('a non-zero exitCode counts like process.exit(1)', async () => {
      const { fp, transport, client } = setup();
      fp.fire('uncaughtException', new Error('exitCode 3'));
      fp.fire('exit', 3);
      await client.flush();
      expect(issueTypes(transport)).toEqual(['crash/uncaught']);
    });

    it('an exit later than the window (by the launch clock) is not this exception’s death', async () => {
      let now = 0;
      const fp = fakeProcess();
      fp.addHostListener('uncaughtException');
      const transport = uploadTransport();
      const client = launchTracked(
        'tok',
        baseOptions({
          process: fp.proc,
          transport,
          captureStore: memStore(),
          clock: { wallNow: () => 1000, monotonicNow: () => now },
        }),
      );
      fp.fire('uncaughtException', new Error('late exit'));
      now = 60_000;
      fp.fire('exit', 1);
      await client.flush();
      expect(issueTypes(transport)).toEqual(['error/uncaught']);
    });

    it('exit code 0: the process left cleanly, the report stays an error', async () => {
      const { fp, transport, client } = setup();
      fp.fire('uncaughtException', new Error('logged, then process.exit(0)'));
      fp.fire('exit', 0);
      await client.flush();
      expect(issueTypes(transport)).toEqual(['error/uncaught']);
    });

    it('a report already read for upload stays an error: no second report, no rewrite', async () => {
      const { fp, transport, client } = setup();
      fp.fire('uncaughtException', new Error('long since reported'));
      await client.flush();
      fp.fire('exit', 1);
      await client.flush();
      expect(issueTypes(transport)).toEqual(['error/uncaught']);
    });

    it('the SDK\u2019s own rejection exit (after its flush has read the report) does not upgrade an earlier survived uncaught', async () => {
      const fp: ReturnType<typeof fakeProcess> = fakeProcess((code) => fp.fire('exit', code));
      fp.addHostListener('uncaughtException');
      // On Bun a rejection is not raised as an uncaughtException, so the host's listener for that does not keep the process alive.
      Object.assign(fp.proc, { versions: { bun: '1.5.0' } });
      const transport = uploadTransport();
      launchTracked('tok', baseOptions({ process: fp.proc, transport, captureStore: memStore() }));
      fp.fire('uncaughtException', new Error('survived'));
      fp.fire('unhandledRejection', new Error('then a rejection ends it'));
      await waitForExit(fp.exit);
      expect([...issueTypes(transport)].sort()).toEqual([
        'error/uncaught',
        'error/unhandledrejection',
      ]);
    });

    it('the SDK’s own exit never upgrades, even for a report its timed-out flush left unread', async () => {
      const fp: ReturnType<typeof fakeProcess> = fakeProcess((code) => fp.fire('exit', code));
      fp.addHostListener('uncaughtException');
      // On Bun a rejection is not raised as an uncaughtException, so the host's listener for that does not keep the process alive.
      Object.assign(fp.proc, { versions: { bun: '1.5.0' } });
      // Every upload hangs: the rejection's flush times out, and the survived exception queued behind it is still unread at the exit.
      let release: () => void = () => {};
      const gate = new Promise<HttpResponse>((resolve) => {
        release = () => resolve({ status: 400, headers: {}, body: new Uint8Array() });
      });
      const hung = vi.fn<HttpTransport>(() => gate);
      const client = launchTracked(
        'tok',
        baseOptions({
          process: fp.proc,
          transport: hung,
          captureStore: memStore(),
          shutdownTimeoutMs: 50,
        }),
      );
      const seen: string[] = [];
      client.setReportHandler({
        before: (request) => {
          seen.push(`${request.report.type}/${request.source.mechanism}`);
          return request;
        },
      });
      fp.fire('unhandledRejection', new Error('ends the process'));
      fp.fire('uncaughtException', new Error('survived, queued behind it'));
      await waitForExit(fp.exit);
      expect(seen).toEqual(['error/unhandledrejection', 'error/uncaught']); // never asked again as a crash
      release(); // let the uploads fail, so the harness's stop() drains
      await client.stop(2000);
    });

    it('stop() removes the exit hook', async () => {
      const { fp, client } = setup();
      expect(fp.count('exit')).toBeGreaterThan(0);
      await client.stop();
      expect(fp.count('exit')).toBe(0);
    });
  });

  // The SDK must not change how the host process lives and dies.
  it('reproduces Node’s crash for an unhandled rejection: prints and exits 1', async () => {
    // Registering ANY unhandledRejection listener disables Node's default (throw, exit 1) — so a passive
    // reporting listener turned a crashing service into one that kept running and reported SUCCESS to
    // systemd/k8s/CI.
    const fp = fakeProcess();
    launchTracked('tok', baseOptions({ process: fp.proc, captureStore: memStore() }));
    fp.fire('unhandledRejection', new Error('rejected'));
    await waitForExit(fp.exit);
    expect(fp.stderr.join('')).toContain('rejected');
  });

  it('stays alive on `warn`, printing but not exiting (Sentry’s default)', async () => {
    const fp = fakeProcess();
    launchTracked(
      'tok',
      baseOptions({ process: fp.proc, captureStore: memStore(), unhandledRejections: 'warn' }),
    );
    fp.fire('unhandledRejection', new Error('rejected'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fp.exit).not.toHaveBeenCalled();
    expect(fp.stderr.join('')).toContain('rejected');
  });

  // The exit code must be what the process would have had without the SDK. It is set as the event is handled, not only by the
  // `exit()` after the flush: Bun runs the handler once the event loop has drained and ends the process there and then (exit code 0).
  describe('the exit code of a fatal event', () => {
    const exitCodeOf = (fp: ReturnType<typeof fakeProcess>): unknown =>
      (fp.proc as { exitCode?: unknown }).exitCode;
    const start = (
      fp: ReturnType<typeof fakeProcess>,
      overrides: Partial<BugseeLaunchOptions> = {},
    ) =>
      launchTracked(
        'tok',
        baseOptions({ process: fp.proc, captureStore: memStore(), ...overrides }),
      );
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    const argv = (fp: ReturnType<typeof fakeProcess>, mode: string) => {
      Object.assign(fp.proc, { execArgv: [`--unhandled-rejections=${mode}`] });
    };

    it.each([
      'unhandledRejection',
      'uncaughtException',
    ])('is 1 as soon as the %s is handled, over one the application had set', async (event) => {
      const fp = fakeProcess();
      Object.assign(fp.proc, { exitCode: 3 });
      start(fp);
      fp.fire(event, new Error('boom'));
      expect(exitCodeOf(fp)).toBe(1); // before the flush: exit() has not been reached
      expect(fp.exit).not.toHaveBeenCalled();
      await waitForExit(fp.exit);
    });

    it.each([
      ['unhandledRejection', {}],
      ['uncaughtException', {}],
    ])('is left alone when the host handles %s itself', async (event) => {
      const fp = fakeProcess();
      fp.addHostListener(event);
      argv(fp, 'warn-with-error-code');
      start(fp);
      fp.fire(event, new Error('boom'));
      await settle();
      expect(exitCodeOf(fp)).toBeUndefined();
    });

    it('is left alone with exitOnUncaught: false', async () => {
      const fp = fakeProcess();
      start(fp, { exitOnUncaught: false });
      fp.fire('uncaughtException', new Error('boom'));
      await settle();
      expect(exitCodeOf(fp)).toBeUndefined();
    });

    it.each([
      ['under unhandledRejections: warn', 'throw', { unhandledRejections: 'warn' as const }],
      ['under --unhandled-rejections=warn', 'warn', {}],
      ['under --unhandled-rejections=none', 'none', {}],
    ])('is left alone %s', async (_label, mode, overrides) => {
      const fp = fakeProcess();
      argv(fp, mode);
      start(fp, overrides);
      fp.fire('unhandledRejection', new Error('rejected'));
      await settle();
      expect(exitCodeOf(fp)).toBeUndefined();
      expect(fp.exit).not.toHaveBeenCalled();
    });

    it.each([
      'preserve',
      'warn',
    ] as const)('is 1 under --unhandled-rejections=warn-with-error-code, without an exit (%s)', async (unhandledRejections) => {
      const fp = fakeProcess();
      argv(fp, 'warn-with-error-code');
      start(fp, { unhandledRejections });
      fp.fire('unhandledRejection', new Error('rejected'));
      await settle();
      expect(exitCodeOf(fp)).toBe(1);
      expect(fp.exit).not.toHaveBeenCalled();
    });

    // `process.exit` in a worker ends the thread without an `error` event: the parent would take the crash for a clean exit.
    describe('in a worker thread', () => {
      const worker = (runtime: Record<string, unknown> = {}) => {
        const fp = fakeProcess();
        Object.assign(fp.proc, { isMainThread: false, ...runtime });
        return fp;
      };
      /** What the SDK throws out of the worker once it has something scheduled. */
      const thrownOut = async (fp: ReturnType<typeof fakeProcess>): Promise<unknown> => {
        await vi.waitFor(() => expect(fp.deferred).toHaveLength(1), { timeout: 20_000 });
        try {
          fp.deferred[0]?.();
        } catch (thrown) {
          return thrown;
        }
        throw new Error('nothing was thrown');
      };

      it.each([
        ['an Error', new Error('boom')],
        ['a plain object', { k: 1 }],
        ['a string', 'boom'],
        ['undefined', undefined],
      ])('throws %s out again, the value itself, and does not call exit', async (_label, value) => {
        const fp = worker();
        start(fp);
        fp.fire('uncaughtException', value);
        expect(exitCodeOf(fp)).toBe(1);
        expect(fp.deferred).toHaveLength(0); // not before the flush
        expect(await thrownOut(fp)).toBe(value);
        expect(fp.exit).not.toHaveBeenCalled();
      });

      it('has no listener of its own left when it throws, so nothing reports it again', async () => {
        const fp = worker();
        start(fp);
        expect(fp.count('uncaughtException')).toBeGreaterThan(0);
        fp.fire('uncaughtException', new Error('boom'));
        await thrownOut(fp);
        expect(fp.count('uncaughtException')).toBe(0);
      });

      it('throws once, the first fatal value', async () => {
        const fp = worker();
        start(fp);
        const first = new Error('first');
        fp.fire('uncaughtException', first);
        fp.fire('uncaughtException', new Error('second'));
        fp.fire('unhandledRejection', new Error('third'));
        expect(await thrownOut(fp)).toBe(first);
        await settle();
        expect(fp.deferred).toHaveLength(1);
      });

      it('throws a rejection as Node raises it', async () => {
        const fp = worker();
        start(fp);
        fp.fire('unhandledRejection', 'rejected');
        const thrown = (await thrownOut(fp)) as Error & { code?: string };
        expect(thrown.code).toBe('ERR_UNHANDLED_REJECTION');
        expect(thrown.message).toContain('the reason "rejected"');
        expect(fp.exit).not.toHaveBeenCalled();
      });

      it('throws a rejection reason as it is in Bun, which wraps none', async () => {
        const fp = worker({ versions: { bun: '1.3.0' } });
        start(fp);
        fp.fire('unhandledRejection', 'rejected');
        expect(await thrownOut(fp)).toBe('rejected');
      });

      it('takes off a listener added during the flush, which would never have seen it', async () => {
        const fp = worker();
        start(fp);
        const seen: unknown[] = [];
        fp.fire('uncaughtException', new Error('boom'));
        fp.proc.on('uncaughtException', (error: unknown) => seen.push(error));
        await thrownOut(fp);
        expect(fp.count('uncaughtException')).toBe(0);
        expect(seen).toEqual([]);
      });

      // Bun hands no rejection to `uncaughtException`: the listener is there and the thread still ends.
      it('throws a rejection past the app’s uncaughtException listener in Bun', async () => {
        const fp = worker({ versions: { bun: '1.3.0' } });
        fp.addHostListener('uncaughtException');
        start(fp);
        const reason = new Error('rejected');
        fp.fire('unhandledRejection', reason);
        expect(await thrownOut(fp)).toBe(reason);
        expect(fp.count('uncaughtException')).toBe(0);
        expect(fp.exit).not.toHaveBeenCalled();
      });

      it('throws out what a listener threw on a handed-over rejection, and files that as the crash', async () => {
        const fp = worker();
        const transport = uploadTransport();
        start(fp, { transport });
        const failure = new Error('the handler failed');
        fp.proc.on('uncaughtException', () => {
          throw failure;
        });
        fp.fire('unhandledRejection', new Error('rejected'));
        fp.deferred.shift()?.(); // the handover
        expect(exitCodeOf(fp)).toBe(1);
        const onExit = vi.fn();
        fp.proc.on('exit', onExit);
        expect(await thrownOut(fp)).toBe(failure);
        fp.fire('exit', 1); // Node runs no `exit` listener after a handler threw
        expect(onExit).not.toHaveBeenCalled();
        expect(issueTypes(transport)).toEqual(['crash/unhandledrejection']);
        expect(fp.exit).not.toHaveBeenCalled();
        expect(fp.stderr.join('')).toContain('the uncaughtException handler threw');
      });

      it('exits instead when a capture callback was set during the flush', async () => {
        const fp = worker();
        start(fp);
        fp.fire('uncaughtException', new Error('boom'));
        Object.assign(fp.proc, { hasUncaughtExceptionCaptureCallback: () => true });
        await waitForExit(fp.exit);
        expect(fp.deferred).toHaveLength(0);
      });

      it('keeps the thread alive, and throws only when the report is sent', async () => {
        const fp = worker();
        let release = (): void => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const backend = uploadTransport();
        const transport = vi.fn<HttpTransport>((url, options) =>
          gate.then(() => backend(url, options)),
        );
        start(fp, { transport, shutdownTimeoutMs: 15_000 });
        const set = vi.spyOn(globalThis, 'setInterval');
        const clear = vi.spyOn(globalThis, 'clearInterval');
        onTestFinished(() => {
          set.mockRestore();
          clear.mockRestore();
        });
        fp.fire('uncaughtException', new Error('boom'));
        const held = set.mock.calls.findIndex(([, ms]) => ms === 15_000);
        const timer = set.mock.results[held]?.value as NodeJS.Timeout;
        expect(timer.hasRef()).toBe(true);
        await vi.waitFor(() => expect(transport).toHaveBeenCalled(), { timeout: 5_000 });
        await settle();
        expect(clear).not.toHaveBeenCalledWith(timer);
        expect(fp.deferred).toHaveLength(0);
        release();
        await thrownOut(fp);
        expect(issueTypes(transport)).toEqual(['crash/uncaught']);
        expect(clear).toHaveBeenCalledWith(timer);
      }, 10_000); // well under the flush's own limit: it ends because the report went out

      // Without the SDK the thread is dead by then, and the parent has had its `error`.
      it('throws the value from an exit the application makes during the flush', () => {
        const fp = worker();
        start(fp);
        const value = new Error('boom');
        fp.fire('uncaughtException', value);
        expect(() => fp.fire('exit', 0)).toThrow(value);
        expect(fp.count('uncaughtException')).toBe(0);
        expect(exitCodeOf(fp)).toBe(1);
      });

      it('has taken that off again when it throws itself', async () => {
        const fp = worker();
        start(fp);
        fp.fire('uncaughtException', new Error('boom'));
        await thrownOut(fp);
        expect(() => fp.fire('exit', 1)).not.toThrow();
      });

      it('has taken it off again when it exits instead', async () => {
        const fp = worker();
        start(fp);
        fp.fire('uncaughtException', new Error('boom'));
        Object.assign(fp.proc, { hasUncaughtExceptionCaptureCallback: () => true });
        await waitForExit(fp.exit);
        Object.assign(fp.proc, { hasUncaughtExceptionCaptureCallback: () => false });
        expect(() => fp.fire('exit', 1)).not.toThrow();
      });

      it('leaves an exit to a capture callback set meanwhile, which would get the throw', () => {
        const fp = worker();
        start(fp);
        fp.fire('uncaughtException', new Error('boom'));
        Object.assign(fp.proc, { hasUncaughtExceptionCaptureCallback: () => true });
        expect(() => fp.fire('exit', 0)).not.toThrow();
      });

      it('wraps a rejection reason in Bun under --unhandled-rejections=throw, as Bun does', async () => {
        const fp = worker({
          versions: { bun: '1.3.0' },
          execArgv: ['--unhandled-rejections=throw'],
        });
        start(fp);
        fp.fire('unhandledRejection', 'rejected');
        expect(((await thrownOut(fp)) as { code?: string }).code).toBe('ERR_UNHANDLED_REJECTION');
      });

      it('leaves a worker whose app listens as it is', async () => {
        const fp = worker();
        fp.addHostListener('uncaughtException');
        start(fp);
        fp.fire('uncaughtException', new Error('boom'));
        await settle();
        expect(fp.deferred).toHaveLength(0);
        expect(fp.exit).not.toHaveBeenCalled();
      });
    });

    // Without the SDK the runtime would have raised this rejection as an uncaughtException, which the host's listener survives.
    describe('a rejection when the host listens for uncaughtException', () => {
      const hostListens = (
        fp: ReturnType<typeof fakeProcess>,
        listener: (...a: unknown[]) => void,
      ) => {
        fp.proc.on('uncaughtException', listener);
      };

      it('is handed to it as the runtime would, and the process is not ended', async () => {
        const fp = fakeProcess();
        const seen: unknown[][] = [];
        start(fp);
        hostListens(fp, (...args) => seen.push(['listener', ...args]));
        fp.proc.on('uncaughtExceptionMonitor', (...args) => seen.push(['monitor', ...args]));
        const reason = new Error('rejected');
        fp.fire('unhandledRejection', reason);
        await settle();
        expect(seen).toEqual([]); // not from inside the rejection listener: the report is filed first
        expect(fp.deferred).toHaveLength(1);
        fp.deferred[0]?.();
        expect(seen).toEqual([
          ['monitor', reason, 'unhandledRejection'],
          ['listener', reason, 'unhandledRejection'],
        ]);
        expect(exitCodeOf(fp)).toBeUndefined();
        expect(fp.exit).not.toHaveBeenCalled();
        expect(fp.stderr.join('')).toBe('');
      });

      it('ends with code 7, as the runtime does, when the listener throws', async () => {
        const fp = fakeProcess();
        start(fp);
        hostListens(fp, () => {
          throw new Error('the handler failed');
        });
        fp.fire('unhandledRejection', new Error('rejected'));
        fp.deferred[0]?.();
        expect(fp.exit.mock.calls).toEqual([[7]]);
        expect(fp.stderr.join('')).toContain('the handler failed');
      });

      it.each([
        ['Node, which runs no exit listeners then', {}, true],
        ['Bun, which does', { versions: { bun: '1.5.0' } }, false],
      ])('ends on a throwing listener as the runtime does: %s', async (_label, over, silently) => {
        const fp = fakeProcess();
        const order: string[] = [];
        const dir = mkdtempSync(join(tmpdir(), 'bugsee-rethrow-'));
        onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
        const reallyExit = vi.fn();
        Object.assign(fp.proc, { reallyExit, ...over });
        if (!silently) argv(fp, 'throw');
        const client = launchTracked('tok', baseOptions({ process: fp.proc, dataDir: dir }));
        hostListens(fp, () => {
          order.push('handler'); // where the host logs what went wrong
          throw new Error('the handler failed');
        });
        fp.fire('unhandledRejection', new Error('rejected'));
        const cs = client.getService(ChunkStorageToken) as { flushSync: () => void };
        cs.flushSync = () => order.push('flushed');
        reallyExit.mockImplementation(() => order.push('left'));
        fp.deferred[0]?.();
        // with no `exit` event on that way out, the SDK writes its buffers itself, after the handler and before leaving
        expect(order.slice(order.indexOf('handler'))).toEqual(
          silently ? ['handler', 'flushed', 'left'] : ['handler'],
        );
        expect(reallyExit.mock.calls).toEqual(silently ? [[7]] : []);
        expect(fp.exit.mock.calls).toEqual(silently ? [] : [[7]]);
      });

      it.each([
        ['an Error', new Error('rejected once')],
        ['a primitive', 'rejected once'],
      ])('is reported once, as a rejection, when it comes back as an exception: %s', async (_l, reason) => {
        const fp = fakeProcess();
        const transport = uploadTransport();
        const client = start(fp, { transport });
        let raised: unknown;
        hostListens(fp, (error) => {
          raised = error;
        });
        fp.fire('unhandledRejection', reason);
        fp.deferred[0]?.();
        await client.flush();
        expect(issueTypes(transport)).toEqual(['error/unhandledrejection']);
        // Only that one delivery is passed over: what the application throws afterwards is an exception of its own. (An Error
        // object already reported is not reported again, whatever this policy does.)
        fp.fire('uncaughtException', raised, 'uncaughtException');
        await client.flush();
        expect(issueTypes(transport)).toEqual(
          typeof reason === 'string'
            ? ['error/unhandledrejection', 'error/uncaught']
            : ['error/unhandledrejection'],
        );
      });

      it('does not pass over another exception when the thrown rejection never came back (a capture callback took it)', async () => {
        const fp = fakeProcess();
        const transport = uploadTransport();
        Object.assign(fp.proc, { hasUncaughtExceptionCaptureCallback: () => true });
        const client = start(fp, { transport });
        const listener = vi.fn();
        hostListens(fp, listener);
        fp.fire('unhandledRejection', 'taken by the callback');
        // thrown, wrapped, for the runtime to give to the callback: the listeners are not called while there is one
        expect(() => fp.deferred[0]?.()).toThrow('the reason "taken by the callback"');
        expect(listener).not.toHaveBeenCalled();
        fp.fire('uncaughtException', new Error('unrelated'), 'uncaughtException');
        await client.flush();
        expect(issueTypes(transport)).toEqual(['error/unhandledrejection', 'error/uncaught']);
      });

      it('is handed over from the listener itself on Bun, which runs nothing scheduled after its loop has drained', async () => {
        const fp = fakeProcess();
        const host = vi.fn();
        Object.assign(fp.proc, { versions: { bun: '1.5.0' } });
        argv(fp, 'throw');
        start(fp);
        hostListens(fp, host);
        const reason = new Error('rejected');
        fp.fire('unhandledRejection', reason);
        expect(host.mock.calls).toEqual([[reason, 'unhandledRejection']]);
        expect(fp.deferred).toHaveLength(0);
      });

      it('is left alone by unhandledRejections: warn, which only prints and keeps running', async () => {
        const fp = fakeProcess();
        const host = vi.fn();
        start(fp, { unhandledRejections: 'warn' });
        hostListens(fp, host);
        fp.fire('unhandledRejection', new Error('rejected'));
        await settle();
        expect(host).not.toHaveBeenCalled();
        expect(fp.deferred).toHaveLength(0);
        expect(fp.stderr.join('')).toContain('rejected');
      });

      it('does not end the process under strict when the listener was added with once', async () => {
        const fp = fakeProcess();
        argv(fp, 'strict');
        const emitter = new EventEmitter();
        Object.assign(fp.proc, {
          on: emitter.on.bind(emitter),
          off: emitter.off.bind(emitter),
          prependListener: emitter.prependListener.bind(emitter),
          listeners: emitter.listeners.bind(emitter),
          rawListeners: emitter.rawListeners.bind(emitter),
        });
        start(fp);
        emitter.once('uncaughtException', () => {});
        const reason = new Error('rejected');
        emitter.emit('uncaughtException', reason, 'unhandledRejection'); // strict raises it first…
        emitter.emit('unhandledRejection', reason); // …then tells the rejection listeners
        await settle();
        expect(fp.exit).not.toHaveBeenCalled();
      });

      it('does not count as the report that ends the process: flood control applies to it', async () => {
        const fp = fakeProcess();
        const transport = uploadTransport();
        const client = start(fp, { transport });
        hostListens(fp, () => {});
        const reason = new Error('again and again');
        const same = () => Object.assign(new Error('again and again'), { stack: reason.stack });
        for (let i = 0; i < 7; i += 1) fp.fire('unhandledRejection', same());
        await client.flush();
        // at most 5 of one signature; a report that ended the process would have been a sixth, exempt one
        expect(
          transport.mock.calls.filter(([url]) => String(url).endsWith('/v2/issues')),
        ).toHaveLength(5);
      });

      it('is not handed over again under strict, where the runtime already did', async () => {
        const fp = fakeProcess();
        const host = vi.fn();
        argv(fp, 'strict');
        start(fp);
        hostListens(fp, host);
        fp.fire('unhandledRejection', new Error('rejected'));
        await settle();
        expect(host).not.toHaveBeenCalled();
        expect(fp.deferred).toHaveLength(0);
        expect(fp.exit).not.toHaveBeenCalled();
      });

      it('is none of its business under --unhandled-rejections=warn: not handed over', async () => {
        const fp = fakeProcess();
        const host = vi.fn();
        argv(fp, 'warn');
        start(fp);
        hostListens(fp, host);
        fp.fire('unhandledRejection', new Error('rejected'));
        await settle();
        expect(host).not.toHaveBeenCalled();
        expect(fp.stderr.join('')).toContain('rejected');
      });

      it('does not end a process with an uncaught exception capture callback', async () => {
        const fp = fakeProcess();
        Object.assign(fp.proc, { hasUncaughtExceptionCaptureCallback: () => true });
        start(fp);
        fp.fire('unhandledRejection', new Error('rejected'));
        await settle();
        expect(exitCodeOf(fp)).toBeUndefined();
        expect(fp.exit).not.toHaveBeenCalled();
      });
    });

    it.each([
      'unhandledRejection',
      'uncaughtException',
    ])('stays 1 when the application exits with 0 while the %s report is flushing', async (event) => {
      const fp = fakeProcess();
      start(fp);
      fp.fire(event, new Error('boom'));
      Object.assign(fp.proc, { exitCode: 0 }); // what `process.exit(0)` leaves
      fp.fire('exit', 0);
      expect(exitCodeOf(fp)).toBe(1);
      await waitForExit(fp.exit);
    });

    it.each([
      ['Node', {}, []],
      ['Bun', { versions: { bun: '1.5.0' } }, ['--unhandled-rejections=throw']],
    ])('files the crash when the listener a rejection was handed to ends the process: %s', async (_l, over, execArgv) => {
      const fp = fakeProcess();
      Object.assign(fp.proc, { ...over, execArgv });
      const transport = uploadTransport();
      const client = start(fp, { transport });
      fp.proc.on('uncaughtException', () => fp.fire('exit', 1)); // `process.exit(1)` in the handler
      fp.fire('unhandledRejection', new Error('handed over, then fatal'));
      fp.deferred[0]?.();
      await client.flush();
      expect(issueTypes(transport)).toEqual(['crash/unhandledrejection']);
    });

    it('files the crash too when that listener throws on Node, where no exit event follows', async () => {
      const fp = fakeProcess();
      Object.assign(fp.proc, { reallyExit: vi.fn() });
      const transport = uploadTransport();
      const client = start(fp, { transport });
      fp.proc.on('uncaughtException', () => {
        throw new Error('the handler failed');
      });
      fp.fire('unhandledRejection', new Error('handed over'));
      fp.deferred[0]?.();
      await client.flush();
      expect(issueTypes(transport)).toContain('crash/unhandledrejection');
    });

    it('does not upgrade a survived exception once a handed-over rejection is the newer event', async () => {
      const fp = fakeProcess();
      const transport = uploadTransport();
      const client = start(fp, { transport });
      fp.proc.on('uncaughtException', () => {});
      fp.fire('uncaughtException', new Error('survived'), 'uncaughtException');
      fp.fire('unhandledRejection', new Error('newer'));
      fp.deferred[0]?.();
      fp.fire('exit', 1);
      await client.flush();
      expect([...issueTypes(transport)].sort()).toEqual([
        'crash/unhandledrejection',
        'error/uncaught',
      ]);
    });

    it('files as the crash the rejection whose delivery ended the process, not a later one still waiting', async () => {
      const fp = fakeProcess();
      const transport = uploadTransport();
      const client = start(fp, { transport });
      fp.proc.on('uncaughtException', () => fp.fire('exit', 1));
      fp.fire('unhandledRejection', new TypeError('first, delivered'));
      fp.fire('unhandledRejection', new RangeError('second, still waiting'));
      fp.deferred[0]?.();
      await client.flush();
      const bodies = transport.mock.calls
        .filter(([url]) => String(url).endsWith('/v2/issues'))
        .map(([, options]) => JSON.parse((options as HttpRequestOptions).body as string));
      expect(bodies.map((b) => `${b.type} ${b.summary}`).sort()).toEqual([
        expect.stringMatching(/^crash .*first, delivered/),
        expect.stringMatching(/^error .*second, still waiting/),
      ]);
    });

    // Node tells every rejection listener before the first hand-over: equal reasons must each keep their own report.
    it.each([
      ['a string', 'the same reason', ['crash/unhandledrejection', 'error/unhandledrejection']],
      // one object is one report (the second is not reported again), and that one becomes the crash
      ['one Error object', new Error('shared'), ['crash/unhandledrejection']],
    ])('still files the crash on the second of two rejections with the same reason: %s', async (_l, reason, expected) => {
      const fp = fakeProcess();
      const transport = uploadTransport();
      const client = start(fp, { transport });
      let delivered = 0;
      fp.proc.on('uncaughtException', () => {
        delivered += 1;
        if (delivered === 2) fp.fire('exit', 1);
      });
      fp.fire('unhandledRejection', reason);
      fp.fire('unhandledRejection', reason);
      fp.deferred[0]?.();
      fp.deferred[1]?.();
      await client.flush();
      expect([...issueTypes(transport)].sort()).toEqual(expected);
    });

    it('upgrades only the newest event: a survived rejection stays an error when a later exception is fatal', async () => {
      const fp = fakeProcess();
      const transport = uploadTransport();
      const client = start(fp, { transport });
      fp.proc.on('uncaughtException', () => {});
      fp.fire('unhandledRejection', new Error('survived'));
      fp.deferred[0]?.();
      fp.fire('uncaughtException', new Error('then fatal'), 'uncaughtException');
      fp.fire('exit', 1);
      await client.flush();
      expect([...issueTypes(transport)].sort()).toEqual([
        'crash/uncaught',
        'error/unhandledrejection',
      ]);
    });

    it('leaves a rejection a once listener handled an error, though the listener is gone by the time it is asked', async () => {
      const fp = fakeProcess();
      const emitter = new EventEmitter();
      Object.assign(fp.proc, {
        on: emitter.on.bind(emitter),
        off: emitter.off.bind(emitter),
        prependListener: emitter.prependListener.bind(emitter),
        listeners: emitter.listeners.bind(emitter),
        rawListeners: emitter.rawListeners.bind(emitter),
      });
      emitter.once('unhandledRejection', () => {}); // before launch: it runs, and leaves, ahead of the SDK's own
      emitter.on('uncaughtException', () => {});
      const transport = uploadTransport();
      const client = start(fp, { transport });
      emitter.emit('unhandledRejection', new Error('handled by the app'));
      fp.deferred[0]?.();
      emitter.emit('exit', 3);
      await client.flush();
      expect(issueTypes(transport)).toEqual(['error/unhandledrejection']);
    });

    it('leaves a rejection the application handles itself an error, whatever ends the process', async () => {
      const fp = fakeProcess();
      fp.addHostListener('unhandledRejection');
      fp.addHostListener('uncaughtException');
      const transport = uploadTransport();
      const client = start(fp, { transport });
      fp.fire('unhandledRejection', new Error('handled by the app'));
      fp.fire('exit', 1);
      await client.flush();
      expect(issueTypes(transport)).toEqual(['error/unhandledrejection']);
    });

    // A code set on a rejection the process survived is not an exit of the SDK's: what ends the process later is the host's doing.
    it.each([
      [
        'warn-with-error-code',
        (fp: ReturnType<typeof fakeProcess>) => argv(fp, 'warn-with-error-code'),
      ],
      [
        'an Electron main process',
        (fp: ReturnType<typeof fakeProcess>) =>
          Object.assign(fp.proc, { type: 'browser', versions: { electron: '45.0.0' } }),
      ],
    ])('still files the crash when the host ends the process after a survived rejection: %s', async (_label, set) => {
      const fp = fakeProcess();
      set(fp);
      const transport = uploadTransport();
      const client = start(fp, { transport });
      fp.fire('unhandledRejection', new Error('survived, sets the code'));
      await client.flush();
      fp.addHostListener('uncaughtException');
      fp.fire('uncaughtException', new Error('then the host ends the process'));
      fp.fire('exit', 1);
      await client.flush();
      expect(issueTypes(transport).filter((t) => String(t).endsWith('uncaught'))).toEqual([
        'crash/uncaught',
      ]);
    });

    it('neither ends an Electron 37 utility process on a rejection nor hands it to the uncaughtException listener (#1013)', async () => {
      const fp = fakeProcess();
      Object.assign(fp.proc, { type: 'utility', versions: { electron: '37.0.0' } });
      const host = vi.fn();
      start(fp);
      fp.proc.on('uncaughtException', host);
      fp.fire('unhandledRejection', new Error('rejected'));
      await settle();
      expect(exitCodeOf(fp)).toBe(1);
      expect(fp.exit).not.toHaveBeenCalled();
      expect(fp.deferred).toHaveLength(0);
      expect(host).not.toHaveBeenCalled();
    });

    it('hands a rejection to the listener in an Electron 36 utility process, whatever its flag says (#1013)', async () => {
      const fp = fakeProcess();
      Object.assign(fp.proc, { type: 'utility', versions: { electron: '36.9.5' } });
      argv(fp, 'warn');
      const host = vi.fn();
      start(fp);
      fp.proc.on('uncaughtException', host);
      const reason = new Error('rejected');
      fp.fire('unhandledRejection', reason);
      fp.deferred[0]?.();
      expect(host.mock.calls).toEqual([[reason, 'unhandledRejection']]);
    });

    it('leaves exit code 1 without exiting in an Electron main process, which survives a rejection', async () => {
      const fp = fakeProcess();
      Object.assign(fp.proc, { type: 'browser', versions: { electron: '45.0.0' } });
      start(fp);
      fp.fire('unhandledRejection', new Error('rejected'));
      await settle();
      expect(exitCodeOf(fp)).toBe(1);
      expect(fp.exit).not.toHaveBeenCalled();
      expect(fp.stderr.join('')).toContain('rejected');
    });
  });

  describe('flood control of detected errors (limitDetectedReports)', () => {
    const issues = (transport: ReturnType<typeof uploadTransport>) =>
      transport.mock.calls.filter(([url]) => String(url).endsWith('/v2/issues')).length;
    const run = async (limitDetectedReports: BugseeLaunchOptions['limitDetectedReports']) => {
      const fp = fakeProcess();
      const transport = uploadTransport();
      const client = launchTracked(
        'tok',
        baseOptions({
          process: fp.proc,
          transport,
          captureStore: memStore(),
          unhandledRejections: 'warn',
          ...(limitDetectedReports !== undefined ? { limitDetectedReports } : {}),
        }),
      );
      for (let i = 0; i < 8; i++) fp.fire('unhandledRejection', 'NS_ERROR_NOT_INITIALIZED');
      await client.flush();
      return issues(transport);
    };

    it('forwards the bag to the client: perSignature 2 sends 2 of 8 identical rejections', async () => {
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
      const fp = fakeProcess();
      const transport = uploadTransport();
      const carrier = {};
      const opts = () =>
        baseOptions({
          process: fp.proc,
          transport,
          carrier,
          captureStore: memStore(),
          unhandledRejections: 'warn',
        });
      const burst = async (client: { flush: () => Promise<boolean> }) => {
        for (let i = 0; i < 8; i++) fp.fire('unhandledRejection', 'NS_ERROR_NOT_INITIALIZED');
        await client.flush();
        return issues(transport);
      };
      expect(await burst(launchTracked('tok', opts()))).toBe(5);
      const next = await relaunch(opts());
      clients.push(next);
      expect(await burst(next)).toBe(10);
    });

    // The FIRST report that ends the process is the reason it died: never dropped by flood control. The exit waits out a flush
    // window, so later ones in it (an interval that keeps throwing) are limited like any other: 1 exempt + the burst of 5.
    const fatal = async (
      event: 'uncaughtException' | 'unhandledRejection',
      extra: Partial<BugseeLaunchOptions> = {},
      hostListener = false,
      execArgv?: string[],
      first?: 'uncaughtException' | 'unhandledRejection',
    ) => {
      const fp = fakeProcess();
      if (hostListener) fp.addHostListener(event);
      if (execArgv !== undefined)
        (fp.proc as unknown as { execArgv: string[] }).execArgv = execArgv;
      const transport = uploadTransport();
      const client = launchTracked(
        'tok',
        baseOptions({ process: fp.proc, transport, captureStore: memStore(), ...extra }),
      );
      for (let i = 0; i < 8; i++) {
        const fired = i === 0 && first !== undefined ? first : event;
        fp.fire(
          fired,
          fired === 'uncaughtException' ? new Error('same') : 'NS_ERROR_NOT_INITIALIZED',
        );
      }
      await client.flush();
      return issues(transport);
    };

    it('only the FIRST uncaught exception that exits the process is exempt: 6 of 8 (1 + the burst of 5)', async () => {
      expect(await fatal('uncaughtException')).toBe(6);
    });

    it('the exemption is spent once across both events: a fatal rejection first leaves the uncaught ones limited', async () => {
      // 1 exempt rejection, then 7 uncaught exceptions of another signature: 5 sent (a latch per provider would send 1 + 1 + 5).
      expect(await fatal('uncaughtException', {}, false, undefined, 'unhandledRejection')).toBe(6);
    });

    it('the exemption is spent once across both events: a fatal uncaught exception first leaves the rejections limited', async () => {
      expect(await fatal('unhandledRejection', {}, false, undefined, 'uncaughtException')).toBe(6);
    });

    it('an uncaught exception that does NOT exit (exitOnUncaught: false) is limited: 5 of 8', async () => {
      expect(await fatal('uncaughtException', { exitOnUncaught: false })).toBe(5);
    });

    it('an uncaught exception the HOST also handles (no exit) is limited: 5 of 8', async () => {
      expect(await fatal('uncaughtException', {}, true)).toBe(5);
    });

    it('only the FIRST rejection that exits the process (preserve, the default) is exempt: 6 of 8', async () => {
      expect(await fatal('unhandledRejection')).toBe(6);
    });

    it("an invalid unhandledRejections ('strict') counts as preserve: the first fatal rejection is exempt, 6 of 8 (issue #338)", async () => {
      expect(await fatal('unhandledRejection', { unhandledRejections: 'strict' as never })).toBe(6);
    });

    it('a rejection the HOST also handles (no exit) is limited: 5 of 8', async () => {
      expect(await fatal('unhandledRejection', {}, true)).toBe(5);
    });

    it('preserve under --unhandled-rejections=warn (Node keeps the process alive) is limited: 5 of 8', async () => {
      expect(await fatal('unhandledRejection', {}, false, ['--unhandled-rejections=warn'])).toBe(5);
    });
  });

  it('installs NO rejection listener at all on `none`, leaving Node untouched', () => {
    const fp = fakeProcess();
    launchTracked(
      'tok',
      baseOptions({ process: fp.proc, captureStore: memStore(), unhandledRejections: 'none' }),
    );
    expect(fp.count('unhandledRejection')).toBe(0); // neither the reporter nor the policy
  });

  it("reports an invalid unhandledRejections ('strict') through onError and behaves as preserve (issue #338)", async () => {
    const fp = fakeProcess();
    const onError = vi.fn();
    launchTracked(
      'tok',
      baseOptions({
        process: fp.proc,
        captureStore: memStore(),
        onError,
        unhandledRejections: 'strict' as never,
      }),
    );
    const messages = onError.mock.calls.map((c) => String((c[0] as Error)?.message ?? c[0]));
    expect(messages.filter((m) => m.includes('unhandledRejections'))).toHaveLength(1);
    expect(fp.count('unhandledRejection')).toBeGreaterThan(0); // preserve: the reporter is installed

    // preserve-specific outcome (warn would stay alive): the rejection ends the process like Node's own default.
    fp.fire('unhandledRejection', new Error('rejected'));
    await waitForExit(fp.exit);
  });

  it('does NOT exit when the HOST also handles unhandled rejections', async () => {
    // The host's own listener already disabled Node's default, so the process was never going to die.
    // Exiting here would break the app purely because Bugsee is installed — the same defect inverted.
    const fp = fakeProcess();
    fp.addHostListener('unhandledRejection');
    launchTracked('tok', baseOptions({ process: fp.proc, captureStore: memStore() }));
    fp.fire('unhandledRejection', new Error('rejected'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fp.exit).not.toHaveBeenCalled();
    expect(fp.stderr.join('')).toBe(''); // and it does not print over the host's own handling
  });

  it('does NOT exit on an uncaught exception when the HOST installed its own handler', async () => {
    const fp = fakeProcess();
    fp.addHostListener('uncaughtException');
    launchTracked('tok', baseOptions({ process: fp.proc, captureStore: memStore() }));
    fp.fire('uncaughtException', new Error('boom'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fp.exit).not.toHaveBeenCalled();
  });

  // Round 23: the policy asked "does the host handle this?" INSIDE its own listener. A host listener added with `once` /
  // `prependOnceListener` before launch has run and removed itself by then, so the SDK counted none: it exited 1 on an exception or a
  // rejection the host had handled, and re-raised a SIGTERM the host was shutting down gracefully on. A real EventEmitter process here,
  // so node's own once-removal runs.
  describe('a host handler added with once / prependOnceListener before launch (round 23)', () => {
    const emitterProcess = () => {
      const ee = new EventEmitter();
      const exit = vi.fn();
      const kill = vi.fn();
      const written: string[] = [];
      Object.assign(ee, {
        exit,
        kill,
        pid: process.pid,
        stderr: { write: (text: string) => written.push(text) },
      });
      return { ee, proc: ee as unknown as NodeRuntime, exit, kill, written };
    };
    const adders = [
      ['once', (ee: EventEmitter, event: string, l: () => void) => ee.once(event, l)],
      [
        'prependOnceListener',
        (ee: EventEmitter, event: string, l: () => void) => ee.prependOnceListener(event, l),
      ],
    ] as const;

    it.each(
      adders,
    )('an uncaught exception the host handled with %s: no exit, no print', async (_label, add) => {
      const p = emitterProcess();
      const hostSaw: unknown[] = [];
      add(p.ee, 'uncaughtException', (e?: unknown) => hostSaw.push(e));
      launchTracked('tok', baseOptions({ process: p.proc, captureStore: memStore() }));
      const error = new Error('host handles it');
      p.ee.emit('uncaughtException', error);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(hostSaw).toEqual([error]);
      expect(p.exit).not.toHaveBeenCalled();
      expect(p.written.join('')).toBe('');
    });

    it.each(
      adders,
    )('an unhandled rejection the host handled with %s: no exit, no print', async (_label, add) => {
      const p = emitterProcess();
      add(p.ee, 'unhandledRejection', () => {});
      launchTracked('tok', baseOptions({ process: p.proc, captureStore: memStore() }));
      p.ee.emit('unhandledRejection', new Error('host handles it'), Promise.resolve());
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(p.exit).not.toHaveBeenCalled();
      expect(p.written.join('')).toBe('');
    });

    it.each(adders)('a SIGTERM the host handled with %s is not re-raised', (_label, add) => {
      const p = emitterProcess();
      add(p.ee, 'SIGTERM', () => {});
      launchTracked('tok', baseOptions({ process: p.proc }));
      p.ee.emit('SIGTERM', 'SIGTERM');
      expect(p.kill).not.toHaveBeenCalled();
    });

    it("the flush-on-signal hook records on its own (system events off): the host's once handler still wins", () => {
      const p = emitterProcess();
      p.ee.once('SIGTERM', () => {});
      launchTracked('tok', baseOptions({ process: p.proc, captureSystemEvents: false }));
      p.ee.emit('SIGTERM', 'SIGTERM');
      expect(p.kill).not.toHaveBeenCalled();
    });

    it('with NO host handler, node’s outcome is kept: exit 1 on an exception and a rejection, SIGTERM re-raised once', async () => {
      // Two sequential exit waits share the 120 s test timeout: 10 s each (20 s together) keeps a hang failing on the assertion, not the timeout.
      // launch() is a per-process singleton: each process gets its own client, stopped before the next
      const a = emitterProcess();
      const first = launch('tok', baseOptions({ process: a.proc, captureStore: memStore() }));
      a.ee.emit('uncaughtException', new Error('nobody handles it'));
      await waitForExit(a.exit, 10_000);
      expect(a.written.join('')).toContain('nobody handles it');
      await first.stop();
      const b = emitterProcess();
      const second = launch('tok', baseOptions({ process: b.proc, captureStore: memStore() }));
      b.ee.emit('unhandledRejection', new Error('nobody handles this'), Promise.resolve());
      await waitForExit(b.exit, 10_000);
      await second.stop();
      const c = emitterProcess();
      launchTracked('tok', baseOptions({ process: c.proc }));
      c.ee.emit('SIGTERM', 'SIGTERM');
      expect(c.kill).toHaveBeenCalledTimes(1);
      expect(c.kill).toHaveBeenCalledWith(process.pid, 'SIGTERM');
    });

    // Round 24: after the host's once handler handled the first signal, both Bugsee handlers stood down and the sentinel stayed as the
    // ONLY listener, swallowing the next signal (measured: exit 0 after "graceful done" where uninstrumented it is 143 / 130 / 129).
    it.each([
      'SIGTERM',
      'SIGINT',
      'SIGHUP',
    ])('%s twice after a host once handler: nothing of Bugsee is left to swallow the second (node default)', (signal) => {
      const p = emitterProcess();
      const hostRan: string[] = [];
      launchTracked('tok', baseOptions({ process: p.proc }));
      p.ee.once(signal, () => hostRan.push('host')); // added AFTER launch (it is moved behind the sentinel a microtask later)
      p.ee.emit(signal, signal);
      expect(hostRan).toEqual(['host']);
      expect(p.kill).not.toHaveBeenCalled();
      expect(p.ee.listenerCount(signal)).toBe(0);
      expect(p.ee.emit(signal, signal)).toBe(false); // a real process: node's default disposition ends it
      expect(p.kill).not.toHaveBeenCalled();
    });

    it.each([
      'SIGTERM',
      'SIGINT',
      'SIGHUP',
    ])('%s twice after a host once handler registered BEFORE launch: same', (signal) => {
      const p = emitterProcess();
      p.ee.once(signal, () => {});
      launchTracked('tok', baseOptions({ process: p.proc }));
      p.ee.emit(signal, signal);
      expect(p.kill).not.toHaveBeenCalled();
      expect(p.ee.listenerCount(signal)).toBe(0);
    });

    // #679: the report type follows the same recorded answer. A `once` listener added BEFORE launch has removed itself by the time
    // the provider runs, yet the process survived that exception: an unhandled error; the next one, nobody handling it, is the crash.
    it('the type follows the recorded host listeners: a host once handler => error, the next unhandled exception => crash', async () => {
      const p = emitterProcess();
      p.ee.once('uncaughtException', () => {});
      const transport = uploadTransport();
      const client = launch(
        'tok',
        baseOptions({ process: p.proc, transport, captureStore: memStore() }),
      );
      p.ee.emit('uncaughtException', new Error('handled by the host'));
      await client.flush();
      p.ee.emit('uncaughtException', new Error('nobody handles this one'));
      await waitForExit(p.exit);
      const filed = transport.mock.calls
        .filter(([url]) => String(url).endsWith('/v2/issues'))
        .map(([, options]) => JSON.parse((options as HttpRequestOptions).body as string));
      expect(filed.map((r) => [r.summary, r.type])).toEqual([
        ['handled by the host', 'error'],
        ['nobody handles this one', 'crash'],
      ]);
      await client.stop();
    });

    // Round 24 (6a): each emit is recorded anew. The host's once handler handles the first exception; the second has no handler.
    it('a second uncaught exception, after the host once handler handled the first, still exits 1', async () => {
      const p = emitterProcess();
      p.ee.once('uncaughtException', () => {});
      const client = launch('tok', baseOptions({ process: p.proc, captureStore: memStore() }));
      p.ee.emit('uncaughtException', new Error('handled by the host'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(p.exit).not.toHaveBeenCalled();
      expect(p.written.join('')).toBe('');
      p.ee.emit('uncaughtException', new Error('nobody handles this one'));
      await waitForExit(p.exit);
      expect(p.written.join('')).toContain('nobody handles this one');
      await client.stop();
    });

    // Round 24 (item 2), a RECORDED LIMIT: a host `prependOnceListener` and an exception in the SAME synchronous turn reach the host's
    // listener before the sentinel is back in front, so the SDK sees no host handler and keeps node's outcome (exit 1).
    it('a prependOnceListener and an exception in the same synchronous turn: the SDK exits 1 (recorded limit)', async () => {
      const p = emitterProcess();
      const client = launch('tok', baseOptions({ process: p.proc, captureStore: memStore() }));
      const hostSaw: unknown[] = [];
      p.ee.prependOnceListener('uncaughtException', (e) => hostSaw.push(e));
      const error = new Error('same turn');
      p.ee.emit('uncaughtException', error);
      expect(hostSaw).toEqual([error]);
      await waitForExit(p.exit);
      await client.stop();
    });

    // Round 24 (item 7): the crash path flushed (up to `shutdownTimeoutMs`) even when it was not going to exit, and a flush now holds
    // the upload's retry back-offs for its caller: a process whose host had handled the exception lived on for that window for nothing
    // (uninstrumented it exits at once). The flush exists to deliver BEFORE an exit, so it runs only when the SDK exits. Observed through
    // the flush deadline timer, which only a flush creates (a distinctive timeout).
    describe('the crash flush runs only before an exit (round 24)', () => {
      const FLUSH_MS = 4321;
      const deadlines = () => {
        const made: number[] = [];
        const real = globalThis.setTimeout;
        vi.spyOn(globalThis, 'setTimeout').mockImplementation(((cb: () => void, ms?: number) => {
          if (ms === FLUSH_MS) made.push(ms);
          return real(cb, ms);
        }) as unknown as typeof setTimeout);
        return made;
      };

      it('an uncaught exception the host handled: no flush (nothing to wait for), no exit', async () => {
        const p = emitterProcess();
        p.ee.once('uncaughtException', () => {});
        launchTracked(
          'tok',
          baseOptions({ process: p.proc, captureStore: memStore(), shutdownTimeoutMs: FLUSH_MS }),
        );
        const made = deadlines();
        p.ee.emit('uncaughtException', new Error('handled'));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(made).toEqual([]);
        expect(p.exit).not.toHaveBeenCalled();
      });

      it('exitOnUncaught:false: no flush, no exit', async () => {
        const p = emitterProcess();
        launchTracked(
          'tok',
          baseOptions({
            process: p.proc,
            captureStore: memStore(),
            shutdownTimeoutMs: FLUSH_MS,
            exitOnUncaught: false,
          }),
        );
        const made = deadlines();
        p.ee.emit('uncaughtException', new Error('kept alive'));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(made).toEqual([]);
        expect(p.exit).not.toHaveBeenCalled();
      });

      it('an uncaught exception nobody handles: flushed (bounded), then exit 1', async () => {
        const p = emitterProcess();
        const client = launch(
          'tok',
          baseOptions({ process: p.proc, captureStore: memStore(), shutdownTimeoutMs: FLUSH_MS }),
        );
        const made = deadlines();
        p.ee.emit('uncaughtException', new Error('fatal'));
        await waitForExit(p.exit);
        expect(made).toContain(FLUSH_MS); // the client's deadline (the pipeline's own may add one)
        await client.stop();
      });

      it('a rejection under --unhandled-rejections=warn (node keeps the process): no flush, no exit', async () => {
        const p = emitterProcess();
        Object.assign(p.ee, { execArgv: ['--unhandled-rejections=warn'] });
        launchTracked(
          'tok',
          baseOptions({ process: p.proc, captureStore: memStore(), shutdownTimeoutMs: FLUSH_MS }),
        );
        const made = deadlines();
        p.ee.emit('unhandledRejection', new Error('warned'), Promise.resolve());
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(made).toEqual([]);
        expect(p.exit).not.toHaveBeenCalled();
        expect(p.written.join('')).toContain('warned'); // still printed, as node would
      });

      // #738: a handled report yields to the loop between slices of its read (the default scheduler's setImmediate), but the report
      // of a rejection that is about to END the process is assembled without yielding: the flush that precedes the exit has a
      // fixed deadline, and a busy loop would spend it on turns the dying process no longer owes anyone. Core's bounded-flush urgency (#750)
      // collapses the yields, since the exit paths flush with `shutdownTimeoutMs`.
      describe('pacing of a report assembled by the default scheduler (#738)', () => {
        const slowClock = (): Clock => {
          let now = 0;
          return { wallNow: () => 1000, monotonicNow: () => (now += 20) }; // every reading is a whole slice
        };

        it('a handled report yields between slices', async () => {
          const yielded = vi.spyOn(defaultScheduler, 'yield');
          try {
            const client = launch(
              'tok',
              baseOptions({
                process: emitterProcess().proc,
                captureStore: memStore(),
                clock: slowClock(),
              }),
            );
            client.captureAggregator.addEntry(new CaptureDataEntryBase('log', 1000, { msg: 'a' }));
            client.captureAggregator.addEntry(new CaptureDataEntryBase('log', 1001, { msg: 'b' }));
            await client.logException(new Error('handled'));
            expect(yielded).toHaveBeenCalled();
            await client.stop();
          } finally {
            yielded.mockRestore();
          }
        });

        it('a handled report still being read when an uncaught exception ends the process stops yielding from then on', async () => {
          const p = emitterProcess();
          const real = defaultScheduler.yield as () => Promise<void>;
          let calls = 0;
          const yielded = vi.spyOn(defaultScheduler, 'yield').mockImplementation(() => {
            calls += 1;
            if (calls === 1) {
              p.ee.emit('uncaughtException', new Error('fatal'), 'uncaughtException'); // mid-assembly
            }
            return real();
          });
          try {
            const client = launch(
              'tok',
              baseOptions({
                process: p.proc,
                captureStore: memStore(),
                clock: slowClock(),
                shutdownTimeoutMs: FLUSH_MS,
              }),
            );
            for (let i = 0; i < 4; i += 1) {
              client.captureAggregator.addEntry(
                new CaptureDataEntryBase('log', 1000 + i, { msg: `m${i}` }),
              );
            }
            await client.logException(new Error('handled'));
            await waitForExit(p.exit);
            expect(calls).toBe(1); // the slices after the emit did not yield
            await client.stop();
          } finally {
            yielded.mockRestore();
          }
        });

        it('the report of a rejection that ends the process never yields', async () => {
          const yielded = vi.spyOn(defaultScheduler, 'yield');
          try {
            const p = emitterProcess();
            const client = launch(
              'tok',
              baseOptions({
                process: p.proc,
                captureStore: memStore(),
                clock: slowClock(),
                shutdownTimeoutMs: FLUSH_MS,
              }),
            );
            client.captureAggregator.addEntry(new CaptureDataEntryBase('log', 1000, { msg: 'a' }));
            client.captureAggregator.addEntry(new CaptureDataEntryBase('log', 1001, { msg: 'b' }));
            p.ee.emit('unhandledRejection', new Error('fatal rejection'), Promise.resolve());
            await waitForExit(p.exit);
            expect(yielded).not.toHaveBeenCalled();
            await client.stop();
          } finally {
            yielded.mockRestore();
          }
        });
      });

      it('a rejection nobody handles (preserve): flushed (bounded), then exit 1', async () => {
        const p = emitterProcess();
        const client = launch(
          'tok',
          baseOptions({ process: p.proc, captureStore: memStore(), shutdownTimeoutMs: FLUSH_MS }),
        );
        const made = deadlines();
        p.ee.emit('unhandledRejection', new Error('fatal rejection'), Promise.resolve());
        await waitForExit(p.exit);
        expect(made).toContain(FLUSH_MS);
        await client.stop();
      });
    });

    /**
     * The upload's retry back-offs (the long timers: >= 5 s, not the 30 s flush default), watched from the moment this is called.
     *
     * `first` resolves when the first one is SET — the signal itself, not a poll on a wall-clock budget (a loaded runner needs more
     * than vi.waitFor's 1 s, or even 5 s, to assemble the bundle and fail its first attempt). `holding()` is what can keep the
     * process alive: a back-off still PENDING (neither cleared nor fired) and ref'd. `hasRef()` alone cannot say that: node leaves
     * a cleared (or fired) timer's ref flag as it was, so a back-off `suspend()` CLEARED while the bundle's durable write was still
     * in flight (the bundle then exists only in memory and its back-off is rightly held, round 25) answered `hasRef() === true`
     * though it can no longer hold anything (one instrumented batch: 21 of 48 parallel runs, every one with the staging write still
     * a `.tmp`). `clearedWhileHeld` keeps what the ref flag DID say: the back-offs still held at the moment they were cancelled.
     */
    const watchBackoffs = () => {
      const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
      const timers: Array<{ hasRef(): boolean; unref(): unknown }> = [];
      const done = new Set<unknown>();
      const clearedWhileHeld: unknown[] = [];
      let resolveFirst!: (timer: { hasRef(): boolean }) => void;
      const first = new Promise<{ hasRef(): boolean }>((resolve) => {
        resolveFirst = resolve;
      });
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((cb: () => void, ms?: number) => {
        // A FIRED timer keeps its ref flag too: it counts as done, like a cleared one.
        const handle: unknown = real.setTimeout(() => {
          done.add(handle);
          cb();
        }, ms);
        if ((ms ?? 0) >= 5_000 && ms !== 30_000) {
          const timer = handle as unknown as { hasRef(): boolean; unref(): unknown };
          timers.push(timer);
          resolveFirst(timer);
        }
        return handle;
      }) as unknown as typeof setTimeout);
      vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((handle?: unknown) => {
        const timer = timers.find((t) => t === handle);
        if (timer !== undefined && !done.has(timer) && timer.hasRef()) clearedWhileHeld.push(timer);
        done.add(handle);
        real.clearTimeout(handle as Parameters<typeof clearTimeout>[0]);
      }) as unknown as typeof clearTimeout);
      return {
        timers,
        first,
        clearedWhileHeld,
        holding: () => timers.filter((timer) => !done.has(timer) && timer.hasRef()),
        isPending: (timer: unknown) => !done.has(timer),
        /** The test's own cleanup: never hold the worker, and stop watching. */
        restore: () => {
          for (const timer of timers) timer.unref();
          vi.mocked(globalThis.setTimeout).mockRestore();
          vi.mocked(globalThis.clearTimeout).mockRestore();
        },
      };
    };
    /** The bundles the durable queue has PUBLISHED (renamed into place, fsync'd) under a launch's data folder; never a `.tmp`. */
    const publishedBundles = (dataDir: string): string[] =>
      readdirSync(dataDir, { recursive: true })
        .map(String)
        .filter((path) => /(^|[\\/])pending[\\/][^\\/]+\.bundle$/.test(path));
    const failingUploads = () =>
      vi.fn<HttpTransport>(async (url: string) =>
        url.endsWith('/v2/sessions')
          ? { status: 200, headers: {}, body: jsonBody({ access_token: 'access' }) }
          : { status: 503, headers: {}, body: new Uint8Array() },
      );

    // Round 24 (item 7): a stop() caller holds the upload's retry back-offs while it awaits, and only then. The clean-stop marker's
    // observer awaited the shared drain through a repeat stop(), so the back-offs stayed held after `stop(timeout)` had answered
    // (measured: the process lived ~69 s on). Observed through `hasRef()`, read for what it can still mean (see `watchBackoffs`).
    //
    // The bundle's durable write runs CONCURRENTLY with its first attempt, and until it lands the back-off is held by the upload
    // itself (round 25): a stop() during that window cancels a back-off that is rightly held, which is not what this test is about
    // and made it fail up to 21 of 48 parallel runs. So the stop() comes once the write has landed and the back-off has let go: from then
    // on only a stop() CALLER may hold it, and it has released its hold by the time it answers and the back-offs are cancelled.
    it('after stop(timeout) answers, no retry back-off holds the process', async () => {
      const p = emitterProcess();
      const client = launch(
        'tok',
        baseOptions({ process: p.proc, captureStore: memStore(), transport: failingUploads() }),
      );
      const backoffs = watchBackoffs();
      try {
        // A report the SDK files itself (an application's own awaited report holds until it settles, as it should).
        void asInternalClient(client).logException(new Error('cannot be delivered'), {
          mechanism: 'uncaught',
        });
        const first = await backoffs.first; // the first back-off is waiting
        // Real I/O (an fsync'd write on a loaded runner), so a generous budget, kept BELOW the first back-off (5 s * 2 +/- 10%, so
        // >= 9 s): past it the back-off fires, and a fired timer's ref flag is frozen as it was. The condition ends the wait.
        await vi.waitFor(() => expect(first.hasRef()).toBe(false), { timeout: 8_000 });
        await expect(client.stop(50)).resolves.toBe(false);
        expect(backoffs.clearedWhileHeld).toEqual([]); // nobody held a back-off once stop(timeout) had answered...
        expect(backoffs.holding()).toEqual([]); // ...and none is left waiting that could
        expect(backoffs.isPending(first)).toBe(false); // stop gave up: its retries were cancelled (#327)
      } finally {
        backoffs.restore();
      }
    });

    // Round 25 (item 1): with round 24 no back-off of a report the SDK files itself held the process, so a crash the host survived
    // was LOST when there is no durable queue (an in-memory launch, recover:false) and the first attempt failed: the process ended
    // on its own in ~50 ms with nothing delivered, where it used to be delivered a back-off later. Now the report's own upload holds
    // its back-offs unless the durable queue has persisted it (the next launch then redelivers it). Observed through `hasRef()`.
    describe('a crash the host survived: its retry back-off holds the process unless the durable queue keeps it (round 25)', () => {
      /** Launch, crash (the host survives it), and hand the first back-off to `inspect` while it is still pending. */
      const backoffOf = async (
        over: Partial<BugseeLaunchOptions>,
        inspect: (backoff: { hasRef(): boolean }) => Promise<void>,
      ) => {
        const p = emitterProcess();
        p.ee.once('uncaughtException', () => {}); // the host handles it: no flush, no exit (round 24)
        const client = launchTracked(
          'tok',
          baseOptions({ process: p.proc, transport: failingUploads(), ...over }),
        );
        const backoffs = watchBackoffs();
        try {
          p.ee.emit('uncaughtException', new Error('host survived'));
          const backoff = await backoffs.first;
          await inspect(backoff);
          expect(backoffs.isPending(backoff)).toBe(true); // a live back-off, not one already cleared
          expect(p.exit).not.toHaveBeenCalled();
        } finally {
          backoffs.restore();
        }
        await client.stop(50);
      };

      it("capturedDataStore 'memory' (no durable queue): held, the report exists only in memory", async () => {
        await backoffOf({ capturedDataStore: 'memory', dataDir: undefined }, async (backoff) => {
          expect(backoff.hasRef()).toBe(true);
        });
      });

      it('recover:false (no durable queue, though on disk): held', async () => {
        await backoffOf({ recover: false }, async (backoff) => {
          expect(backoff.hasRef()).toBe(true);
        });
      });

      // The durable queue stages the bundle with an fsync'd atomic write (temp file, fsync, rename) that runs CONCURRENTLY with the
      // first attempt; until it lands the bundle exists only in memory and its back-off is rightly held (round 25). Reading `hasRef()`
      // the moment the back-off appeared raced that write: measured 12 of 24 parallel runs read `true` with the blob still a `.tmp`.
      // So wait for the write's own answer: the back-off lets go once it lands, and only then.
      it('the default disk store (durable queue): not held once persisted, the next launch redelivers it', async () => {
        const dataDir = privateDataDir(); // what baseOptions picks by default, named so its pending folder can be read
        await backoffOf({ dataDir }, async (backoff) => {
          // Real I/O (an fsync'd write on a loaded runner), so a generous budget, kept BELOW the first back-off (>= 9 s: see the stop
          // test above). The condition, not the budget, ends the wait.
          await vi.waitFor(() => expect(backoff.hasRef()).toBe(false), { timeout: 8_000 });
          expect(publishedBundles(dataDir)).toHaveLength(1); // released BECAUSE it is on disk for the next launch
        });
      });
    });

    it('stop() removes the recording sentinels with the handlers (a stopped SDK leaves no listener)', async () => {
      const p = emitterProcess();
      const client = launch('tok', baseOptions({ process: p.proc, captureStore: memStore() }));
      expect(p.ee.listenerCount('newListener')).toBe(1);
      await client.stop();
      for (const event of ['uncaughtException', 'unhandledRejection', 'SIGTERM', 'newListener']) {
        expect(p.ee.listenerCount(event)).toBe(0);
      }
    });
  });

  it('re-prints an uncaught exception to stderr, which installing a listener suppressed', async () => {
    // Operators lose the stack from their log pipeline otherwise — the first artifact they reach for.
    const fp = fakeProcess();
    launchTracked('tok', baseOptions({ process: fp.proc, captureStore: memStore() }));
    fp.fire('uncaughtException', new Error('boom'));
    await waitForExit(fp.exit);
    expect(fp.stderr.join('')).toContain('boom');
    expect(fp.stderr.join('')).toContain('launch.test'); // the real stack, not just the message
  });

  it('still exits cleanly when the runtime exposes no stderr to print to', async () => {
    // A non-Node process-like (or an injected double) may have no `stderr`. Losing the printed artifact is
    // acceptable; throwing while handling a crash is not.
    const fp = fakeProcess();
    (fp.proc as unknown as { stderr?: unknown }).stderr = undefined;
    launchTracked('tok', baseOptions({ process: fp.proc, captureStore: memStore() }));
    expect(() => fp.fire('uncaughtException', new Error('boom'))).not.toThrow();
    await waitForExit(fp.exit);
  });

  it('removes the rejection policy listener on stop() — a stopped SDK owns nothing', async () => {
    // stop() removed the uncaughtException listener and forgot the rejection listener added alongside it.
    // Measured: after stop(), `warn` + a rejection kept the process alive where the control exits 1, and
    // launch→stop→launch accumulated listeners (3), producing two prints and two exits per rejection.
    const fp = fakeProcess();
    const client = launch('tok', baseOptions({ process: fp.proc, captureStore: memStore() }));
    expect(fp.count('unhandledRejection')).toBe(2); // detection provider + policy
    await client.stop();
    expect(fp.count('unhandledRejection')).toBe(0);
    fp.fire('unhandledRejection', new Error('after stop'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fp.exit).not.toHaveBeenCalled();
  });

  it('does NOT let exitOnUncaught:false silently defeat `preserve` on the rejection path', async () => {
    // REVERSED, deliberately. This asserted that `exitOnUncaught:false` also suppressed the rejection exit,
    // on the reading that both options mean "do not end my process on the SDK's account".
    //
    // That reading reintroduces the exact `preserve` exists to prevent. Since Node 15 an unhandled
    // rejection terminates the process, so `preserve` — the DEFAULT — is what keeps a crashing service
    // crashing. Letting an option named for uncaught EXCEPTIONS silently downgrade it turns the service
    // into one that survives and reports exit 0 to systemd/k8s/CI, purely because the SDK is installed.
    // That is the "interceptors must not alter app behavior" principle inverted.
    //
    // Each option now governs the event it is named for. A host that wants neither path to exit sets
    // `unhandledRejections:'warn'`, which is precisely what that mode is for.
    const fp = fakeProcess();
    launchTracked(
      'tok',
      baseOptions({ process: fp.proc, captureStore: memStore(), exitOnUncaught: false }),
    );
    fp.fire('unhandledRejection', new Error('rejected'));
    // `waitForExit` (a polled `vi.waitFor`), like the other exit waits above — not a fixed sleep. The exit path is asynchronous (the
    // rejection is captured, the report assembled and flushed, and only then does the process exit), so
    // `setTimeout(20)` was a bet that the machine finishes in 20 ms. A loaded 2-core CI runner does not,
    // and these three failed there while passing locally on every Node version available here.
    await waitForExit(fp.exit); // Node's own outcome, preserved
    expect(fp.stderr.join('')).toContain('rejected');
  });

  it('lets `warn` opt out of the rejection exit, independently of exitOnUncaught', async () => {
    const fp = fakeProcess();
    launchTracked(
      'tok',
      baseOptions({
        process: fp.proc,
        captureStore: memStore(),
        exitOnUncaught: false,
        unhandledRejections: 'warn',
      }),
    );
    fp.fire('unhandledRejection', new Error('rejected'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fp.exit).not.toHaveBeenCalled();
    expect(fp.stderr.join('')).toContain('rejected'); // still reported and printed
  });

  it('does NOT exit under `preserve` when the HOST configured --unhandled-rejections=warn', async () => {
    // `preserve` means "reproduce Node's own outcome", and Node's outcome is not a constant: with this
    // flag a real process survives and exits 0 (verified). Exiting anyway kills a process Node would have
    // kept alive — the inversion of the very bug `preserve` prevents — and the previous escape hatch
    // (`exitOnUncaught:false`) no longer gates this path, so `preserve` has to ask rather than assume.
    const fp = fakeProcess();
    (fp.proc as unknown as { execArgv: string[] }).execArgv = ['--unhandled-rejections=warn'];
    launchTracked('tok', baseOptions({ process: fp.proc, captureStore: memStore() }));
    fp.fire('unhandledRejection', new Error('rejected'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fp.exit).not.toHaveBeenCalled();
    expect(fp.stderr.join('')).toContain('rejected'); // still captured and printed
  });

  it('still exits under `preserve` when the host flag says throw', async () => {
    const fp = fakeProcess();
    (fp.proc as unknown as { execArgv: string[] }).execArgv = ['--unhandled-rejections=throw'];
    launchTracked('tok', baseOptions({ process: fp.proc, captureStore: memStore() }));
    fp.fire('unhandledRejection', new Error('rejected'));
    // `waitForExit` (a polled `vi.waitFor`), like the other exit waits above — not a fixed sleep. The exit path is asynchronous (the
    // rejection is captured, the report assembled and flushed, and only then does the process exit), so
    // `setTimeout(20)` was a bet that the machine finishes in 20 ms. A loaded 2-core CI runner does not,
    // and these three failed there while passing locally on every Node version available here.
    await waitForExit(fp.exit);
  });

  it('still exits on a rejection under `preserve` with exitOnUncaught left at its default', async () => {
    const fp = fakeProcess();
    launchTracked('tok', baseOptions({ process: fp.proc, captureStore: memStore() }));
    fp.fire('unhandledRejection', new Error('rejected'));
    // `waitForExit` (a polled `vi.waitFor`), like the other exit waits above — not a fixed sleep. The exit path is asynchronous (the
    // rejection is captured, the report assembled and flushed, and only then does the process exit), so
    // `setTimeout(20)` was a bet that the machine finishes in 20 ms. A loaded 2-core CI runner does not,
    // and these three failed there while passing locally on every Node version available here.
    await waitForExit(fp.exit);
  });

  it('installs no uncaughtException handler when detectCrashes is false', () => {
    const fp = fakeProcess();
    launchTracked(
      'tok',
      baseOptions({ process: fp.proc, captureStore: memStore(), detectCrashes: false }),
    );
    expect(fp.count('uncaughtException')).toBe(0);
  });

  it('removes the crash handler on stop (a later uncaughtException neither flushes nor exits)', async () => {
    const fp = fakeProcess();
    const client = launch('tok', baseOptions({ process: fp.proc, captureStore: memStore() }));
    expect(fp.count('uncaughtException')).toBe(2); // detection provider + crash handler
    await client.stop();
    expect(fp.count('uncaughtException')).toBe(0); // both removed
    fp.fire('uncaughtException', new Error('after stop'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(fp.exit).not.toHaveBeenCalled();
  });

  it('tags every SDK request with X-Bugsee-Internal and targets the default endpoint', async () => {
    const transport = uploadTransport();
    const client = launchTracked('tok', baseOptions({ transport, captureStore: memStore() }));
    await client.logException(new Error('x'));
    expect(transport.mock.calls[0]?.[0]).toBe('https://api.bugsee.com/v2/sessions');
    // The control-plane calls carry x-bugsee-internal via BugseeApi already; the transport wrapper's
    // unique job is tagging the signed S3 PUT (the uploader sets no such header), so assert it there.
    const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
    expect((put?.[1] as HttpRequestOptions).headers?.['x-bugsee-internal']).toBe('1');
  });

  it('honours a custom endpoint', async () => {
    const transport = uploadTransport();
    const client = launchTracked(
      'tok',
      baseOptions({ transport, captureStore: memStore(), endpoint: 'https://eu.bugsee.test' }),
    );
    await client.logException(new Error('x'));
    expect(transport.mock.calls[0]?.[0]).toBe('https://eu.bugsee.test/v2/sessions');
  });

  it('builds a Node environment envelope with sdk version, gates, and app defaults', async () => {
    const transport = uploadTransport();
    const client = launchTracked('tok', baseOptions({ transport, captureStore: memStore() }));
    await client.logException(new Error('x'));
    const sessionBody = JSON.parse(
      String((transport.mock.calls[0]?.[1] as HttpRequestOptions).body),
    ) as { environment: EnvironmentEnvelope };
    const env = sessionBody.environment;
    expect(env.runtime.type).toBe('node');
    expect(env.runtime.version).toBe('20.1.2'); // from the injected probe
    // friendly captureNetwork:false → canonical com.bugsee.option.capture.network → colon wire form
    expect(env.sdk.options).toMatchObject({
      [optionKeyToWire(BugseeOption.CaptureLogs)]: true,
      [optionKeyToWire(BugseeOption.CaptureNetwork)]: false,
    });
    expect(env.app?.package_id).toBe('unknown'); // default when appId omitted
  });

  it('reports maxDataSize (default 50 MB) in the wire-form sdk.options, and honors an override', async () => {
    const sdkOptions = async (over: Partial<BugseeLaunchOptions>) => {
      const transport = uploadTransport();
      // Fresh carrier per call so each launch is independent (the per-process singleton guard would
      // otherwise ignore the second launch in this test).
      const client = launchTracked(
        'tok',
        baseOptions({ transport, captureStore: memStore(), carrier: {}, ...over }),
      );
      await client.logException(new Error('x'));
      const env = (
        JSON.parse(String((transport.mock.calls[0]?.[1] as HttpRequestOptions).body)) as {
          environment: EnvironmentEnvelope;
        }
      ).environment;
      return env.sdk.options as Record<string, unknown>;
    };
    expect((await sdkOptions({}))[optionKeyToWire(BugseeOption.MaxDataSize)]).toBe(50); // default
    expect((await sdkOptions({ maxDataSize: 7 }))[optionKeyToWire(BugseeOption.MaxDataSize)]).toBe(
      7,
    );
  });

  it('registers the process-global interceptor singletons on the carrier (one patch each)', () => {
    const carrier = {};
    launchTracked('tok', baseOptions({ captureStore: memStore(), carrier }));
    const reg = getCarrier(carrier).interceptors;
    expect(reg.get('console')).toBeDefined();
    expect(reg.get('node-http')).toBeDefined();
    expect(reg.get('fetch')).toBeDefined();
    // console + node-http + the 6 cross-runtime network leaves = 8 process-global interceptors.
    // The sendBeacon leaf is registered on every runtime; on node it self-skips (no navigator).
    expect(reg.get('sendbeacon')).toBeDefined();
    expect(reg.size).toBe(8);
  });

  it('is a per-process singleton: a second launch() warns, is ignored, and returns the first client', async () => {
    const carrier = {};
    const onError = vi.fn();
    const first = launchTracked('tok', baseOptions({ captureStore: memStore(), carrier, onError }));
    const console1 = getCarrier(carrier).interceptors.get('console');
    expect(getCarrier(carrier).interceptors.size).toBe(8);

    const second = launchTracked(
      'tok',
      baseOptions({ captureStore: memStore(), carrier, onError }),
    );
    expect(second).toBe(first); // the repeat launch built nothing new — same client back
    expect(onError).toHaveBeenCalledTimes(1); // warned once
    expect(getCarrier(carrier).interceptors.get('console')).toBe(console1); // not re-wired
    expect(getCarrier(carrier).interceptors.size).toBe(8); // not doubled

    // After stop() the singleton is released, so a later launch() builds a fresh client.
    await first.stop();
    const third = launchTracked('tok', baseOptions({ captureStore: memStore(), carrier, onError }));
    expect(third).not.toBe(first);
  });

  it('passes through app identity and a custom sdk version', async () => {
    const transport = uploadTransport();
    const client = launchTracked(
      'tok',
      baseOptions({
        transport,
        captureStore: memStore(),
        appId: 'com.acme.app',
        appVersion: '2.5.0',
        appBuild: '42',
        sdkVersion: '9.9.9',
      }),
    );
    await client.logException(new Error('x'));
    const env = (
      JSON.parse(String((transport.mock.calls[0]?.[1] as HttpRequestOptions).body)) as {
        environment: EnvironmentEnvelope;
      }
    ).environment;
    expect(env.app).toMatchObject({ package_id: 'com.acme.app', version: '2.5.0', build: '42' });
    expect(env.sdk.version).toBe('9.9.9');
  });

  it('persists capture to a file-backed store under the per-instance subtree when dataDir is set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-launch-'));
    launchTracked('tok', baseOptions({ dataDir: dir, instanceIdentity: FIXED_INSTANCE }));
    console.log('to-disk-from-launch-test');
    // The file store lays out chunk dirs under <dataDir>/<instanceId>/capture/<gen13>/<chunk12>/{meta,…}.
    const cap = join(dir, '1-0-x', 'capture');
    expect(readdirSync(cap).some((name) => /^\d{13}$/.test(name))).toBe(true);
  });

  it('uses the injected clock for the file-backed generation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-launch-clk-'));
    launchTracked(
      'tok',
      baseOptions({ dataDir: dir, clock: fixedClock, instanceIdentity: FIXED_INSTANCE }),
    );
    console.log('to-disk-with-clock');
    // generation = clock.wallNow() = 1000 → the zero-padded-to-13 generation dir name.
    expect(readdirSync(join(dir, '1-0-x', 'capture'))).toContain('0000000001000');
  });

  it('uses the BATCHED capture writer: buffered entries are flushed to disk on stop()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-batched-'));
    const client = launchTracked(
      'tok',
      baseOptions({ dataDir: dir, clock: fixedClock, instanceIdentity: FIXED_INSTANCE }),
    );
    console.log('batched-capture-marker-xyz'); // → console interceptor → log capture → batched append
    await client.stop(); // dispose() flushes + closes the batched writer's handles

    const cap = join(dir, '1-0-x', 'capture');
    const data = readdirSync(cap, { recursive: true })
      .map((n) => join(cap, n.toString()))
      .filter((p) => statSync(p).isFile())
      .map((p) => readFileSync(p, 'utf8'))
      .join('');
    expect(data).toContain('batched-capture-marker-xyz'); // durable on disk after the dispose flush
  });

  it('captureWriter: "worker" wires the OFF-THREAD ring writer; entries are drained to disk by stop()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-worker-ring-'));
    const client = launchTracked(
      'tok',
      baseOptions({
        dataDir: dir,
        clock: fixedClock,
        captureWriter: 'worker', // the Phase-2 off-thread path (real worker_threads + the SAB ring)
        instanceIdentity: FIXED_INSTANCE,
        captureSystemTraces: false,
        captureSystemEvents: false,
      }),
    );
    console.log('worker-ring-marker-xyz'); // → log capture → encode-in-place into the ring → worker → disk
    await client.stop(); // dispose() → worker.stop() drains the ring + bounded-terminates the worker

    const cap = join(dir, '1-0-x', 'capture');
    const data = readdirSync(cap, { recursive: true })
      .map((n) => join(cap, n.toString()))
      .filter((p) => statSync(p).isFile())
      .map((p) => readFileSync(p, 'utf8'))
      .join('');
    expect(data).toContain('worker-ring-marker-xyz'); // the off-thread worker drained it before stop returned
  });

  it('flushes the batched writer on process exit (the last synchronous hook — a clean shutdown loses nothing)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-exit-flush-'));
    const proc = fakeProcess();
    try {
      launchTracked(
        'tok',
        baseOptions({
          dataDir: dir,
          clock: fixedClock,
          process: proc.proc,
          instanceIdentity: FIXED_INSTANCE,
          captureSystemEvents: false,
          captureSystemTraces: false,
        }),
      );
      console.log('exit-flush-marker-abc'); // → log capture → batched append (buffered, not yet on disk)
      const cap = join(dir, FIXED_INSTANCE_ID, 'capture');
      const read = (): string =>
        readdirSync(cap, { recursive: true })
          .map((n) => join(cap, n.toString()))
          .filter((p) => statSync(p).isFile())
          .map((p) => readFileSync(p, 'utf8'))
          .join('');
      expect(read()).not.toContain('exit-flush-marker-abc'); // still buffered before exit
      proc.fire('exit', 0); // node's synchronous final hook
      expect(read()).toContain('exit-flush-marker-abc'); // flushed to the page cache before the process goes
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes the exit-flush handler on stop() (no leak across a relaunch)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-exit-off-'));
    const proc = fakeProcess();
    try {
      const client = launchTracked(
        'tok',
        baseOptions({
          dataDir: dir,
          clock: fixedClock,
          process: proc.proc,
          instanceIdentity: FIXED_INSTANCE,
          captureSystemEvents: false,
        }),
      );
      expect(proc.count('exit')).toBe(2); // the uncaught-upgrade hook and the exit-flush hook are installed
      await client.stop();
      expect(proc.count('exit')).toBe(0); // …and removed on stop
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // WAVE 6.1 — `'exit'` NEVER FIRES ON A SIGNAL, so every graceful container shutdown lost the buffer.
  //
  // Measured against a real node process: `kill -TERM` gives exit code 143 and the `'exit'` handler does
  // not run at all. SIGTERM is how Kubernetes, Docker and systemd stop a process, so the flush hook was
  // installed for the one path that matters least (a drained event loop) and absent from the normal one.
  //
  // The original comment rejected a signal handler because it "would swallow the signal" — correct, and
  // the reason this is done the way it is: flush, remove our own listener, then RE-RAISE, so the default
  // disposition still applies and the exit code is still 143. And, like the crash policy, only when Bugsee
  // is the SOLE handler: a host with its own SIGTERM handler has taken responsibility for the outcome.
  describe('flush on SIGTERM/SIGINT/SIGHUP', () => {
    const withDataDir = (
      run: (dir: string, proc: ReturnType<typeof fakeProcess>) => void,
    ): void => {
      const dir = mkdtempSync(join(tmpdir(), 'bugsee-signal-'));
      const proc = fakeProcess();
      try {
        run(dir, proc);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it.each(['SIGTERM', 'SIGINT', 'SIGHUP'])('flushes on %s', (signal) => {
      withDataDir((dir, proc) => {
        const client = launchTracked(
          'tok',
          baseOptions({
            dataDir: dir,
            clock: fixedClock,
            process: proc.proc,
            instanceIdentity: FIXED_INSTANCE,
            captureSystemEvents: false,
          }),
        );
        const cs = client.getService(ChunkStorageToken) as { flushSync: () => void };
        const flushed = vi.fn();
        cs.flushSync = flushed;
        proc.fire(signal);
        expect(flushed).toHaveBeenCalled();
      });
    });

    it('RE-RAISES the signal so the process still dies with the right code', () => {
      // The whole reason a signal handler was avoided. Installing one suppresses Node's default, so it has
      // to be handed back: remove our listener, then re-raise.
      withDataDir((dir, proc) => {
        launchTracked(
          'tok',
          baseOptions({
            dataDir: dir,
            clock: fixedClock,
            process: proc.proc,
            instanceIdentity: FIXED_INSTANCE,
            captureSystemEvents: false,
          }),
        );
        expect(proc.count('SIGTERM')).toBe(1);
        proc.fire('SIGTERM');
        expect(proc.count('SIGTERM')).toBe(0); // listener removed…
        expect(proc.kill).toHaveBeenCalledWith(process.pid, 'SIGTERM'); // …and the signal re-raised
      });
    });

    it('does NOT re-raise when the HOST has its own handler', () => {
      // The host suppressed Node's default itself and owns the outcome; killing its process because Bugsee
      // is installed is the defect in another costume. Still flushes.
      withDataDir((dir, proc) => {
        proc.addHostListener('SIGTERM');
        const client = launchTracked(
          'tok',
          baseOptions({
            dataDir: dir,
            clock: fixedClock,
            process: proc.proc,
            instanceIdentity: FIXED_INSTANCE,
            captureSystemEvents: false,
          }),
        );
        const cs = client.getService(ChunkStorageToken) as { flushSync: () => void };
        const flushed = vi.fn();
        cs.flushSync = flushed;
        proc.fire('SIGTERM');
        expect(flushed).toHaveBeenCalled();
        expect(proc.kill).not.toHaveBeenCalled();
      });
    });

    it('removes the signal listeners on stop()', () => {
      withDataDir((dir, proc) => {
        const client = launchTracked(
          'tok',
          baseOptions({
            dataDir: dir,
            clock: fixedClock,
            process: proc.proc,
            instanceIdentity: FIXED_INSTANCE,
            captureSystemEvents: false,
          }),
        );
        expect(proc.count('SIGTERM')).toBe(1);
        void client.stop();
        expect(proc.count('SIGTERM')).toBe(0);
      });
    });
  });

  it('swallows a flush failure on exit, routing it to onError (never throws out of the exit hook)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-exit-boom-'));
    const proc = fakeProcess();
    const onError = vi.fn();
    try {
      const client = launchTracked(
        'tok',
        baseOptions({
          dataDir: dir,
          clock: fixedClock,
          process: proc.proc,
          onError,
          instanceIdentity: FIXED_INSTANCE,
          captureSystemEvents: false,
        }),
      );
      const cs = client.getService(ChunkStorageToken) as { flushSync: () => void };
      const boom = new Error('exit flush boom');
      cs.flushSync = () => {
        throw boom;
      };
      expect(() => proc.fire('exit', 0)).not.toThrow();
      expect(onError).toHaveBeenCalledWith(boom);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes owner.json and the .live heartbeat under the instance subtree', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-owner-'));
    launchTracked('tok', baseOptions({ dataDir: dir, instanceIdentity: FIXED_INSTANCE }));
    expect(existsSync(join(dir, FIXED_INSTANCE_ID, 'owner.json'))).toBe(true); // peer attribution/liveness
    expect(existsSync(join(dir, FIXED_INSTANCE_ID, '.live'))).toBe(true); // heartbeat beat once on launch
  });

  it('defaults the transport to node-utils httpRequest when none is injected', () => {
    // No transport supplied → the real httpRequest is wired (assigned, never called: no report here).
    const client = launch('tok', {
      process: fakeProcess().proc,
      systemProbe: probe,
      systemMetricsSampler: () => [],
      captureNetwork: false,
      captureStore: memStore(),
    });
    clients.push(client);
    expect(client.isLaunched()).toBe(true);
  });

  it('routes a provider-start failure to onError and still launches (never throws)', () => {
    const onError = vi.fn();
    // The system-traces provider samples on start; a sampler that throws makes its start() throw.
    // launch must isolate that to onError and still come up launched (the guarantee).
    const client = launchTracked(
      'tok',
      baseOptions({
        captureStore: memStore(),
        onError,
        clock: fixedClock,
        scheduler: fakeScheduler().scheduler,
        systemMetricsSampler: () => {
          throw new Error('sampler boom');
        },
      }),
    );
    expect(client.isLaunched()).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe('sampler boom');
  });

  it('uses the real Node process / system probe / metrics sampler when not injected', async () => {
    // Omit process, systemProbe and systemMetricsSampler → real defaults wire in. Detection +
    // system events off so the real process is never subscribed; system traces on exercises the
    // real Node sampler (an initial real memory/cpu/event-loop sample).
    const store = memStore();
    launchTracked('tok', {
      transport: uploadTransport(),
      captureStore: store,
      captureNetwork: false,
      detectCrashes: false,
      captureSystemEvents: false,
    });
    const traces = await drain(store, 'traces.system');
    expect(traces?.some((e) => (e.data as { name: string }).name === 'process_memory_rss')).toBe(
      true,
    );
  });

  it('enables network capture by default (captureNetwork omitted)', () => {
    // captureNetwork omitted → defaults on → the network provider starts and patches the real
    // global fetch / node:http; afterEach stop() restores them.
    const client = launchTracked('tok', {
      process: fakeProcess().proc,
      transport: uploadTransport(),
      systemProbe: probe,
      systemMetricsSampler: () => [],
      captureStore: memStore(),
      detectCrashes: false,
    });
    expect(client.isLaunched()).toBe(true);
  });

  it('re-uploads a bundle left by a prior crashed run on launch (durable recovery)', async () => {
    const { store, map } = bundleMemStore();
    map.set('leftover', pendingBundle('recovered-crash'));
    const transport = uploadTransport();
    launchTracked(
      'tok',
      baseOptions({
        process: fakeProcess().proc,
        transport,
        captureStore: memStore(),
        bundleStore: store,
      }),
    );
    await vi.waitFor(() => expect(map.has('leftover')).toBe(false)); // re-uploaded → removed
    const issue = transport.mock.calls.find(([url]) => url.endsWith('/v2/issues'));
    expect(JSON.parse(String((issue?.[1] as HttpRequestOptions).body)).summary).toBe(
      'recovered-crash',
    );
  });

  it('persists a report bundle and removes it on success (durable queue)', async () => {
    const { store, map, puts } = bundleMemStore();
    const transport = uploadTransport();
    const client = launchTracked(
      'tok',
      // onError threaded into the durable pipeline (a real, error-free run here).
      baseOptions({ transport, captureStore: memStore(), bundleStore: store, onError: vi.fn() }),
    );
    await client.logException(new Error('boom'));
    await client.flush(); // the upload does not wait for a streamed staging: flush() does
    expect(puts).toHaveLength(1); // staged durably
    expect(map.size).toBe(0); // confirmed delivered → durable copy removed
  });

  it('removes a durable copy whose write lands after the upload settled', async () => {
    const { store, map, puts } = bundleMemStore();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowStore: BundleStore = {
      ...store,
      async putFrame(id, header, body) {
        await gate;
        store.put(id, new Uint8Array([...header, ...(await body.bytes())]));
      },
    };
    const client = launchTracked(
      'tok',
      baseOptions({
        transport: uploadTransport(),
        captureStore: memStore(),
        bundleStore: slowStore,
      }),
    );
    await expect(client.logException(new Error('boom'))).resolves.toMatchObject({ ok: true });
    expect(puts).toHaveLength(0); // delivered while the write is still held back
    release();
    await client.flush();
    expect(puts).toHaveLength(1);
    expect(map.size).toBe(0); // the late blob has nothing left to retry
  });

  it('does not re-upload leftovers (or persist) when recover is false', async () => {
    const { store, map } = bundleMemStore();
    map.set('leftover', pendingBundle('should-not-upload'));
    const transport = uploadTransport();
    launchTracked(
      'tok',
      baseOptions({ transport, captureStore: memStore(), bundleStore: store, recover: false }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(map.has('leftover')).toBe(true); // durable disabled → leftover untouched
    expect(transport.mock.calls).toHaveLength(0); // nothing re-uploaded
  });

  it('launches with all defaults (in-memory store, global timers, no overrides)', async () => {
    // Only the seams needed to avoid real process/network/perf_hooks + global patching; everything
    // else (clock, scheduler, onError) defaults — exercising those omitted branches. capturedDataStore:
    // 'memory' keeps this on the in-memory path (disk is the default now) so it stays hermetic.
    const client = launch('tok', {
      process: fakeProcess().proc,
      transport: uploadTransport(),
      systemProbe: probe,
      systemMetricsSampler: () => [],
      captureNetwork: false,
      capturedDataStore: 'memory',
    });
    clients.push(client);
    expect(client.isLaunched()).toBe(true);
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
    return { status: 200, headers: {}, body: new Uint8Array() };
  });
  return { fn, puts };
}

const logRecord = (data: unknown): StoredEntry => ({
  type: 'log',
  timestamp: 1,
  serialized: JSON.stringify({ timestamp: 1, data }),
});

// A deterministic identity for the LIVE launch (so its subtree path is predictable in assertions).
const FIXED_INSTANCE = { pid: 1, threadId: 0, nonce: () => 'x' };
const FIXED_INSTANCE_ID = '1-0-x';
// A DEAD sibling instance's subtree name — a prior crashed run the coordinator must recover + remove.
const PRIOR_INSTANCE = '9-9-prior';

// Write a dead-pid owner.json so the liveness gate sees the seeded sibling as dead (recoverable).
const writeDeadOwner = (sub: string): void => {
  mkdirSync(sub, { recursive: true });
  writeFileSync(
    join(sub, 'owner.json'),
    JSON.stringify({
      instanceId: PRIOR_INSTANCE,
      pid: 999_999,
      threadId: 0,
      startedAt: 1,
      version: '0',
    }),
  );
};

// Seed a prior crashed instance's subtree under `<dataDir>/<PRIOR_INSTANCE>/`: a closed chunk generation +
// (optionally) a pending-incident marker. The live launch's coordinator scans it as a dead sibling.
function seedPriorGeneration(
  dataDir: string,
  gen: number,
  data: unknown,
  withMarker: boolean,
): void {
  const sub = join(dataDir, PRIOR_INSTANCE);
  writeDeadOwner(sub);
  const backend = createFileChunkBackend(createFsChunkStorage(join(sub, 'capture')), {
    generation: gen,
    cleanOtherGenerations: false,
  });
  backend.openPart({ generation: gen, number: 0 }, gen);
  backend.appendEntry({ generation: gen, number: 0 }, logRecord(data));
  backend.closePart({ generation: gen, number: 0 }, gen + 100, 0);
  if (withMarker) {
    createNodeReportMarkerStore(join(sub, 'incidents')).put({
      generation: gen,
      request: createReportingRequest({ source: { type: 'crash' }, id: 'inc-1' }),
      attributes: {},
      userIdentifier: null,
    });
  }
}

describe('logException of a failed module load', () => {
  const crashFramesOf = async (error: unknown) => {
    const transport = uploadTransport();
    const client = launchTracked('tok', baseOptions({ transport, captureStore: memStore() }));
    await client.logException(error);
    const put = transport.mock.calls.find(([u]) => u === 'https://s3.test/put');
    const crash = JSON.parse(
      strFromU8(
        unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array)['crash.json'] as Uint8Array,
      ),
    ) as { exception: { frames: { function?: string; trace: string }[] } };
    return crash.exception.frames;
  };

  it('names the failed module first for a Bun ResolveMessage, which has no stack frames', async () => {
    const error = new Error("Cannot find module './nope.mjs' imported from /app/main.mjs");
    error.name = 'ResolveMessage';
    error.stack = `ResolveMessage: ${error.message}`;
    Object.assign(error, {
      code: 'ERR_MODULE_NOT_FOUND',
      specifier: './nope.mjs',
      referrer: '/app/main.mjs',
      importKind: 'import-statement',
    });
    const frames = await crashFramesOf(error);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.trace).toContain('import()');
    expect(frames[0]?.trace).toContain('nope.mjs');
  });

  it('puts the failed module ahead of the loader internals Node gives for ERR_MODULE_NOT_FOUND', async () => {
    const error = new Error("Cannot find module '/app/nope.mjs' imported from /app/main.mjs");
    error.stack = `Error [ERR_MODULE_NOT_FOUND]: ${error.message}\n    at finalizeResolution (node:internal/modules/esm/resolve:241:11)`;
    Object.assign(error, { code: 'ERR_MODULE_NOT_FOUND', url: 'file:///app/nope.mjs' });
    const frames = await crashFramesOf(error);
    expect(frames[0]?.trace).toContain('nope.mjs');
    expect(frames.some((f) => f.trace.includes('finalizeResolution'))).toBe(true);
  });

  it('leaves an ordinary error alone', async () => {
    const frames = await crashFramesOf(new Error('ordinary'));
    expect(frames.some((f) => f.trace.includes('import()'))).toBe(false);
  });
});

describe('launch — system trace producers', () => {
  it('the default producers go through the per-process ProcessTracker registry accessor', async () => {
    const fs = fakeScheduler();
    // Deterministic core count: the real os.cpus() can be empty (some containers), which omits the cpu sample. The
    // launch's rebind merges, so this seam survives it.
    processTrackerFor({ cpuCount: () => 2 });
    launchTracked(
      'tok',
      baseOptions({
        captureStore: memStore(),
        clock: fixedClock,
        scheduler: fs.scheduler,
        systemMetricsSampler: undefined,
      }),
    );
    // the launch's producers are subscribed to THE `process` singleton: its cpu stage is armed and the tick is
    // driven by the launch's scheduler (no sample exists before the first tick)
    const tracker = processTrackerFor();
    expect(tracker.current('cpu')).toBeUndefined();
    const ticks = fs.calls.filter((c) => c.ms === 1000);
    expect(ticks.length).toBeGreaterThan(0);
    for (const t of ticks) t.cb();
    expect(typeof tracker.current('cpu')?.processPct).toBe('number');
    // a relaunch shares the SAME tracker (no second instance, no second set of sources)
    expect(processTrackerFor()).toBe(tracker);
  });

  it('a launch reports its onError to the shared tracker (latest launch wins)', async () => {
    const onError = vi.fn();
    launchTracked(
      'tok',
      baseOptions({
        captureStore: memStore(),
        clock: fixedClock,
        scheduler: fakeScheduler().scheduler,
        systemMetricsSampler: undefined,
        onError,
      }),
    );
    const spy = vi.spyOn(process, 'memoryUsage').mockImplementation(() => {
      throw new Error('memoryUsage boom');
    });
    try {
      expect(processTrackerFor().current('memory')).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(onError.mock.calls.map((c) => (c[0] as Error).message)).toContain('memoryUsage boom');
  });

  const producerDeps = (fs: ReturnType<typeof fakeScheduler>) => {
    const calls: string[] = [];
    const perfHooks = {
      monitorEventLoopDelay: () => {
        calls.push('monitor');
        return {
          enable: () => void calls.push('enable'),
          disable: () => void calls.push('disable'),
          reset() {},
          mean: 0,
          max: 0,
          percentile: () => 0,
        };
      },
      eventLoopUtilization: () => ({ utilization: 0, idle: 1, active: 0 }),
    };
    return { calls, deps: { perfHooks, scheduler: fs.scheduler } };
  };

  it.each([
    { label: 'lag measured', over: {} },
    { label: 'lag opted out', over: { measuresEventLoopDelay: false } },
  ])('the producers ($label) attach nothing when captureSystemTraces is false, and release everything on stop()', async ({
    over,
  }) => {
    const fs = fakeScheduler();
    const trackerTimers = fakeScheduler(); // the shared tracker's OWN scheduler, separate from the launch's
    const { calls, deps } = producerDeps(trackerTimers);
    const lagMeasured = !('measuresEventLoopDelay' in over);
    const off = launchTracked(
      'tok',
      baseOptions({
        captureStore: memStore(),
        clock: fixedClock,
        scheduler: fs.scheduler,
        captureSystemTraces: false,
        captureSystemEvents: false, // the `gc` event shares the tracker's timer: off, so nothing at all is armed
        systemMetricsSampler: undefined,
        systemTraceProducers: createNodeSystemTraceProducers({ ...deps, ...over }),
      }),
    );
    expect(calls).toEqual([]);
    expect(trackerTimers.calls).toHaveLength(0); // no sampling timer registered
    await off.stop();
    expect(calls).toEqual([]);
    expect(trackerTimers.calls).toHaveLength(0);
    const on = launchTracked(
      'tok',
      baseOptions({
        captureStore: memStore(),
        clock: fixedClock,
        scheduler: fs.scheduler,
        systemMetricsSampler: undefined,
        systemTraceProducers: createNodeSystemTraceProducers({ ...deps, ...over }),
      }),
    );
    expect(calls).toEqual(lagMeasured ? ['monitor', 'enable'] : []);
    expect(trackerTimers.calls.map((c) => c.ms)).toEqual([1000]); // exactly one sampling timer
    await on.stop();
    expect(calls.at(-1)).toBe(lagMeasured ? 'disable' : undefined);
  });

  it.each([
    { maxRecordingTime: 20, refreshMs: 5000 }, // 20s/4 = 5s
    { maxRecordingTime: 8, refreshMs: 2000 }, // 8s/4 = 2s, exactly the floor
    { maxRecordingTime: 2, refreshMs: 2000 }, // 0.5s clamped up to the 2s floor (2 x the 1s interval)
    { maxRecordingTime: 600, refreshMs: 10_000 }, // 150s clamped down to 10s
  ])('refreshes a held trace after $refreshMs ms (recording window $maxRecordingTime s)', async ({
    maxRecordingTime,
    refreshMs,
  }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(0);
      const fs = fakeScheduler();
      const store = memStore();
      const once: TraceProducer = {
        name: 'once',
        start: (sink) => sink.emit('held_trace' as TraceName, 1, undefined, { hold: true }),
        stop: () => {},
      };
      launchTracked(
        'tok',
        baseOptions({
          captureStore: store,
          scheduler: fs.scheduler,
          maxRecordingTime,
          systemMetricsSampler: undefined,
          systemTraceProducers: [once],
        }),
      );
      const tick = fs.calls.find((c) => c.ms === 1000)?.cb;
      const count = async () =>
        ((await drain(store, 'traces.system')) ?? []).filter(
          (e) => (e.data as { name: string }).name === 'held_trace',
        ).length;
      expect(await count()).toBe(1);
      vi.setSystemTime(refreshMs - 1);
      tick?.();
      expect(await count()).toBe(1);
      vi.setSystemTime(refreshMs);
      tick?.();
      expect(await count()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('captureDiskSpace (opt-in disk_mem_* for the data dir volume)', () => {
    const diskNames = async (store: ReturnType<typeof memStore>) =>
      ((await drain(store, 'traces.system')) ?? [])
        .map((e) => e.data as { name: string; value: number })
        .filter((d) => d.name.startsWith('disk_mem_'));
    const waitForDisk = async (store: ReturnType<typeof memStore>) => {
      for (let i = 0; i < 100; i++) {
        const got = await diskNames(store);
        if (got.length > 0) return got;
        await new Promise((r) => setTimeout(r, 10));
      }
      return [];
    };

    it('reports integer-MB free/total of the dataDir volume when enabled', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'bugsee-disk-'));
      const store = memStore();
      const client = launchTracked(
        'tok',
        baseOptions({
          dataDir: dir,
          captureStore: store,
          systemMetricsSampler: undefined,
          captureDiskSpace: true,
        }),
      );
      const got = await waitForDisk(store);
      const total = got.find((d) => d.name === 'disk_mem_total')?.value;
      const free = got.find((d) => d.name === 'disk_mem_free')?.value;
      expect(Number.isInteger(total) && (total as number) > 0).toBe(true);
      expect(Number.isInteger(free) && (free as number) <= (total as number)).toBe(true);
      await client.stop(50);
    });

    // The producer reads statfs SYNCHRONOUSLY when it starts (launch), so "never called" needs no waiting.
    it('is OFF by default, and for any non-boolean-true value', () => {
      for (const v of [undefined, 'true', 1, {}, 'false', 0, null]) {
        const dir = mkdtempSync(join(tmpdir(), 'bugsee-disk-'));
        const paths: string[] = [];
        launchTracked(
          'tok',
          baseOptions({
            dataDir: dir,
            captureStore: memStore(),
            systemMetricsSampler: undefined,
            diskStatfs: async (path) => {
              paths.push(path);
              return { bsize: 1, bavail: 1, blocks: 1 };
            },
            ...(v === undefined ? {} : { captureDiskSpace: v as unknown as boolean }),
          }),
        );
        expect(paths, String(v)).toEqual([]);
      }
    });

    it('is omitted when the data dir is unusable and the launch degrades to memory', () => {
      const dir = mkdtempSync(join(tmpdir(), 'bugsee-disk-'));
      const file = join(dir, 'not-a-dir');
      writeFileSync(file, 'x');
      const paths: string[] = [];
      launchTracked(
        'tok',
        baseOptions({
          dataDir: file,
          captureStore: memStore(),
          systemMetricsSampler: undefined,
          captureDiskSpace: true,
          diskStatfs: async (path) => {
            paths.push(path);
            return { bsize: 1, bavail: 1, blocks: 1 };
          },
          onError: () => {},
        }),
      );
      expect(paths).toEqual([]);
    });

    it('is added to caller-supplied systemTraceProducers too (the opt-in is explicit)', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'bugsee-disk-'));
      const store = memStore();
      let ownStarted = false;
      const own: TraceProducer = {
        name: 'own',
        start: () => {
          ownStarted = true;
        },
        stop: () => {},
      };
      const client = launchTracked(
        'tok',
        baseOptions({
          dataDir: dir,
          captureStore: store,
          systemMetricsSampler: undefined,
          systemTraceProducers: [own],
          captureDiskSpace: true,
        }),
      );
      expect((await waitForDisk(store)).length).toBeGreaterThan(0);
      expect(ownStarted).toBe(true); // the caller's producers are kept, the disk one is added
      await client.stop(50);
    });

    it("goes through the per-process StorageTracker registry accessor when on (one shared tracker, this launch's data dir)", async () => {
      const dir = mkdtempSync(join(tmpdir(), 'bugsee-disk-'));
      const fs = fakeScheduler();
      vi.mocked(storageTrackerFor).mockClear();
      const paths: string[] = [];
      const onError = vi.fn();
      launchTracked(
        'tok',
        baseOptions({
          dataDir: dir,
          captureStore: memStore(),
          systemMetricsSampler: undefined,
          captureDiskSpace: true,
          scheduler: fs.scheduler,
          diskStatfs: async (path) => {
            paths.push(path);
            return { bsize: 1024 * 1024, bavail: 5, blocks: 9 };
          },
          onError,
        }),
      );
      // the disk_mem_* producer (an explicit captureStore means no durable store, so no protection feed)
      const calls = vi.mocked(storageTrackerFor).mock.calls;
      expect(calls).toHaveLength(1);
      expect(calls[0]?.[0]).toMatchObject({ dataDir: dir, scheduler: fs.scheduler });
      // the launch's onError, guarded once at launch: a different function that forwards to the application's
      expect(calls[0]?.[1]).not.toBe(onError);
      const guardProbe = new Error('probe');
      (calls[0]?.[1] as (error: unknown) => void)(guardProbe);
      expect(onError).toHaveBeenLastCalledWith(guardProbe);
      // the launch's producer is subscribed to THE process singleton: its poll is armed (5 s, the launch's scheduler)
      expect(fs.calls.some((c) => c.ms === 5000)).toBe(true);
      expect(paths).toEqual([dir]);
      await new Promise((r) => setTimeout(r, 0));
      expect(storageTrackerFor({ dataDir: dir }).current()).toEqual({
        freeBytes: 5 * 1024 * 1024,
        totalBytes: 9 * 1024 * 1024,
      });
    });

    it('creates no StorageTracker when the opt-in is off or there is no data dir', () => {
      vi.mocked(storageTrackerFor).mockClear();
      launchTracked(
        'tok',
        baseOptions({
          dataDir: mkdtempSync(join(tmpdir(), 'bugsee-disk-')),
          captureStore: memStore(),
          systemMetricsSampler: undefined,
        }),
      );
      launchTracked(
        'tok',
        baseOptions({
          captureStore: memStore(),
          capturedDataStore: 'memory',
          systemMetricsSampler: undefined,
          captureDiskSpace: true,
        }),
      );
      expect(storageTrackerFor).not.toHaveBeenCalled();
    });

    it('does not build the disk producer (nor touch the shared tracker) when systemMetricsSampler replaces the producer list', () => {
      vi.mocked(storageTrackerFor).mockClear();
      launchTracked(
        'tok',
        baseOptions({
          dataDir: mkdtempSync(join(tmpdir(), 'bugsee-disk-')),
          captureStore: memStore(),
          captureDiskSpace: true, // baseOptions carries a systemMetricsSampler
        }),
      );
      expect(storageTrackerFor).not.toHaveBeenCalled();
    });

    it('measures the effective data dir (never / or the cwd), through the statfs seam', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'bugsee-disk-'));
      const store = memStore();
      const paths: string[] = [];
      const client = launchTracked(
        'tok',
        baseOptions({
          dataDir: dir,
          captureStore: store,
          systemMetricsSampler: undefined,
          captureDiskSpace: true,
          diskStatfs: async (path) => {
            paths.push(path);
            return { bsize: 1024 * 1024, bavail: 5, blocks: 9 };
          },
        }),
      );
      const got = await waitForDisk(store);
      expect(paths[0]).toBe(dir);
      expect(got.map((d) => [d.name, d.value]).sort()).toEqual([
        ['disk_mem_free', 5],
        ['disk_mem_total', 9],
      ]);
      await client.stop(50);
    });
  });

  it('the DEFAULT producers sample through the injected scheduler (no real timer)', async () => {
    const fs = fakeScheduler();
    const store = memStore();
    launchTracked(
      'tok',
      baseOptions({
        captureStore: store,
        clock: fixedClock,
        scheduler: fs.scheduler,
        systemMetricsSampler: undefined,
      }),
    );
    const rss = async () =>
      ((await drain(store, 'traces.system')) ?? []).filter(
        (e) => (e.data as { name: string }).name === 'process_memory_rss',
      ).length;
    expect(await rss()).toBe(1); // the start baseline
    for (const t of fs.calls.filter((c) => c.ms === 1000)) t.cb(); // every 1 s SDK timer, once
    expect(await rss()).toBe(2); // the tracker's poll, driven by the fake scheduler
  });

  it('a throwing reader during a DEFAULT-producer poll reaches options.onError', () => {
    const fs = fakeScheduler();
    const onError = vi.fn();
    launchTracked(
      'tok',
      baseOptions({
        captureStore: memStore(),
        clock: fixedClock,
        scheduler: fs.scheduler,
        onError,
        systemMetricsSampler: undefined,
      }),
    );
    const spy = vi.spyOn(process, 'memoryUsage').mockImplementation(() => {
      throw new Error('memoryUsage boom');
    });
    try {
      for (const t of fs.calls.filter((c) => c.ms === 1000)) t.cb();
    } finally {
      spy.mockRestore();
    }
    expect(onError.mock.calls.map((c) => (c[0] as Error).message)).toContain('memoryUsage boom');
  });

  it('a legacy systemMetricsSampler still wins when supplied, and the producers are then not started', () => {
    const start = vi.fn();
    const spy: TraceProducer = { name: 'spy', start, stop: () => {} };
    const client = launchTracked(
      'tok',
      baseOptions({
        captureStore: memStore(),
        systemMetricsSampler: () => [{ name: 'x', value: 1 }],
        systemTraceProducers: [spy],
      }),
    );
    expect(client.isLaunched()).toBe(true);
    expect(start).not.toHaveBeenCalled();
  });

  it('routes a throwing producer to onError and still launches', () => {
    const onError = vi.fn();
    const bad: TraceProducer = {
      name: 'bad',
      start: () => {
        throw new Error('p boom');
      },
      stop: () => {},
    };
    const client = launchTracked(
      'tok',
      baseOptions({
        captureStore: memStore(),
        onError,
        systemMetricsSampler: undefined,
        systemTraceProducers: [bad],
      }),
    );
    expect(client.isLaunched()).toBe(true);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe('p boom');
  });
});

describe('launch — streamed export to a temp file', () => {
  it('builds the report zip into the instance export dir, uploads it, and leaves the dir empty', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-export-'));
    const { fn: transport, puts } = recordingTransport();
    const { client } = launchCore(
      'tok',
      baseOptions({
        transport,
        clock: fixedClock,
        dataDir: dir,
        instanceIdentity: FIXED_INSTANCE,
        carrier: {},
      }),
    );
    clients.push(client);
    client.captureAggregator.addEntry(new CaptureDataEntryBase('log', 1000, { msg: 'streamed' }));
    await client.logException(new Error('x'));
    expect(puts).toHaveLength(1);
    const files = unzipSync(puts[0] as Uint8Array);
    expect(strFromU8(files['logs.json'] as Uint8Array)).toContain('streamed');
    // the export file existed while the bundle was built and is gone once the upload is over
    expect(existsSync(join(dir, FIXED_INSTANCE_ID, 'export'))).toBe(true);
    await vi.waitFor(() => expect(readdirSync(join(dir, FIXED_INSTANCE_ID, 'export'))).toEqual([]));
  });

  it('sweeps export files a previous run of the same instance left behind, and keeps recent ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-export-sweep-'));
    const exportDir = join(dir, FIXED_INSTANCE_ID, 'export');
    mkdirSync(exportDir, { recursive: true });
    const stale = join(exportDir, 'export-stale.zip');
    const fresh = join(exportDir, 'export-fresh.zip');
    writeFileSync(stale, 'x');
    writeFileSync(fresh, 'x');
    const old = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(stale, old, old);
    const { fn: transport } = recordingTransport();
    const { client } = launchCore(
      'tok',
      baseOptions({
        transport,
        clock: fixedClock,
        dataDir: dir,
        instanceIdentity: FIXED_INSTANCE,
        carrier: {},
      }),
    );
    clients.push(client);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('without an on-disk instance the report is built in memory (no export dir anywhere)', async () => {
    const { fn: transport, puts } = recordingTransport();
    const { client } = launchCore(
      'tok',
      baseOptions({ transport, clock: fixedClock, capturedDataStore: 'memory', carrier: {} }),
    );
    clients.push(client);
    await client.logException(new Error('x'));
    expect(puts).toHaveLength(1);
  });

  it("the test harness never launches into the shared default root, so another run's dead instance is never recovered here", async () => {
    // A dedicated token (parallel test files launch under 'tok'); its default root holds a dead instance with a pending incident.
    const token = 'tok-harness-private';
    const sharedRoot = join(tmpdir(), 'bugsee', hashAppToken(token));
    seedPriorGeneration(sharedRoot, 500, { m: 'another run' }, true);
    // The default root must pass the SDK's ownership/mode check (else launch degrades to memory and recovers nothing).
    chmodSync(join(tmpdir(), 'bugsee'), 0o700);
    chmodSync(sharedRoot, 0o700);
    try {
      const { fn: transport, puts } = recordingTransport();
      const { client } = launchCore(
        token,
        baseOptions({ transport, clock: fixedClock, carrier: {} }),
      );
      clients.push(client);
      await client.logException(new Error('x'));
      await client.flush();
      await new Promise((resolve) => setTimeout(resolve, 500)); // recovery runs in the background
      expect(puts).toHaveLength(1); // only this test's report: the dead instance stays where it was
      expect(existsSync(join(sharedRoot, PRIOR_INSTANCE))).toBe(true);
    } finally {
      rmSync(sharedRoot, { recursive: true, force: true });
    }
  });
});

describe('launch — capture recovery', () => {
  // The launch generation is fixedClock.wallNow() = 1000, so prior gens use 500 (≠ 1000).
  it('rebuilds + uploads a prior run’s detected incident, then sweeps its generation + marker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-recover-'));
    seedPriorGeneration(dir, 500, { m: 'pre-crash' }, true);
    const { fn: transport, puts } = recordingTransport();
    const onError = vi.fn();

    launchTracked(
      'tok',
      baseOptions({
        transport,
        clock: fixedClock,
        dataDir: dir,
        onError,
        instanceIdentity: FIXED_INSTANCE,
      }),
    );

    // The recovered bundle is uploaded (the only thing that triggers a signed PUT here).
    await vi.waitFor(() => expect(puts.length).toBeGreaterThanOrEqual(1));
    const files = unzipSync(puts[0] as Uint8Array);
    expect(JSON.parse(strFromU8(files['logs.json'] as Uint8Array))).toEqual([{ m: 'pre-crash' }]);
    expect(strFromU8(files.apptoken as Uint8Array)).toBe('tok'); // assembled with the launch app token

    // The dead sibling subtree is fully recovered and REMOVED (markers + chunks gone with it).
    await vi.waitFor(() => expect(existsSync(join(dir, PRIOR_INSTANCE))).toBe(false));
    // The LIVE instance's own subtree is never touched by recovery.
    expect(existsSync(join(dir, FIXED_INSTANCE_ID, 'capture'))).toBe(true);
    expect(onError).not.toHaveBeenCalled(); // recovery completed cleanly
  });

  it('a recovered incident carries NO app.uptime_s (it is the new process’s), while a live report does', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-recover-uptime-'));
    seedPriorGeneration(dir, 500, { m: 'pre-crash' }, true);
    const { fn: transport, puts } = recordingTransport();
    const { client } = launchCore(
      'tok',
      baseOptions({
        transport,
        clock: fixedClock,
        dataDir: dir,
        instanceIdentity: FIXED_INSTANCE,
        carrier: {},
        systemProbe: { ...probe, uptimeSeconds: () => 77 },
      }),
    );
    clients.push(client);
    await vi.waitFor(() => expect(puts.length).toBeGreaterThanOrEqual(1));
    const envOf = (put: Uint8Array) =>
      (
        JSON.parse(strFromU8(unzipSync(put)['request.json'] as Uint8Array)) as {
          environment: { app: Record<string, unknown> };
        }
      ).environment.app;
    expect(envOf(puts[0] as Uint8Array)).not.toHaveProperty('uptime_s');
    await client.logException(new Error('live'));
    await vi.waitFor(() => expect(puts.length).toBeGreaterThanOrEqual(2));
    expect(envOf(puts[puts.length - 1] as Uint8Array).uptime_s).toBe(77);
  });

  it('writes a recovery marker for a live incident, tagged with this launch’s generation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-recover-write-'));
    const client = launchTracked('tok', baseOptions({ clock: fixedClock, dataDir: dir }));
    // The client uses the SAME marker store the container registered (the launch wiring link).
    const putSpy = vi.spyOn(client.getService(ReportMarkerStoreToken), 'put');

    await client.logException(new Error('live boom'));

    expect(putSpy).toHaveBeenCalledTimes(1);
    const marker = putSpy.mock.calls[0]?.[0];
    expect(marker?.generation).toBe(1000); // fixedClock.wallNow() = this launch's capture generation
    expect(marker?.request.report.summary).toBe('live boom');
  });

  // An injected `bundleStore` is the integrator's own store: stable across launches and OUTSIDE the
  // per-instance subtree, so it holds the previous launch's staged bundle while that incident's report
  // marker still sits in the (now dead) subtree the launch left behind. Replaying the queue blind and then
  // rebuilding from the marker reported that incident TWICE, with differing payloads — the staged bundle's
  // body vs a freshly assembled zip — so nothing downstream could collapse them.
  it('uploads an incident ONCE when an injected bundle store holds the blob a dead sibling’s marker covers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-recover-shared-'));
    seedPriorGeneration(dir, 500, { m: 'pre-crash' }, true); // marker inc-1 + chunks, dead subtree
    const { store, map } = bundleMemStore();
    map.set('staged', pendingBundle('inc-1 (staged pre-crash)', 'inc-1'));
    const { fn: transport, puts } = recordingTransport();

    launchTracked(
      'tok',
      baseOptions({
        transport,
        clock: fixedClock,
        dataDir: dir,
        bundleStore: store,
        instanceIdentity: FIXED_INSTANCE,
      }),
    );

    await vi.waitFor(() => expect(puts.length).toBeGreaterThanOrEqual(1));
    await new Promise((resolve) => setTimeout(resolve, 30)); // let a second (wrong) upload land
    expect(puts).toHaveLength(1);
    expect(puts[0]).toEqual(new Uint8Array([0x50, 0x4b, 1])); // the staged body verbatim, not a rebuild
    await vi.waitFor(() => expect(map.size).toBe(0)); // delivered → the integrator's copy freed
    // …and the now-redundant marker went with it, so no LATER launch rebuilds it either. (The subtree
    // itself is reclaimed by that next launch: the retirement lands on the upload's settle, which is after
    // this pass's "is it fully drained?" check.)
    await vi.waitFor(() =>
      expect(createNodeReportMarkerStore(join(dir, PRIOR_INSTANCE, 'incidents')).list()).toEqual(
        [],
      ),
    );
  });

  // The SAME wiring, but with a RETRYABLE failure — the only condition under which routing a
  // recovered blob back through the durable queue is visible. `pipeline: baseUploadPipeline` →
  // `pipeline: durable ?? baseUploadPipeline` survived every suite across several review passes because every
  // platform test used an accepting transport: the second copy the durable queue stages on the way in is
  // then removed the instant the upload succeeds, so the duplicate never outlives the pass. On a 503 it
  // does — and the next launch uploads that incident twice, from two blobs, with differing payloads.
  it('re-stages NOTHING in the injected store when a recovered blob’s upload fails retryably', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-recover-retryable-'));
    seedPriorGeneration(dir, 500, { m: 'pre-crash' }, true); // marker inc-1 + chunks, dead subtree
    const { store, map, puts } = bundleMemStore();
    map.set('staged', pendingBundle('inc-1 (staged pre-crash)', 'inc-1'));
    // 503 on the session call: retryable, so the attempt settles unsettled — the blob is KEPT, which is
    // exactly when a re-staged second copy would survive to the next launch.
    const transport = vi.fn<HttpTransport>(async (url: string) => ({
      status: url.endsWith('/v2/sessions') ? 503 : 200,
      headers: {},
      body: new Uint8Array(),
    }));

    const client = launchTracked(
      'tok',
      baseOptions({
        transport,
        clock: fixedClock,
        dataDir: dir,
        bundleStore: store,
        instanceIdentity: FIXED_INSTANCE,
        onError: vi.fn(),
      }),
    );

    const sessions = () => transport.mock.calls.filter(([url]) => url.endsWith('/v2/sessions'));
    await vi.waitFor(() => expect(sessions().length).toBeGreaterThanOrEqual(1));
    await new Promise((resolve) => setTimeout(resolve, 30)); // let a re-stage land if it is going to
    expect(puts).toEqual([]); // NOTHING was written back into the integrator's store…
    expect([...map.keys()]).toEqual(['staged']); // …so one incident is still exactly one blob
    // The marker survives too (retryable ⇒ both durable traces kept), so the next launch retries once.
    expect(createNodeReportMarkerStore(join(dir, PRIOR_INSTANCE, 'incidents')).list()).toHaveLength(
      1,
    );
    // The 5 s retry backoff is deliberately still running: bound the teardown rather than wait it out.
    await client.stop(0);
    // A repeat stop() answers for the REAL drain, which is the retry backoff just described: the
    // shared afterEach must not wait for it, so this already-stopped client leaves the tracked list.
    clients.splice(clients.indexOf(client), 1);
  });

  // TWO dead siblings sharing one injected store. Each pass must take ONLY the blobs its own markers cover:
  // a pass that grabs the whole store delivers the other sibling's blob through a replay that knows nothing
  // about that sibling's marker, and the marker leg then rebuilds and uploads it a second time.
  it('gives each dead sibling only its own blobs out of a shared injected store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-recover-two-'));
    for (const [sub, incident, gen] of [
      ['9-9-deadA', 'inc-A', 500],
      ['9-9-deadB', 'inc-B', 501],
    ] as const) {
      const root = join(dir, sub);
      writeDeadOwner(root);
      const backend = createFileChunkBackend(createFsChunkStorage(join(root, 'capture')), {
        generation: gen,
        cleanOtherGenerations: false,
      });
      backend.openPart({ generation: gen, number: 0 }, gen);
      backend.appendEntry({ generation: gen, number: 0 }, logRecord({ m: incident }));
      backend.closePart({ generation: gen, number: 0 }, gen + 100, 0);
      createNodeReportMarkerStore(join(root, 'incidents')).put({
        generation: gen,
        request: createReportingRequest({ source: { type: 'crash' }, id: incident }),
        attributes: {},
        userIdentifier: null,
      });
    }
    const { store, map } = bundleMemStore();
    map.set('sA', pendingBundle('inc-A (staged)', 'inc-A'));
    map.set('sB', pendingBundle('inc-B (staged)', 'inc-B'));
    const { fn: transport, puts } = recordingTransport();
    const onError = vi.fn();

    launchTracked(
      'tok',
      baseOptions({
        transport,
        clock: fixedClock,
        dataDir: dir,
        bundleStore: store,
        instanceIdentity: FIXED_INSTANCE,
        onError, // threaded into the per-sibling reconciling replay too
      }),
    );

    await vi.waitFor(() => expect(map.size).toBe(0)); // both staged blobs settled
    await new Promise((resolve) => setTimeout(resolve, 30)); // let any third (wrong) upload land
    expect(puts).toHaveLength(2); // exactly one per incident — NOT three
    // Both uploads are staged bodies, so neither incident was rebuilt from its chunks.
    expect(puts).toEqual([new Uint8Array([0x50, 0x4b, 1]), new Uint8Array([0x50, 0x4b, 1])]);
    expect(onError).not.toHaveBeenCalled();
  });

  // The other half of the same wiring: the unfiltered pass that follows the sibling scan must still take
  // the blobs NO dead sibling's markers claimed, or an injected store would silently stop being recovered.
  it('still replays an injected store’s unclaimed blob after the dead-sibling scan', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-recover-shared2-'));
    seedPriorGeneration(dir, 500, { m: 'pre-crash' }, true); // an unrelated incident, inc-1
    const { store, map } = bundleMemStore();
    map.set('orphan', pendingBundle('nobody-claims-me', 'inc-other'));
    const { fn: transport, puts } = recordingTransport();

    launchTracked(
      'tok',
      baseOptions({
        transport,
        clock: fixedClock,
        dataDir: dir,
        bundleStore: store,
        instanceIdentity: FIXED_INSTANCE,
      }),
    );

    await vi.waitFor(() => expect(map.size).toBe(0)); // the orphan blob WAS replayed and delivered
    await vi.waitFor(() => expect(puts).toHaveLength(2)); // …alongside inc-1's rebuild
  });

  it('sweeps a no-incident prior generation without uploading anything', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-recover-noinc-'));
    seedPriorGeneration(dir, 500, { m: 'orphan' }, false); // chunks, but NO marker
    const { fn: transport, puts } = recordingTransport();

    launchTracked('tok', baseOptions({ transport, clock: fixedClock, dataDir: dir }));

    // The dead sibling (no incident) is swept entirely — its subtree removed — and nothing is uploaded.
    await vi.waitFor(() => expect(existsSync(join(dir, PRIOR_INSTANCE))).toBe(false));
    expect(puts).toEqual([]); // no incident → no report
  });

  it('registers the report-marker store as a service in file-backed recovery mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-recover-svc-'));
    const client = launchTracked('tok', baseOptions({ dataDir: dir }));
    expect(typeof client.getService(ReportMarkerStoreToken).put).toBe('function');
  });

  it('does not recover (or build a marker store) when recover:false', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-recover-off-'));
    seedPriorGeneration(dir, 500, { m: 'x' }, true);
    const { fn: transport, puts } = recordingTransport();
    const client = launchTracked(
      'tok',
      baseOptions({ transport, clock: fixedClock, dataDir: dir, recover: false }),
    );
    expect(() => client.getService(ReportMarkerStoreToken)).toThrow(); // no marker store built
    expect(puts).toEqual([]); // no recovery upload
    expect(existsSync(dir)).toBe(true);
    // With recovery off the coordinator never runs: the dead sibling's subtree is left untouched.
    expect(existsSync(join(dir, PRIOR_INSTANCE))).toBe(true);
  });

  it('builds no marker store when an explicit captureStore overrides the file backend', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-recover-override-'));
    const client = launchTracked('tok', baseOptions({ captureStore: memStore(), dataDir: dir }));
    expect(() => client.getService(ReportMarkerStoreToken)).toThrow(); // override → no file recovery
  });

  it('routes a corrupt pending marker to onError during recovery (best-effort)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-recover-corrupt-'));
    const sub = join(dir, PRIOR_INSTANCE);
    writeDeadOwner(sub);
    mkdirSync(join(sub, 'incidents'), { recursive: true });
    writeFileSync(join(sub, 'incidents', 'bad.marker'), 'not-json'); // a torn marker a prior run left
    const onError = vi.fn();
    launchTracked('tok', baseOptions({ clock: fixedClock, dataDir: dir, onError }));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.any(Error)));
  });

  // CPU profiling (opt-in): a rolling V8 profile attached to the bundle at report time (real inspector).
  const profileInBundle = (transport: ReturnType<typeof uploadTransport>): boolean => {
    const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    return 'profile.json' in files;
  };

  it('attaches a rolling CPU profile to the bundle when profiling is enabled', async () => {
    // A FAKE profiler (no real node:inspector — a real V8 Profiler would corrupt vitest's v8 coverage).
    // collect() is gated on start() like the real one, so a missing controller.start() yields no profile.
    const cpuProfile = {
      nodes: [{ id: 1 }],
      startTime: 0,
      endTime: 5,
      samples: [1],
      timeDeltas: [0],
    };
    let started = false;
    const cpuProfiler = {
      get running() {
        return started;
      },
      start: async () => {
        started = true;
      },
      collect: async () => (started ? cpuProfile : undefined),
      stop: async () => cpuProfile,
    };
    const transport = uploadTransport();
    const { scheduler } = fakeScheduler();
    const client = launchTracked(
      'tok',
      baseOptions({ transport, captureStore: memStore(), scheduler, profiling: true, cpuProfiler }),
    );
    await client.logException(new Error('boom'));
    const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    expect('profile.json' in files).toBe(true);
    // profile.json is the single bare .cpuprofile object (the assembler's profile special-case).
    expect(JSON.parse(strFromU8(files['profile.json'] as Uint8Array))).toEqual({
      ...cpuProfile,
      bugsee: { timeOriginEpochMs: expect.any(Number) }, // the wall-clock anchor (#621)
    });
  });

  it("joins a profiled script's own //# debugId stamp into profile.json debugIds (#649, real file read)", async () => {
    const stampDir = mkdtempSync(join(tmpdir(), 'bugsee-stamp-'));
    onTestFinished(() => rmSync(stampDir, { recursive: true, force: true }));
    const script = join(stampDir, 'app.js');
    const id = '11111111-2222-4333-8444-555555555555';
    writeFileSync(script, `x();\n//# debugId=${id}\n`);
    utimesSync(script, new Date(0), new Date(0)); // a build that predates the process, like a deployed app's
    const scriptUrl = pathToFileURL(script).href;
    const cpuProfile = {
      nodes: [
        { id: 1, children: [2] },
        {
          id: 2,
          callFrame: {
            functionName: 'f',
            scriptId: '1',
            url: scriptUrl,
            lineNumber: 0,
            columnNumber: 0,
          },
          hitCount: 1,
        },
      ],
      startTime: 0,
      endTime: 5,
      samples: [2],
      timeDeltas: [0],
    };
    let started = false;
    const cpuProfiler = {
      get running() {
        return started;
      },
      start: async () => {
        started = true;
      },
      collect: async () => (started ? cpuProfile : undefined),
      stop: async () => cpuProfile,
    };
    const transport = uploadTransport();
    const { scheduler } = fakeScheduler();
    const client = launchTracked(
      'tok',
      baseOptions({ transport, captureStore: memStore(), scheduler, profiling: true, cpuProfiler }),
    );
    await client.logException(new Error('boom'));
    const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    const profile = JSON.parse(strFromU8(files['profile.json'] as Uint8Array));
    const shown = profile.nodes[1].callFrame.url as string;
    expect(profile.debugIds).toEqual({ [shown]: id });
  });

  it('a cpuProfiler override returning a sample-less profile: one onError, no profile.json', async () => {
    const bad = { nodes: [{ id: 1 }], startTime: 0, endTime: 5 };
    let started = false;
    const cpuProfiler = {
      get running() {
        return started;
      },
      start: async () => {
        started = true;
      },
      collect: async () => (started ? bad : undefined),
      stop: async () => bad,
    };
    const transport = uploadTransport();
    const { scheduler } = fakeScheduler();
    const errors: unknown[] = [];
    const client = launchTracked(
      'tok',
      baseOptions({
        transport,
        captureStore: memStore(),
        scheduler,
        profiling: true,
        cpuProfiler,
        onError: (e: unknown) => errors.push(e),
      }),
    );
    await client.logException(new Error('boom'));
    await client.logException(new Error('boom2'));
    const put = transport.mock.calls.find(([url]) => url === 'https://s3.test/put');
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    expect('profile.json' in files).toBe(false);
    expect(errors.filter((e) => String((e as Error).message).includes('cpuProfiler'))).toHaveLength(
      1,
    );
  });

  it('reports a main-thread hang as an AppHang error (detectHangs default on)', async () => {
    // A FAKE watchdog (no real worker_threads); the launch captures its onHang and we drive a hang.
    const transport = uploadTransport();
    let onHang: ((l: HangLevel, d: number, startedAt: number) => void) | undefined;
    let thresholds: { fairMs: number; mediumMs: number; severeMs: number } | undefined;
    launchTracked(
      'tok',
      baseOptions({
        transport,
        captureStore: memStore(),
        scheduler: fakeScheduler().scheduler,
        hangFairMs: 1234, // a non-default threshold must flow through from options
        hangWatchdogFactory: (deps) => {
          onHang = deps.onHang;
          thresholds = deps.thresholds;
          return { start() {}, stop() {} };
        },
      }),
    );
    expect(onHang).toBeDefined(); // provider built + started (default on)
    expect(thresholds).toEqual({ fairMs: 1234, mediumMs: 5000, severeMs: 10_000 });
    onHang?.('severe', 12_000, Date.now() - 12_000);
    await vi.waitFor(() =>
      expect(transport.mock.calls.some(([u]) => u === 'https://s3.test/put')).toBe(true),
    );
    const put = transport.mock.calls.find(([u]) => u === 'https://s3.test/put');
    const req = JSON.parse(
      strFromU8(
        unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array)[
          'request.json'
        ] as Uint8Array,
      ),
    );
    expect(req.summary).toBe('Main thread hang detected');
    expect(req.labels).toContain('AppHang::Severe');
  });

  it('with profiling on, a hang ships a crash.json of the stall (frames + AppHang domain) alongside profile.json', async () => {
    const transport = uploadTransport();
    const cpuProfile = {
      nodes: [
        {
          id: 1,
          callFrame: { functionName: '(root)', url: '', lineNumber: -1, columnNumber: -1 },
          children: [2],
        },
        {
          id: 2,
          callFrame: {
            functionName: 'crunch',
            url: 'file:///srv/app.js',
            lineNumber: 9,
            columnNumber: 2,
          },
        },
      ],
      startTime: 0,
      endTime: 20_002_000,
      samples: [2, 2, 2],
      timeDeltas: [20_000_000, 1000, 1000],
    };
    const cpuProfiler = {
      running: false,
      start: async () => {},
      collect: vi.fn(async () => cpuProfile),
      stop: async () => cpuProfile,
    };
    let onHang: ((l: HangLevel, d: number, startedAt: number) => void) | undefined;
    launchTracked(
      'tok',
      baseOptions({
        transport,
        captureStore: memStore(),
        scheduler: fakeScheduler().scheduler,
        profiling: true,
        cpuProfiler,
        hangWatchdogFactory: (deps) => {
          onHang = deps.onHang;
          return { start() {}, stop() {} };
        },
      }),
    );
    // The stall began after the profiler's segment did, and ended before the collect: wall-clock ms, so real gaps.
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await sleep(5);
    const began = Date.now();
    await sleep(5);
    onHang?.('severe', 1, began); // measured at 1ms: the stall had only just begun
    await vi.waitFor(() =>
      expect(transport.mock.calls.some(([u]) => u === 'https://s3.test/put')).toBe(true),
    );
    const put = transport.mock.calls.find(([u]) => u === 'https://s3.test/put');
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    const crash = JSON.parse(strFromU8(files['crash.json'] as Uint8Array));
    expect(crash.exception.domain).toBe('AppHang::Severe');
    expect(crash.exception.frames[0].data).toMatchObject({ member: 'crunch', line: 10, column: 3 });
    expect(JSON.parse(strFromU8(files['request.json'] as Uint8Array)).signatures).toBeUndefined();
    // The hang's own profile is still in the bundle (the report reused the held segment, not an empty one).
    expect(JSON.parse(strFromU8(files['profile.json'] as Uint8Array))).toEqual({
      ...cpuProfile,
      // the frame url is scrubbed like a crash frame's file (`file://` stripped): the same data class (#621)
      nodes: cpuProfile.nodes.map((n, i) =>
        i === 1 ? { ...n, callFrame: { ...n.callFrame, url: '/srv/app.js' } } : n,
      ),
      bugsee: { timeOriginEpochMs: expect.any(Number) }, // the wall-clock anchor (#621)
    });
    expect(cpuProfiler.collect).toHaveBeenCalledTimes(1);
    // The rest of a burst reuses the held segment (the stall length reaches the controller, so it is reusable).
    onHang?.('medium', 1, began); // the same episode: the same start
    await vi.waitFor(() =>
      expect(transport.mock.calls.filter(([u]) => u === 'https://s3.test/put')).toHaveLength(2),
    );
    expect(cpuProfiler.collect).toHaveBeenCalledTimes(1);
  });

  it('without profiling a hang ships no crash.json and keeps its AppHang signature', async () => {
    const transport = uploadTransport();
    let onHang: ((l: HangLevel, d: number, startedAt: number) => void) | undefined;
    launchTracked(
      'tok',
      baseOptions({
        transport,
        captureStore: memStore(),
        scheduler: fakeScheduler().scheduler,
        hangWatchdogFactory: (deps) => {
          onHang = deps.onHang;
          return { start() {}, stop() {} };
        },
      }),
    );
    onHang?.('fair', 3000, Date.now() - 3000);
    await vi.waitFor(() =>
      expect(transport.mock.calls.some(([u]) => u === 'https://s3.test/put')).toBe(true),
    );
    const put = transport.mock.calls.find(([u]) => u === 'https://s3.test/put');
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    expect('crash.json' in files).toBe(false);
    expect(JSON.parse(strFromU8(files['request.json'] as Uint8Array)).signatures).toEqual([
      'AppHang::Fair',
    ]);
  });

  it('does not start hang detection when detectHangs is false', () => {
    let started = false;
    launchTracked(
      'tok',
      baseOptions({
        captureStore: memStore(),
        scheduler: fakeScheduler().scheduler,
        detectHangs: false,
        hangWatchdogFactory: () => ({
          start: () => {
            started = true;
          },
          stop() {},
        }),
      }),
    );
    expect(started).toBe(false); // the controllingOption gate skips a disabled provider
  });

  it('reportDefaultBugPriority applies to client.upload() on node too', async () => {
    const transport = uploadTransport();
    const client = launchTracked(
      'tok',
      baseOptions({
        transport,
        captureStore: memStore(),
        scheduler: fakeScheduler().scheduler,
        reportDefaultBugPriority: 'critical',
      }),
    );
    await client.upload({ summary: 'bug' });
    const put = transport.mock.calls.find(([u]) => u === 'https://s3.test/put');
    const req = JSON.parse(
      strFromU8(
        unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array)[
          'request.json'
        ] as Uint8Array,
      ),
    );
    expect(req.severity).toBe(Severity.Critical);
  });

  it('profiling is on ONLY for boolean true: any other value is off and reported', async () => {
    for (const bad of ['true', 'yes', 1, {}, 'false', 0, null]) {
      const transport = uploadTransport();
      const { scheduler } = fakeScheduler();
      const onError = vi.fn();
      let profilerStarted = false;
      const cpuProfiler = {
        running: false,
        start: async () => {
          profilerStarted = true;
        },
        collect: async () => undefined,
        stop: async () => undefined,
      };
      const client = launchTracked(
        'tok',
        baseOptions({
          transport,
          captureStore: memStore(),
          scheduler,
          profiling: bad as unknown as boolean,
          cpuProfiler,
          onError,
        }),
      );
      await client.logException(new Error('boom'));
      expect(profilerStarted, String(bad)).toBe(false);
      expect(profileInBundle(transport), String(bad)).toBe(false);
      expect(
        onError.mock.calls.filter((c) =>
          String((c[0] as Error).message).startsWith('profiling must be'),
        ),
        String(bad),
      ).toHaveLength(1);
      await client.stop(50);
    }
  });

  it('detectHangs with a non-boolean keeps the default (ON) and says so', () => {
    for (const bad of ['false', 0, null]) {
      let started = false;
      const onError = vi.fn();
      const client = launchTracked(
        'tok',
        baseOptions({
          captureStore: memStore(),
          scheduler: fakeScheduler().scheduler,
          detectHangs: bad as unknown as boolean,
          onError,
          hangWatchdogFactory: () => ({
            start: () => {
              started = true;
            },
            stop() {},
          }),
        }),
      );
      expect(started, String(bad)).toBe(true);
      expect(
        onError.mock.calls.filter((c) =>
          String((c[0] as Error).message).startsWith('detectHangs must be'),
        ),
      ).toHaveLength(1);
      void client.stop(50);
    }
  });

  it('attaches NO profile when profiling is disabled (the default)', async () => {
    const transport = uploadTransport();
    const { scheduler } = fakeScheduler();
    const client = launchTracked(
      'tok',
      baseOptions({ transport, captureStore: memStore(), scheduler }),
    );
    await client.logException(new Error('boom'));
    expect(profileInBundle(transport)).toBe(false);
  });
});

// --- native-crash recovery (NM3/NM4): the crashpad-session marker persist + harvest-and-synthesize path -
describe('launch — native-crash recovery', () => {
  const dump = (name: string, ...bytes: number[]): HarvestedDump => ({
    name,
    data: new Uint8Array(bytes),
  });
  const fakeNativeSource = (dumps: HarvestedDump[]): NativeCrashSource & { claims: string[] } => {
    const claims: string[] = [];
    return {
      claims,
      harvest: (_m: CrashpadSessionMarker) => dumps,
      claim: (_m: CrashpadSessionMarker, name: string) => {
        claims.push(name);
      },
    };
  };

  it('persists a crashpad-session marker at START linking this generation + session to the dump dir', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-nc-start-'));
    launchTracked(
      'tok',
      baseOptions({
        clock: fixedClock,
        dataDir: dir,
        instanceIdentity: FIXED_INSTANCE,
        nativeCrash: { source: fakeNativeSource([]), dumpDir: '/crashpad/db' },
      }),
    );

    const marker = createNodeCrashpadSessionMarkerStore(
      join(dir, FIXED_INSTANCE_ID, 'incidents'),
    ).read();
    expect(marker?.generation).toBe(1000); // fixedClock.wallNow() = this launch's capture generation
    expect(marker?.dumpDir).toBe('/crashpad/db');
    expect(typeof marker?.sessionId).toBe('string');
    expect(marker?.sessionId).not.toBe('');
  });

  it('does NOT persist a crashpad-session marker when no nativeCrash is configured', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-nc-none-'));
    launchTracked(
      'tok',
      baseOptions({ clock: fixedClock, dataDir: dir, instanceIdentity: FIXED_INSTANCE }),
    );
    expect(
      createNodeCrashpadSessionMarkerStore(join(dir, FIXED_INSTANCE_ID, 'incidents')).read(),
    ).toBeUndefined();
  });

  it('routes a crashpad-marker persist failure to onError without throwing into launch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-nc-fail-'));
    // Block the marker write: pre-create crashpad-session.json as a DIRECTORY so writeFileSecure throws.
    mkdirSync(join(dir, FIXED_INSTANCE_ID, 'incidents', 'crashpad-session.json'), {
      recursive: true,
    });
    const onError = vi.fn();

    expect(() =>
      launchTracked(
        'tok',
        baseOptions({
          clock: fixedClock,
          dataDir: dir,
          instanceIdentity: FIXED_INSTANCE,
          onError,
          nativeCrash: { source: fakeNativeSource([]), dumpDir: '/crashpad/db' },
        }),
      ),
    ).not.toThrow();
    expect(onError).toHaveBeenCalledWith(expect.any(Error)); // the EISDIR write failure was routed
  });

  it('harvests a dead sibling’s dump and uploads a session-stitched native crash bundle, then sweeps it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-nc-recover-'));
    // A prior crashed run: capture generation 500 + a crashpad-session marker (no report marker).
    seedPriorGeneration(dir, 500, { m: 'pre-native-crash' }, false);
    createNodeCrashpadSessionMarkerStore(join(dir, PRIOR_INSTANCE, 'incidents')).put({
      generation: 500,
      sessionId: 'sess-prior',
      dumpDir: '/crashpad/db',
      attributes: {},
      userIdentifier: null,
    });
    const source = fakeNativeSource([dump('main.dmp', 4, 5, 6)]);
    const { fn: transport, puts } = recordingTransport();

    launchTracked(
      'tok',
      baseOptions({
        transport,
        clock: fixedClock,
        dataDir: dir,
        instanceIdentity: FIXED_INSTANCE,
        nativeCrash: { source, dumpDir: '/crashpad/db' },
      }),
    );

    await vi.waitFor(() => expect(puts.length).toBeGreaterThanOrEqual(1));
    const files = unzipSync(puts[0] as Uint8Array);
    // Native shape + the stamped provenance — asserted through the REAL launch path, so the
    // routing key is proven to survive assembly and upload, not just the assembler unit test.
    expect(JSON.parse(strFromU8(files['crash.json'] as Uint8Array))).toEqual({
      exception_type: 'native',
      ndkCrash: true,
      minidumpFile: 'main.dmp',
      source_sdk: 'javascript',
      source_platform: 'macos',
    });
    expect(Array.from(files['main.dmp'] as Uint8Array)).toEqual([4, 5, 6]); // the .dmp attachment
    expect(JSON.parse(strFromU8(files['logs.json'] as Uint8Array))).toEqual([
      { m: 'pre-native-crash' }, // the crashed session's capture, stitched in
    ]);
    expect(source.claims).toEqual(['main.dmp']);
    await vi.waitFor(() => expect(existsSync(join(dir, PRIOR_INSTANCE))).toBe(false)); // swept
  });
});

// A platform extension (e.g. @bugsee/electron pixel video) contributes report-time snapshot sources + a
// binary file encoder through the launch options; launch forwards both to createClient / the assembler.
describe('launch — forwarded reportSnapshots + fileEncoders (extension seam)', () => {
  const bundleFiles = (transport: ReturnType<typeof recordingTransport>['puts']) =>
    unzipSync(transport[0] as Uint8Array);

  it('forwards a report snapshot source AND its binary encoder into the assembled bundle', async () => {
    const { fn: transport, puts } = recordingTransport();
    const client = launchTracked(
      'tok',
      baseOptions({
        transport,
        captureStore: memStore(),
        // The extension's snapshot: an async-produced 'video' artifact pulled at report time.
        reportSnapshots: [(now) => [new CaptureDataEntryBase('video', now, { frames: 3 })]],
        // ...and its binary encoder (video is a binary file type — no JSON fallback).
        fileEncoders: { video: (payloads) => new Uint8Array([0xa, payloads.length, 0xb]) },
      }),
    );
    await client.logException(new Error('boom'));
    const files = bundleFiles(puts);
    expect('video.mp4' in files).toBe(true);
    // The encoder ran over the snapshot's payloads (1 entry) — binary bytes, not JSON.
    expect([...(files['video.mp4'] as Uint8Array)]).toEqual([0xa, 1, 0xb]);
  });

  it('concatenates the internal profiling snapshot with a forwarded one (neither is dropped)', async () => {
    const cpuProfile = {
      nodes: [{ id: 1 }],
      startTime: 0,
      endTime: 5,
      samples: [1],
      timeDeltas: [0],
    };
    let started = false;
    const cpuProfiler = {
      get running() {
        return started;
      },
      start: async () => {
        started = true;
      },
      collect: async () => (started ? cpuProfile : undefined),
      stop: async () => cpuProfile,
    };
    const { fn: transport, puts } = recordingTransport();
    const { scheduler } = fakeScheduler();
    const client = launchTracked(
      'tok',
      baseOptions({
        transport,
        captureStore: memStore(),
        scheduler,
        profiling: true,
        cpuProfiler,
        reportSnapshots: [(now) => [new CaptureDataEntryBase('video', now, { frames: 1 })]],
        fileEncoders: { video: () => new Uint8Array([1]) },
      }),
    );
    await client.logException(new Error('boom'));
    const files = bundleFiles(puts);
    expect('profile.json' in files).toBe(true); // internal snapshot kept
    expect('video.mp4' in files).toBe(true); // forwarded snapshot kept
  });
});

describe('launch — forwarded streamEncoders (one member per visual source lane)', () => {
  it('builds one replay member per window lane through the forwarded stream encoder', async () => {
    const encoder = {
      begin: () => {
        let first = true;
        return {
          write: (entry: { lane?: string }) => {
            const chunk = new TextEncoder().encode(`lane:${entry.lane}`);
            if (first) {
              first = false;
              return [chunk];
            }
            return [];
          },
          end: () => [],
        };
      },
    };
    const store = memStore();
    store.add({ type: 'replay', timestamp: Date.now(), serialized: '{"a":1}', lane: '3' });
    store.add({ type: 'replay', timestamp: Date.now(), serialized: '{"b":2}', lane: '8' });
    const { fn: transport, puts } = recordingTransport();
    const client = launchTracked(
      'tok',
      baseOptions({ transport, captureStore: store, streamEncoders: { replay: encoder } }),
    );
    await client.logException(new Error('boom'));
    const files = unzipSync(puts[0] as Uint8Array);
    expect(new TextDecoder().decode(files['replay.bin'])).toBe('lane:3');
    expect(new TextDecoder().decode(files['replay.1.bin'])).toBe('lane:8');
  });
});

// launchCore() is the seam the umbrella uses: it returns the same public client launch() returns, PLUS the
// internal wiring the umbrella needs to wire performance/OTel. launch() = launchCore(...).client.
describe('launchCore', () => {
  it('returns the public client plus a populated internals bag', () => {
    const { client, internals } = launchCore(
      'tok',
      baseOptions({ carrier: {}, captureStore: memStore(), appVersion: '1.2.3', appBuild: '99' }),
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
    expect(internals?.getEnvironment().platform).toBeDefined(); // a real node envelope
    expect(internals?.network.interceptor).toBeDefined(); // the network source (+ request-decorator seam)
    expect(internals?.onError).toBeUndefined();
  });

  it('carries the injected endpoint + onError on the internals bag', () => {
    const onError = vi.fn();
    const { client, internals } = launchCore(
      'tok',
      baseOptions({
        carrier: {},
        captureStore: memStore(),
        endpoint: 'https://eu.bugsee.test',
        onError,
      }),
    );
    clients.push(client);
    expect(internals?.baseUrl).toBe('https://eu.bugsee.test');
    // the launch's onError, guarded once at launch: a different function that forwards to the application's
    expect(internals?.onError).not.toBe(onError);
    const guardProbe = new Error('probe');
    (internals?.onError as (error: unknown) => void)(guardProbe);
    expect(onError).toHaveBeenLastCalledWith(guardProbe);
    // A package.json version is found for a launch with no explicit one, and no warning is printed.
    expect(internals?.appVersion).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('internals carries a request-scoped activeSpanStore keyed off the launch’s own context store', () => {
    const { client, internals } = launchCore(
      'tok',
      baseOptions({ carrier: {}, captureStore: memStore() }),
    );
    clients.push(client);
    expect(internals?.activeSpanStore).toBeDefined();
    // The store must key off the SAME request-context store the launch registered (not a fresh one),
    // or per-request isolation silently degrades to the ambient slot.
    const contextStore = client.getService(RequestContextStoreToken);
    const txn = createTransaction(
      { name: 'GET /x', operation: 'http.server' },
      { clock: { wallNow: () => 1, monotonicNow: () => 0 } },
    );
    // Same run() callback for set + get: the store keys off the context OBJECT (like stashSpan),
    // and one request flows through one run() — two run() calls are two contexts even with one id.
    contextStore.run({ contextId: 'req-1' }, () => {
      internals?.activeSpanStore.set(txn);
      expect(internals?.activeSpanStore.get()).toBe(txn); // stashed on THIS request's context
    });
    // The scoped write must NOT have leaked into the ambient slot: it would have iff the store were
    // keyed off a different (e.g. freshly minted) context store than the launch registered.
    expect(internals?.activeSpanStore.get()).toBeUndefined();
    // A sibling request never sees it.
    expect(
      contextStore.run({ contextId: 'req-2' }, () => internals?.activeSpanStore.get()),
    ).toBeUndefined();
  });

  it('routes a frozen-context drop to onError through the launched span store (R-14)', () => {
    // The launch test above pins the 'throw' kind threading; this pins the 'drop' kind: a frozen
    // context run through the launch's OWN registered store, dropped by the internals span store,
    // surfaces through the launch onError exactly once.
    const onError = vi.fn();
    const { client, internals } = launchCore(
      'tok',
      baseOptions({ carrier: {}, captureStore: memStore(), onError }),
    );
    clients.push(client);
    onError.mockClear();
    const contextStore = client.getService(RequestContextStoreToken);
    const frozen = Object.freeze({ contextId: 'F' });
    const dropped = createTransaction(
      { name: 'GET /f', operation: 'http.server' },
      { clock: { wallNow: () => 1, monotonicNow: () => 0 } },
    );
    expect(() =>
      contextStore.run(frozen, () => internals?.activeSpanStore.set(dropped)),
    ).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(contextStore.run(frozen, () => internals?.activeSpanStore.get())).toBeUndefined();
  });

  it('a broken custom store surfaces at launch — never silently, even with no APM wired', () => {
    // Measured: launch reads the registered store repeatedly (provider starts), and every throw is
    // reported — so a broken custom binding is LOUD at launch regardless of whether any controller
    // ever touches the span store. A dedicated probe would be redundant noise on top; this pins the
    // signal existing at all (silence here would mean the breakage hides until first request).
    const thrown = new Error('custom store broken at launch');
    const failing = createNodeRequestContextStore();
    vi.spyOn(failing, 'getCurrent').mockImplementation(() => {
      throw thrown;
    });
    const onError = vi.fn();
    const { client } = launchCore(
      'tok',
      baseOptions({ carrier: {}, captureStore: memStore(), requestContextStore: failing, onError }),
    );
    clients.push(client);
    expect(onError).toHaveBeenCalledWith(thrown);
  });

  it('routes a throwing context source’s first failure to onError (once) through the span store', () => {
    // The span store is built off the registered request-context store — including a caller-injected
    // one — so a broken custom binding surfaces through the launch onError exactly once instead of
    // failing silently on every request. The breakage starts AFTER launch (and the sink is cleared),
    // so the only reporter of `thrown` below is the span store itself.
    const thrown = new Error('custom store broken');
    let broken = false;
    const failing = createNodeRequestContextStore();
    vi.spyOn(failing, 'getCurrent').mockImplementation(() => {
      if (broken) throw thrown;
      return undefined;
    });
    const onError = vi.fn();
    const { client, internals } = launchCore(
      'tok',
      baseOptions({ carrier: {}, captureStore: memStore(), requestContextStore: failing, onError }),
    );
    clients.push(client);
    onError.mockClear();
    broken = true;
    expect(() => internals?.activeSpanStore.get()).not.toThrow();
    expect(() => internals?.activeSpanStore.get()).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(thrown);
  });

  it('returns internals: undefined on a repeat launch (the process singleton is already owned)', () => {
    const carrier = {};
    const first = launchCore('tok', baseOptions({ carrier, captureStore: memStore() }));
    clients.push(first.client);
    const onError = vi.fn();
    const second = launchCore('tok', baseOptions({ carrier, captureStore: memStore(), onError }));
    expect(second.client).toBe(first.client); // the existing client, not a second one
    expect(second.internals).toBeUndefined(); // nothing to re-wire
    expect(onError).toHaveBeenCalledTimes(1); // the repeat-launch warning still fires
  });

  it('launch() returns exactly launchCore().client (public surface unchanged)', () => {
    const carrier = {};
    const client = launch('tok', baseOptions({ carrier, captureStore: memStore() }));
    clients.push(client);
    expect(launchCore('tok', baseOptions({ carrier, captureStore: memStore() })).client).toBe(
      client,
    );
  });
});

describe('launch — trace propagation', () => {
  // Drive the REAL wrapped global fetch from inside an active per-request context and assert the launch-wired
  // decorator actually INJECTS (or, with the kill-switch, does not). This validates the wiring line
  // `network.interceptor.addRequestDecorator(propagationDecorator)` end-to-end — a no-op there leaves no
  // header injected, which these tests catch (the previous launch-only isLaunched() assertion did not).
  const TRACE = {
    traceId: '0af7651916cd43dd8448eb211c80319c',
    spanId: 'b7ad6b7169203331',
    sampled: true,
  };
  const fetchSpy = (capture: (init: { headers?: Record<string, string> }) => void) =>
    vi.stubGlobal('fetch', async (_u: unknown, init: { headers?: Record<string, string> } = {}) => {
      capture(init);
      return { status: 200, statusText: 'OK', redirected: false, headers: { forEach() {} } };
    });

  it('default-on: the wired decorator injects traceparent + the bugsee= session from the active context', async () => {
    const { scheduler } = fakeScheduler();
    let init: { headers?: Record<string, string> } | undefined;
    fetchSpy((i) => {
      init = i;
    });
    let client: ReturnType<typeof launch> | undefined;
    try {
      client = launchTracked(
        'tok',
        baseOptions({
          scheduler,
          captureNetwork: true,
          capturedDataStore: 'memory',
          tracePropagationTargets: ['target.test'], // node has no same-origin → allowlist the downstream
        }),
      );
      const store = client.getService(RequestContextStoreToken);
      await store.run({ contextId: 'c1', attributes: {}, trace: TRACE }, async () => {
        await (globalThis as { fetch: (u: string, o?: unknown) => Promise<unknown> }).fetch(
          'https://target.test/x',
          { method: 'GET' },
        );
      });
      expect(init?.headers?.traceparent).toBe(`00-${TRACE.traceId}-${TRACE.spanId}-01`);
      expect(init?.headers?.tracestate).toMatch(/bugsee=r1:s[0-9a-f]/); // the session-correlation id rides along
    } finally {
      await client?.stop(); // unwrap the global fetch before unstubbing (order matters)
      vi.unstubAllGlobals();
    }
  });

  // `['']` is a substring of every URL, so the trace + session ids went to every third party; and the
  // invalid list must reach the host's onError THROUGH the launch (not only through the unit-level builder).
  it('tracePropagationTargets [""] sends no trace to a third party; an invalid entry is reported', async () => {
    const { scheduler } = fakeScheduler();
    let init: { headers?: Record<string, string> } | undefined;
    fetchSpy((i) => {
      init = i;
    });
    const errors: Error[] = [];
    let client: ReturnType<typeof launch> | undefined;
    try {
      client = launchTracked(
        'tok',
        baseOptions({
          scheduler,
          captureNetwork: true,
          capturedDataStore: 'memory',
          tracePropagationTargets: ['', 5 as never],
          onError: (e: unknown) => errors.push(e as Error),
        }),
      );
      const store = client.getService(RequestContextStoreToken);
      await store.run({ contextId: 'c1', attributes: {}, trace: TRACE }, async () => {
        await (globalThis as { fetch: (u: string, o?: unknown) => Promise<unknown> }).fetch(
          'https://third-party.test/x',
          { method: 'GET' },
        );
      });
      expect(init?.headers?.traceparent).toBeUndefined();
      expect(
        errors.filter((e) => e.message.includes('tracePropagationTargets entries')),
      ).toHaveLength(1);
    } finally {
      await client?.stop();
      vi.unstubAllGlobals();
    }
  });

  // `propagateTrace` is node's OWN definition (default ON, fail OFF): `'false'`/`0`/`null`/`''` used to
  // leave propagation ON (a raw `=== false` read). Only boolean `true` or absence keeps it on.
  it.each([
    false,
    'false',
    0,
    null,
    '',
    'true',
    1,
  ])('propagateTrace=%j is the kill-switch — NO decorator wired, no traceparent even in a traced context', async (value) => {
    const { scheduler } = fakeScheduler();
    let init: { headers?: Record<string, string> } | undefined;
    fetchSpy((i) => {
      init = i;
    });
    const errors: Error[] = [];
    let client: ReturnType<typeof launch> | undefined;
    try {
      client = launchTracked(
        'tok',
        baseOptions({
          scheduler,
          captureNetwork: true,
          capturedDataStore: 'memory',
          propagateTrace: value as never,
          tracePropagationTargets: ['target.test'],
          onError: (e: unknown) => errors.push(e as Error),
        }),
      );
      const store = client.getService(RequestContextStoreToken);
      await store.run({ contextId: 'c1', attributes: {}, trace: TRACE }, async () => {
        await (globalThis as { fetch: (u: string, o?: unknown) => Promise<unknown> }).fetch(
          'https://target.test/x',
          { method: 'GET' },
        );
      });
      expect(init?.headers?.traceparent).toBeUndefined(); // the kill-switch removed the decorator entirely
      expect(errors.filter((e) => e.message.startsWith('propagateTrace')).length).toBe(
        value === false ? 0 : 1,
      );
    } finally {
      await client?.stop();
      vi.unstubAllGlobals();
    }
  });

  it('propagateTrace:true is accepted without a report', async () => {
    const { scheduler } = fakeScheduler();
    const errors: Error[] = [];
    fetchSpy(() => {});
    let client: ReturnType<typeof launch> | undefined;
    try {
      client = launchTracked(
        'tok',
        baseOptions({
          scheduler,
          capturedDataStore: 'memory',
          propagateTrace: true,
          onError: (e: unknown) => errors.push(e as Error),
        }),
      );
      expect(errors.filter((e) => e.message.startsWith('propagateTrace'))).toEqual([]);
    } finally {
      await client?.stop();
      vi.unstubAllGlobals();
    }
  });
});

describe('launch — capturedDataStore (disk by default)', () => {
  it('defaults to disk: wires a file-backed chunk store + durable bundle store under os.tmpdir()/bugsee/<appTokenHash>', () => {
    const { scheduler } = fakeScheduler(); // no real heartbeat/flush timers
    // A DEDICATED app token, because the cleanup below removes the whole per-token root. Forty other
    // tests in this file launch under 'tok' and, with disk the default, write their own instance subtrees
    // into that same root — several of them still live (heartbeats, lazily-created dirs) when this test's
    // `finally` runs. Wiping the shared root therefore destroyed their state AND raced their writes:
    // `rmSync` lists a directory, a sibling instance creates a file in it, and the removal fails ENOTEMPTY.
    // That is the flake; the assertion here is about the DEFAULT root's shape, and any token exercises it.
    const token = 'tok-disk-default';
    const appRoot = join(tmpdir(), 'bugsee', hashAppToken(token));
    const ownerSub = join(appRoot, '4242-0-disktest');
    rmSync(appRoot, { recursive: true, force: true }); // a previous crashed run must not fail this one
    try {
      const client = launchTracked(
        token,
        baseOptions({
          dataDir: undefined, // the DEFAULT root is what this test is about
          scheduler,
          instanceIdentity: { pid: 4242, threadId: 0, nonce: () => 'disktest' },
        }),
      );
      // Disk is the default — both on-disk services are registered without any dataDir/flag…
      expect(() => client.getService(ChunkStorageToken)).not.toThrow();
      expect(() => client.getService(BundleStoreToken)).not.toThrow();
      // …and the instance subtree (owner.json) lands under the per-app-token default tmp root.
      expect(existsSync(join(ownerSub, 'owner.json'))).toBe(true);
    } finally {
      rmSync(appRoot, { recursive: true, force: true });
    }
  });

  it("capturedDataStore: 'memory' keeps everything in RAM: no chunk/bundle store wired, no disk subtree", () => {
    const before = existsSync(join(tmpdir(), 'bugsee'));
    const client = launchTracked('tok', baseOptions({ capturedDataStore: 'memory' }));
    expect(() => client.getService(ChunkStorageToken)).toThrow();
    expect(() => client.getService(BundleStoreToken)).toThrow();
    // 'memory' creates no default tmp root (only assert when it did not pre-exist from another run).
    if (!before) {
      expect(existsSync(join(tmpdir(), 'bugsee'))).toBe(false);
    }
  });

  it('degrades to a WORKING in-memory capture (never crashes the host) when the data root is unusable', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'bugsee-degrade-'));
    const blocker = join(tmp, 'not-a-dir');
    writeFileSync(blocker, 'x'); // a FILE where the SDK needs a directory → ensureDir under it fails (ENOTDIR)
    const onError = vi.fn();
    try {
      const client = launchTracked('tok', baseOptions({ dataDir: blocker, onError }));
      expect(client.isLaunched()).toBe(true); // launch did NOT throw — an SDK must never crash the host
      expect(() => client.getService(ChunkStorageToken)).toThrow(); // degraded to in-memory: no on-disk seams
      expect(() => client.getService(BundleStoreToken)).toThrow();
      expect(onError).toHaveBeenCalled(); // the fs failure was reported, not swallowed silently
      // Positively prove the fallback is a WORKING in-memory store (degradation ⇒ capture still functions).
      const store = client.getService(CaptureStoreToken) as ReturnType<
        typeof createMemoryCaptureStore
      >;
      console.log('degraded-capture-marker');
      const logs = await drain(store, 'log');
      expect(logs?.some((e) => JSON.stringify(e.data).includes('degraded-capture-marker'))).toBe(
        true,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('A2: a foreign/unsafe DEFAULT root (group/other-accessible base) degrades to in-memory, never crashes', () => {
    // Hermetic default-root test via dataRootBase: pre-create <base>/bugsee group/other-accessible (the
    // attacker-pre-created-dir hazard). ensureSecureDataRoot must reject it → launch degrades to memory.
    const base = mkdtempSync(join(tmpdir(), 'bugsee-a2-unsafe-'));
    const bugseeBase = join(base, 'bugsee');
    mkdirSync(bugseeBase);
    chmodSync(bugseeBase, 0o777); // world-accessible → the security check must refuse this root
    const onError = vi.fn();
    try {
      const { scheduler } = fakeScheduler();
      const client = launchTracked('tok', baseOptions({ scheduler, dataRootBase: base, onError }));
      expect(client.isLaunched()).toBe(true); // never crashes the host
      expect(() => client.getService(ChunkStorageToken)).toThrow(); // degraded: no on-disk seams
      expect(() => client.getService(BundleStoreToken)).toThrow();
      expect(onError).toHaveBeenCalled(); // the unsafe-root rejection was reported
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('A2: a fresh, safe DEFAULT root (via dataRootBase) passes the check and wires disk capture', () => {
    const base = mkdtempSync(join(tmpdir(), 'bugsee-a2-safe-'));
    try {
      const { scheduler } = fakeScheduler();
      const client = launchTracked('tok', baseOptions({ scheduler, dataRootBase: base }));
      expect(() => client.getService(ChunkStorageToken)).not.toThrow(); // safe → disk capture active
      expect(existsSync(join(base, 'bugsee'))).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('A2: an EXPLICIT dataDir is NOT subjected to the default-root security check (caller owns that choice)', () => {
    // A group/other-accessible EXPLICIT dataDir must NOT degrade — the gate applies only to the default root.
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-a2-explicit-'));
    chmodSync(dir, 0o777); // would FAIL the security check IF it were (wrongly) applied to an explicit dataDir
    try {
      const { scheduler } = fakeScheduler();
      const client = launchTracked('tok', baseOptions({ scheduler, dataDir: dir }));
      expect(() => client.getService(ChunkStorageToken)).not.toThrow(); // disk active — check correctly skipped
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dataDir + capturedDataStore: 'memory' keeps capture in RAM yet still persists bundles durably", () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-mem-dir-'));
    try {
      const { scheduler } = fakeScheduler();
      const client = launchTracked(
        'tok',
        baseOptions({
          dataDir: dir,
          capturedDataStore: 'memory',
          scheduler,
          instanceIdentity: { pid: 5, threadId: 0, nonce: () => 'memdir' },
        }),
      );
      expect(() => client.getService(ChunkStorageToken)).toThrow(); // capture is in-memory (the memory flag)…
      expect(() => client.getService(BundleStoreToken)).not.toThrow(); // …but bundles stay durable under dataDir
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('periodically flushes the batched writer, and routes a flush failure to onError (never throws)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-flush-'));
    try {
      const { scheduler, calls } = fakeScheduler();
      const onError = vi.fn();
      const client = launchTracked(
        'tok',
        baseOptions({
          dataDir: dir,
          scheduler,
          onError,
          captureSystemTraces: false,
          captureSystemEvents: false,
          detectHangs: false,
          instanceIdentity: { pid: 7, threadId: 0, nonce: () => 'flush' },
        }),
      );
      // Two 1000 ms intervals exist — the capture-store tick (registered first) and the capture-flush timer
      // (registered last, after the 10 s heartbeat); fire the LAST 1000 ms one (the flush timer).
      const fire = (): void => {
        const timer = calls.filter((c) => c.ms === 1000).at(-1);
        timer?.cb();
      };
      // Happy path: flushing the real batched writer neither throws nor reaches onError.
      expect(fire).not.toThrow();
      expect(onError).not.toHaveBeenCalled();
      // Failure path: make the writer's flush throw → the timer catches it and reports to onError.
      const cs = client.getService(ChunkStorageToken) as { flushSync: () => void };
      const boom = new Error('flush boom');
      cs.flushSync = () => {
        throw boom;
      };
      expect(fire).not.toThrow();
      expect(onError).toHaveBeenCalledWith(boom);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('on launch, sweeps an ABANDONED (aged + dead) sibling but KEEPS a fresh dead one (TTL discriminates)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-sweep-launch-'));
    const eightDaysMs = 8 * 24 * 60 * 60 * 1000;
    const seedSibling = (id: string, startedAt: number): string => {
      const sub = join(dir, id);
      mkdirSync(sub, { recursive: true });
      writeFileSync(
        join(sub, 'owner.json'),
        JSON.stringify({ instanceId: id, pid: 999_999, threadId: 0, startedAt, version: '0' }),
      );
      return sub;
    };
    try {
      // Two DEAD siblings: one that crashed > the 7-day TTL ago (startedAt 1, now = 8 days) and one that
      // crashed just now (startedAt = now). Only the aged one is abandoned; the fresh one must survive — so
      // the launch must pass a coherent `now` (the launch clock) AND the sweep must honor the TTL, not just
      // "delete everything dead".
      const aged = seedSibling('1-0-aged', 1);
      const fresh = seedSibling('2-0-fresh', eightDaysMs);
      const { scheduler } = fakeScheduler();
      launchTracked(
        'tok',
        baseOptions({
          dataDir: dir,
          scheduler,
          clock: { wallNow: () => eightDaysMs, monotonicNow: () => 0 }, // now ≫ aged.startedAt+TTL
          instanceIdentity: { pid: 1, threadId: 0, nonce: () => 'live' },
        }),
      );
      expect(existsSync(aged)).toBe(false); // the abandoned subtree was reclaimed on launch
      expect(existsSync(fresh)).toBe(true); // the fresh dead sibling is within the TTL → kept (not nuked)
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('launch — incoming-server instrumentation wiring', () => {
  const mk = (name: string, order: string[]) => ({
    install: vi.fn(() => {
      order.push(`install:${name}`);
    }),
    uninstall: vi.fn(() => {
      order.push(`uninstall:${name}`);
    }),
  });
  // These tests use BARE launch (untracked) + REAL prototype patching. detectHangs:false avoids spawning
  // a real ANR worker per launch; the afterEach is a defense-in-depth net so a patched global never leaks
  // to another test even if a stop() rejected.
  const opts = (over: Partial<BugseeLaunchOptions> = {}) =>
    // capturedDataStore: 'memory' — these tests exercise server instrumentation, not capture storage; keep
    // them on the in-memory path so they don't hit disk under os.tmpdir() now that disk is the default.
    baseOptions({ detectHangs: false, capturedDataStore: 'memory', ...over });
  afterEach(() => {
    for (const proto of [http.Server.prototype, https.Server.prototype]) {
      if (Object.hasOwn(proto, 'emit')) {
        delete (proto as { emit?: unknown }).emit;
      }
    }
  });

  it('default (no flag): installs server instrumentation (ON BY DEFAULT)', async () => {
    const order: string[] = [];
    const httpIc = mk('http', order);
    const native = mk('native', order);
    const client = launch(
      'tok',
      opts({ serverInterceptor: httpIc, serverInstrumentations: [native] }),
    );
    // Default-on: the node:http interceptor + the injected instrumentations install without any flag.
    expect(httpIc.install).toHaveBeenCalledTimes(1);
    expect(native.install).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['install:http', 'install:native']);
    await client.stop();
    expect(order).toEqual(['install:http', 'install:native', 'uninstall:http', 'uninstall:native']);
  });

  it('escape hatch (instrumentIncomingRequests: false): installs no server instrumentation', async () => {
    const order: string[] = [];
    const httpIc = mk('http', order);
    const native = mk('native', order);
    const client = launch(
      'tok',
      opts({
        instrumentIncomingRequests: false,
        serverInterceptor: httpIc,
        serverInstrumentations: [native],
      }),
    );
    expect(httpIc.install).not.toHaveBeenCalled();
    expect(native.install).not.toHaveBeenCalled();
    expect(order).toEqual([]);
    await client.stop();
  });

  it('flag on: installs the node:http interceptor then the injected serverInstrumentations; stop uninstalls all', async () => {
    const order: string[] = [];
    const httpIc = mk('http', order);
    const native = mk('native', order);
    const client = launch(
      'tok',
      opts({
        instrumentIncomingRequests: true,
        serverInterceptor: httpIc,
        serverInstrumentations: [native],
      }),
    );
    expect(httpIc.install).toHaveBeenCalledTimes(1);
    expect(native.install).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['install:http', 'install:native']); // node:http first, injected after (concatenated)
    await client.stop();
    expect(httpIc.uninstall).toHaveBeenCalledTimes(1);
    expect(native.uninstall).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['install:http', 'install:native', 'uninstall:http', 'uninstall:native']);
  });

  it('flush() drains every installable that can (parked reports are filed before the pipeline is flushed); a throwing drain goes to onError, never out of flush', async () => {
    const order: string[] = [];
    const drain = vi.fn(() => {
      order.push('drain');
    });
    const native = { ...mk('native', order), drain };
    const plain = mk('plain', order); // no drain: skipped
    const bad = {
      ...mk('bad', order),
      drain: () => {
        throw new Error('drain failed');
      },
    };
    const onError = vi.fn();
    const client = launch(
      'tok',
      opts({ serverInterceptor: plain, serverInstrumentations: [native, bad], onError }),
    );
    await client.flush();
    expect(drain).toHaveBeenCalledTimes(1);
    expect(drain).toHaveBeenCalledWith(false); // a routine flush is not final
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'drain failed' }));
    await client.stop();
  });

  it('flush() drains BEFORE the pipeline flush, so a report filed by the drain is delivered by that very flush', async () => {
    const issues: string[] = [];
    const transport = vi.fn<HttpTransport>(async (url: string) => {
      if (url.endsWith('/v2/sessions')) {
        return { status: 200, headers: {}, body: jsonBody({ access_token: 'a' }) };
      }
      if (url.endsWith('/v2/issues')) {
        issues.push(url);
        return {
          status: 200,
          headers: {},
          body: jsonBody({ endpoint: 'https://s3.test/put', issueId: 'i1', recordingId: 'r1' }),
        };
      }
      return { status: 200, headers: {}, body: new Uint8Array() } satisfies HttpResponse;
    });
    let launched: ReturnType<typeof launch> | undefined;
    const native = {
      ...mk('native', []),
      drain: () => {
        void launched?.logException(new Error('parked report'));
      },
    };
    launched = launch(
      'tok',
      opts({ serverInstrumentations: [native], transport, captureStore: memStore() }),
    );
    await launched.flush(30_000);
    expect(issues).toHaveLength(1); // delivered by the flush that drained it, not by a later one
    await launched.stop();
  });

  it('the crash flush (uncaughtException then exit) drains too: a parked report is in the flush that precedes the exit', async () => {
    let exited!: () => void;
    const exit = new Promise<void>((resolve) => {
      exited = resolve;
    });
    const fp = fakeProcess(() => exited());
    const drain = vi.fn();
    launch(
      'tok',
      opts({
        process: fp.proc,
        captureStore: memStore(),
        serverInstrumentations: [{ ...mk('native', []), drain }],
      }),
    );
    fp.fire('uncaughtException', new Error('boom'));
    await exit;
    expect(drain).toHaveBeenCalledWith(true); // the process is going away: final
  });

  it('the preserved-rejection flush drains too', async () => {
    const fp = fakeProcess(() => {});
    const drain = vi.fn();
    launch(
      'tok',
      opts({
        process: fp.proc,
        captureStore: memStore(),
        serverInstrumentations: [{ ...mk('native', []), drain }],
      }),
    );
    fp.fire('unhandledRejection', new Error('rejected'));
    await vi.waitFor(() => expect(drain).toHaveBeenCalledWith(true));
  });

  it('flag on with no serverInstrumentations: installs ONLY the node:http interceptor', async () => {
    const order: string[] = [];
    const httpIc = mk('http', order);
    const client = launch(
      'tok',
      opts({ instrumentIncomingRequests: true, serverInterceptor: httpIc }),
    );
    expect(httpIc.install).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['install:http']); // the `?? []` fallback adds nothing
    await client.stop();
    expect(httpIc.uninstall).toHaveBeenCalledTimes(1);
  });

  it('forwards traceResponse → the launch-built node:http interceptor writes the return headers', async () => {
    // No serverInterceptor injection → launch builds the REAL createHttpServerInterceptor with traceResponse.
    const client = launch(
      'tok',
      opts({ traceResponse: { traceresponse: true, serverTiming: true } }),
    );
    // Register a minimal performance ext on the (carrier) client so the http.server txn — hence the return
    // headers — exists (the bare node launch omits performance; the umbrella wires it).
    // A CONFORMING `Transaction` double. The short version of this (method shorthand, and no
    // `getAttributes`) took `finishWith`'s degraded path — `setName`, both `setAttribute` calls and
    // `finish()` never ran — while the test stayed green only because `fetch-server-wrap.ts:90` sets
    // the return headers BEFORE `finish`. A double that cannot exist in production tests nothing.
    const attributes: Record<string, unknown> = {};
    let finished = false;
    // Annotated, NOT cast: `registerExt(name, api: unknown)` erases the type on the way in, so the
    // annotation is the only thing that keeps this double inside tsc's conformance net.
    const txn: Transaction = {
      getTraceId: () => 'trace-1',
      getSpanId: () => 'span-1',
      getName: () => 'http.server',
      getStatus: () => 'OK' as const,
      getOperation: () => 'http.server',
      getDescription: () => undefined,
      getAttributes: () => ({ ...attributes }),
      isSampled: () => true,
      isFinished: () => finished,
      setName: () => txn,
      setDescription: () => txn,
      setStatus: () => txn,
      setAttribute: (key: string, value: unknown) => {
        attributes[key] = value;
        return txn;
      },
      startChildSpan: () => txn,
      recordChildSpan: () => ({ setAttribute: () => {} }),
      finish: () => {
        finished = true;
      },
    };
    (client as unknown as { registerExt: (n: string, api: unknown) => void }).registerExt(
      'performance',
      { startTransaction: () => txn },
    );
    try {
      const set: Record<string, string> = {};
      const closers: Array<() => void> = [];
      const res = {
        statusCode: 200,
        writableFinished: false,
        headersSent: false,
        setHeader: (n: string, v: string) => {
          set[n] = v;
        },
        once: (event: string, listener: () => void) => {
          if (event === 'close') closers.push(listener);
        },
      };
      // Drive the REAL patched http.Server.prototype.emit (no socket needed).
      new http.Server().emit('request', { method: 'GET', url: '/x', headers: {} }, res);
      expect(set).toEqual({
        traceresponse: '00-trace-1-span-1-01',
        'Server-Timing': 'traceparent;desc="00-trace-1-span-1-01"',
      });
      // …and drive the response to a COMPLETED 'close', which is what finishes the transaction.
      // Without this the test never reaches `finishWith` at all — which is exactly how a Transaction
      // double missing `getAttributes` stayed green here while taking a degraded path in production.
      res.writableFinished = true;
      for (const close of closers) close();
      expect(finished).toBe(true);
      expect(attributes['http.status_code']).toBe(200);
    } finally {
      await client.stop();
    }
  });

  it('an install failure undoes the partial install, reports via onError, and does NOT break launch', async () => {
    const order: string[] = [];
    const onError = vi.fn();
    const good = mk('good', order);
    const bad = {
      install: vi.fn(() => {
        order.push('install:bad');
        throw new Error('install blew up');
      }),
      uninstall: vi.fn(() => {
        order.push('uninstall:bad');
      }),
    };
    const client = launch(
      'tok',
      opts({
        instrumentIncomingRequests: true,
        serverInterceptor: good,
        serverInstrumentations: [bad],
        onError,
      }),
    );
    expect(client.isLaunched()).toBe(true); // launch still succeeded
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect(good.uninstall).toHaveBeenCalledTimes(1); // the partially-installed one was undone
    expect(bad.uninstall).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['install:good', 'install:bad', 'uninstall:good', 'uninstall:bad']);
    await client.stop();
  });

  it('flag on with the REAL interceptor patches + restores http(s).Server.prototype (idempotent stop)', async () => {
    expect(Object.hasOwn(http.Server.prototype, 'emit')).toBe(false);
    expect(Object.hasOwn(https.Server.prototype, 'emit')).toBe(false);
    const client = launch('tok', opts({ instrumentIncomingRequests: true }));
    try {
      expect(Object.hasOwn(http.Server.prototype, 'emit')).toBe(true); // http patched
      expect(Object.hasOwn(https.Server.prototype, 'emit')).toBe(true); // https patched too
    } finally {
      await client.stop();
    }
    expect(Object.hasOwn(http.Server.prototype, 'emit')).toBe(false); // http restored
    expect(Object.hasOwn(https.Server.prototype, 'emit')).toBe(false); // https restored
    await client.stop(); // idempotent — a second stop does not throw or re-corrupt the prototypes
    expect(Object.hasOwn(http.Server.prototype, 'emit')).toBe(false);
  });

  it('flag on (real interceptor): a real request opens a context — the lazy getClient resolves the carrier client', async () => {
    const client = launch('tok', opts({ instrumentIncomingRequests: true }));
    const store = client.getService(RequestContextStoreToken);
    let ctxDuring: string | undefined;
    const server = createServer((_req, res) => {
      ctxDuring = store.getCurrent()?.contextId;
      res.end('ok');
    });
    try {
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as AddressInfo).port;
      await new Promise<void>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, path: '/p' }, (res) => {
            res.on('data', () => {});
            res.on('end', () => resolve());
          })
          .on('error', reject);
      });
      expect(ctxDuring).toBeDefined(); // context active in the handler → getClient resolved the carrier client
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await client.stop();
    }
    expect(Object.hasOwn(http.Server.prototype, 'emit')).toBe(false); // restored
  });
});

describe('launch — local variables (opt-in)', () => {
  // WIRING, deliberately. What the enricher DOES is pinned behaviourally where it lives: the capture,
  // scrubbing and frame attachment in `local-variables.test.ts`, and `enrichFrames` reaching crash.json
  // in core's `client.test.ts` and `crash.test.ts`. What only THIS tier decides is whether the option
  // builds a capture at all and hands its lookup to the client — and an end-to-end assertion here
  // proved unreliable for an unrelated reason worth recording: these suites share a process, and a
  // client another test file launched answers `logException` through the global singleton, so the
  // bundle under assertion was another test's.
  const fakeInspector = () => {
    const posts: Array<{ method: string; params?: unknown }> = [];
    let paused: ((m: { params: unknown }) => void) | undefined;
    const session = {
      connect: () => {},
      disconnect: () => {},
      post: (method: string, params?: unknown, cb?: (e: Error | null, r?: unknown) => void) => {
        posts.push({ method, params });
        if (method === 'Runtime.getProperties') {
          cb?.(null, { result: [{ name: 'orderId', value: { type: 'object', subtype: 'null' } }] });
        }
      },
      on: (event: string, handler: (m: { params: unknown }) => void) => {
        if (event === 'Debugger.paused') paused = handler;
      },
    };
    return { session, posts, fire: (params: unknown) => paused?.({ params }) };
  };

  it('ARMS the debugger when the option is set, and captures scrubbed locals for the thrown error', () => {
    const inspector = fakeInspector();
    launchTracked(
      'tok',
      baseOptions({ carrier: {}, captureLocalVariables: { session: inspector.session } }),
    );
    // The debugger is actually armed, on UNCAUGHT only …
    expect(inspector.posts.map((p) => p.method)).toContain('Debugger.enable');
    expect(
      inspector.posts.find((p) => p.method === 'Debugger.setPauseOnExceptions')?.params,
    ).toEqual({ state: 'uncaught' });
    // … and a pause is handled end to end: locals collected, the thrown object stamped, app resumed.
    inspector.fire({
      callFrames: [{ scopeChain: [{ type: 'local', object: { objectId: 'scope-0' } }] }],
      data: { objectId: 'thrown-1' },
    });
    expect(inspector.posts.map((p) => p.method)).toContain('Runtime.callFunctionOn');
    expect(inspector.posts.map((p) => p.method)).toContain('Debugger.resume');
  });

  it('does NOT arm the debugger when the option is absent — it is off by default', () => {
    const inspector = fakeInspector();
    launchTracked('tok', baseOptions({ carrier: {} })); // no captureLocalVariables
    expect(inspector.posts).toEqual([]); // the session was never touched
  });

  it('gives the caught-exception throttle THIS launch’s clock and scheduler', () => {
    // The throttle holds capture back for a backoff measured on the monotonic clock and recovered on a
    // scheduler tick. Left on the global timers it would be untestable here and, worse, unaffected by a
    // host that injected its own — the seam exists precisely so a runtime can own its timers.
    const inspector = fakeInspector();
    const intervals: Array<() => void> = [];
    let now = 0;
    launchTracked(
      'tok',
      baseOptions({
        carrier: {},
        clock: { wallNow: () => 1_000 + now, monotonicNow: () => now },
        scheduler: {
          setInterval: (callback: () => void) => intervals.push(callback),
          clearInterval: () => {},
        },
        captureLocalVariables: {
          session: inspector.session,
          includeCaught: true,
          maxCaughtPerSecond: 1,
        },
      }),
    );
    const states = () =>
      inspector.posts
        .filter((p) => p.method === 'Debugger.setPauseOnExceptions')
        .map((p) => (p.params as { state: string }).state);
    expect(states()).toEqual(['all']);
    // Launch arms its own periodic work on this scheduler too (capture-store tick, system traces), so
    // what is asserted here is the recovery timer this throttle adds ON TOP of those.
    const before = intervals.length;
    inspector.fire({ callFrames: [], data: { objectId: 'a' } });
    inspector.fire({ callFrames: [], data: { objectId: 'b' } });
    expect(states()).toEqual(['all', 'uncaught']); // throttled, on the injected clock
    expect(intervals).toHaveLength(before + 1); // recovery armed on the injected scheduler
    now = 5_000;
    (intervals[before] as () => void)();
    expect(states()).toEqual(['all', 'uncaught', 'all']);
  });

  it('hands the client an onReportSite that reads the live scope at logException', () => {
    // Wiring only — what a report-site pause collects, and how it lines up with the error's frames, is
    // pinned in `local-variables.test.ts`. What THIS tier decides is whether the seam is connected at
    // all, and an unconnected one is silent: the feature would simply capture nothing, for ever.
    const inspector = fakeInspector();
    const client = launchTracked(
      'tok',
      baseOptions({ carrier: {}, captureLocalVariables: { session: inspector.session } }),
    );
    void client.logException(new Error('boom'));
    expect(inspector.posts.map((p) => p.method)).toContain('Debugger.pause');
  });

  it('does not pause at all when report-site capture is switched off', () => {
    const inspector = fakeInspector();
    const client = launchTracked(
      'tok',
      baseOptions({
        carrier: {},
        captureLocalVariables: { session: inspector.session, reportSite: false },
      }),
    );
    void client.logException(new Error('boom'));
    expect(inspector.posts.map((p) => p.method)).not.toContain('Debugger.pause');
  });

  it('lets a seam passed INSIDE the option beat the one launch supplies', () => {
    // Spread order decides this, and getting it backwards is silent: the caller's clock would be
    // overwritten by launch's and the option would look accepted while doing nothing. It is the same
    // hazard that made `captureLocalVariables: false` have to go AFTER `...options` on bun.
    const inspector = fakeInspector();
    const intervals: Array<() => void> = [];
    let ownNow = 0;
    launchTracked(
      'tok',
      baseOptions({
        carrier: {},
        clock: { wallNow: () => 1_000, monotonicNow: () => 0 }, // launch's: frozen
        scheduler: {
          setInterval: (callback: () => void) => intervals.push(callback),
          clearInterval: () => {},
        },
        captureLocalVariables: {
          session: inspector.session,
          includeCaught: true,
          maxCaughtPerSecond: 1,
          clock: { wallNow: () => 1_000 + ownNow, monotonicNow: () => ownNow }, // the caller's
        },
      }),
    );
    const states = () =>
      inspector.posts
        .filter((p) => p.method === 'Debugger.setPauseOnExceptions')
        .map((p) => (p.params as { state: string }).state);
    const before = intervals.length;
    inspector.fire({ callFrames: [], data: { objectId: 'a' } });
    inspector.fire({ callFrames: [], data: { objectId: 'b' } });
    expect(states()).toEqual(['all', 'uncaught']);
    // Only the CALLER's clock moves. On launch's frozen one the backoff could never elapse.
    ownNow = 5_000;
    (intervals[before] as () => void)();
    expect(states()).toEqual(['all', 'uncaught', 'all']);
  });
});

describe('launch — application frame paths', () => {
  afterEach(() => {
    setStackAppRoot(undefined); // module state in core: leave it as we found it
  });

  it('relativises application frames to the app root, so the machine does not ship', () => {
    // The other half of the frame-path leak: dependency frames truncate at `node_modules` on their own,
    // but application frames have no landmark, so the platform has to say where the project starts.
    launchTracked('tok', baseOptions({ carrier: {}, appRoot: '/Users/jane/work/acme-secret' }));
    expect(parseLocation('/Users/jane/work/acme-secret/src/checkout.js:9:3').file).toBe(
      './src/checkout.js',
    );
  });

  it('defaults the root to the process working directory', () => {
    launchTracked('tok', baseOptions({ carrier: {} }));
    expect(parseLocation(`${process.cwd()}/src/a.js:1:1`).file).toBe('./src/a.js');
  });

  it('survives a working directory that has been deleted out from under the process', () => {
    // `process.cwd()` throws ENOENT then. Launching must not fail for the sake of a path cosmetic, so
    // the frames simply stay absolute.
    const cwd = vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw new Error('ENOENT: no such file or directory, uv_cwd');
    });
    try {
      expect(() => launchTracked('tok', baseOptions({ carrier: {} }))).not.toThrow();
      expect(parseLocation('/Users/jane/work/acme/src/a.js:1:1').file).toBe(
        '/Users/jane/work/acme/src/a.js',
      );
    } finally {
      cwd.mockRestore();
    }
  });

  it('keeps absolute paths when the caller passes an empty root', () => {
    launchTracked('tok', baseOptions({ carrier: {}, appRoot: '' }));
    expect(parseLocation('/Users/jane/work/acme/src/a.js:1:1').file).toBe(
      '/Users/jane/work/acme/src/a.js',
    );
  });
});

describe('launch — hardwareExtras (environment.hardware.gpu seam)', () => {
  const sessionHardware = (transport: ReturnType<typeof uploadTransport>) =>
    (
      JSON.parse(String((transport.mock.calls[0]?.[1] as HttpRequestOptions).body)) as {
        environment: EnvironmentEnvelope;
      }
    ).environment.hardware as Record<string, unknown>;

  it('a report assembled after the extra settles carries hardware.gpu; one before does not', async () => {
    let gpu: { vendor: string; renderer: string } | undefined;
    const { fn: transport, puts } = recordingTransport();
    const client = launchTracked(
      'tok',
      baseOptions({
        transport,
        captureStore: memStore(),
        hardwareExtras: () => (gpu ? { gpu } : undefined),
      }),
    );
    const hardwareOf = (put: Uint8Array) =>
      (
        JSON.parse(strFromU8(unzipSync(put)['request.json'] as Uint8Array)) as {
          environment: EnvironmentEnvelope;
        }
      ).environment.hardware as Record<string, unknown>;

    await client.logException(new Error('before'));
    expect(puts).toHaveLength(1);
    expect(hardwareOf(puts[0] as Uint8Array)).not.toHaveProperty('gpu');

    gpu = { vendor: 'Apple', renderer: 'M3' };
    await client.logException(new Error('after'));
    expect(puts).toHaveLength(2);
    expect(hardwareOf(puts[1] as Uint8Array).gpu).toEqual({ vendor: 'Apple', renderer: 'M3' });
  });

  it('the uploaded session environment carries hardware.gpu, and a throwing extra reaches onError without failing the report', async () => {
    const transport = uploadTransport();
    const client = launchTracked(
      'tok',
      baseOptions({
        transport,
        captureStore: memStore(),
        hardwareExtras: () => ({ gpu: { vendor: 'V', renderer: 'R' } }),
      }),
    );
    await client.logException(new Error('x'));
    expect(sessionHardware(transport).gpu).toEqual({ vendor: 'V', renderer: 'R' });

    const transport2 = uploadTransport();
    const errors: unknown[] = [];
    const boom = new Error('boom');
    const client2 = launchTracked(
      'tok',
      baseOptions({
        transport: transport2,
        captureStore: memStore(),
        carrier: {},
        onError: (e) => errors.push(e),
        hardwareExtras: () => {
          throw boom;
        },
      }),
    );
    await client2.logException(new Error('y'));
    expect(sessionHardware(transport2)).not.toHaveProperty('gpu');
    expect(errors).toContain(boom);
  });

  it('a hardwareExtras that throws on EVERY report build reaches onError once per distinct error, not once per report', async () => {
    const errors: unknown[] = [];
    const { fn: transport, puts } = recordingTransport();
    const client = launchTracked(
      'tok',
      baseOptions({
        transport,
        captureStore: memStore(),
        onError: (e) => errors.push(e),
        hardwareExtras: () => {
          throw new Error('always broken');
        },
      }),
    );
    for (let i = 0; i < 3; i++) await client.logException(new Error(`r${i}`));
    expect(puts).toHaveLength(3); // every report was still built and uploaded
    expect(errors.filter((e) => (e as Error).message === 'always broken')).toHaveLength(1);
  });
});

describe('app identity detection', () => {
  const launchIdentity = (over: Partial<BugseeLaunchOptions> = {}) => {
    const transport = uploadTransport();
    const { client, internals } = launchCore(
      'tok',
      baseOptions({ carrier: {}, transport, captureStore: memStore(), ...over }),
    );
    clients.push(client);
    return { client, internals, transport };
  };
  const reportedApp = async (
    client: { logException(e: Error): Promise<unknown> },
    transport: ReturnType<typeof uploadTransport>,
  ) => {
    await client.logException(new Error('x'));
    return (
      JSON.parse(String((transport.mock.calls[0]?.[1] as HttpRequestOptions).body)) as {
        environment: EnvironmentEnvelope;
      }
    ).environment.app;
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('puts the detected version and build in the report environment and the internals', async () => {
    vi.stubEnv('BUGSEE_APP_VERSION', '7.1.0');
    vi.stubEnv('BUGSEE_APP_BUILD', '');
    vi.stubEnv('GITHUB_SHA', 'cafe1234');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { client, internals, transport } = launchIdentity();
    expect(internals?.appVersion).toBe('7.1.0');
    expect(internals?.appBuild).toBe('cafe1234');
    expect(await reportedApp(client, transport)).toMatchObject({
      version: '7.1.0',
      build: 'cafe1234',
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('lets explicit options win over every detected value', async () => {
    vi.stubEnv('BUGSEE_APP_VERSION', '7.1.0');
    vi.stubEnv('BUGSEE_APP_BUILD', '99');
    const { client, transport } = launchIdentity({
      appVersion: '1.0.0',
      appBuild: '5',
      appIdentitySource: () => ({ version: '8.0.0', build: '8' }),
    });
    expect(await reportedApp(client, transport)).toMatchObject({ version: '1.0.0', build: '5' });
  });

  it('consults appIdentitySource before the environment', () => {
    vi.stubEnv('BUGSEE_APP_VERSION', '7.1.0');
    vi.stubEnv('BUGSEE_APP_BUILD', '99');
    const { internals } = launchIdentity({ appIdentitySource: () => ({ version: '8.0.0' }) });
    expect(internals?.appVersion).toBe('8.0.0');
    expect(internals?.appBuild).toBe('99'); // the source had no build, so the next one answers
  });

  it('starts the package.json search at appRoot', () => {
    vi.stubEnv('BUGSEE_APP_VERSION', '');
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-appid-'));
    writeFileSync(join(dir, 'package.json'), '{"version":"3.3.3"}');
    expect(launchIdentity({ appRoot: dir }).internals?.appVersion).toBe('3.3.3');
  });

  it('falls back to the entry script’s package.json when the working directory has none', () => {
    vi.stubEnv('BUGSEE_APP_VERSION', '');
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-entry-'));
    writeFileSync(join(dir, 'package.json'), '{"version":"6.6.6"}');
    vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw new Error('gone');
    });
    vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', join(dir, 'main.js')]);
    expect(launchIdentity().internals?.appVersion).toBe('6.6.6');
  });

  it('prefers Bun.main over argv[1] for the entry script', () => {
    vi.stubEnv('BUGSEE_APP_VERSION', '');
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-bun-'));
    writeFileSync(join(dir, 'package.json'), '{"version":"5.5.5"}');
    vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw new Error('gone');
    });
    vi.spyOn(process, 'argv', 'get').mockReturnValue(['bun', '/nowhere/x.js']);
    vi.stubGlobal('Bun', { main: join(dir, 'server.ts') });
    expect(launchIdentity().internals?.appVersion).toBe('5.5.5');
  });

  it('a repeat launch() is ignored before identity is resolved: no second package.json read or warning', () => {
    vi.stubEnv('BUGSEE_APP_VERSION', '');
    const cwd = vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw new Error('gone');
    });
    vi.spyOn(process, 'argv', 'get').mockReturnValue(['node']);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const carrier = {};
    const identitySource = vi.fn(() => undefined);
    launchIdentity({ carrier, appRoot: '', appIdentitySource: identitySource });
    expect(warn).toHaveBeenCalledTimes(1);
    const resolvedCalls = identitySource.mock.calls.length; // once per field (version, build)
    expect(resolvedCalls).toBeGreaterThan(0);
    const onError = vi.fn();
    launchTracked(
      'tok',
      baseOptions({
        carrier,
        appRoot: '',
        appIdentitySource: identitySource,
        onError,
        captureStore: memStore(),
      }),
    );
    expect(onError).toHaveBeenCalledTimes(1); // the repeat-launch notice
    expect(warn).toHaveBeenCalledTimes(1); // still the one warning
    expect(identitySource).toHaveBeenCalledTimes(resolvedCalls); // identity was not resolved again
    // Restore here: a later test spying on the same method would otherwise inherit these call counts.
    warn.mockRestore();
    cwd.mockRestore();
  });

  it('warns once, through console.warn, when no version can be found', () => {
    vi.stubEnv('BUGSEE_APP_VERSION', '');
    vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw new Error('gone');
    });
    vi.spyOn(process, 'argv', 'get').mockReturnValue(['node']); // no entry script to fall back to
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { internals } = launchIdentity({ appRoot: '' });
    expect(internals?.appVersion).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('app version');
    const text = String(warn.mock.calls[0]?.[0]);
    expect(text).toContain('appVersion');
    expect(text).toContain('BUGSEE_APP_VERSION');
    expect(text).toContain('package.json');
  });
});

describe('launch — environment.app.uptime_s (snapshot at session start)', () => {
  it('stamps the probe uptime ONCE at launch; later environment builds do not drift', () => {
    let uptime = 12.8;
    const spy = vi.fn(() => uptime);
    const { client, internals } = launchCore(
      'tok',
      baseOptions({
        carrier: {},
        captureStore: memStore(),
        systemProbe: { ...probe, uptimeSeconds: spy },
      }),
    );
    clients.push(client);
    uptime = 500;
    expect(internals?.getEnvironment().app?.uptime_s).toBe(12);
    expect(internals?.getEnvironment().app?.uptime_s).toBe(12);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('omits the key when the probe cannot answer', () => {
    const none = launchCore('tok', baseOptions({ carrier: {}, captureStore: memStore() }));
    clients.push(none.client);
    expect('uptime_s' in (none.internals?.getEnvironment().app ?? {})).toBe(false);
  });

  it('a relaunch() re-stamps the uptime from the probe (the new session reports the new value)', async () => {
    const carrier = {};
    const { fn: transport, puts } = recordingTransport();
    let uptime = 10;
    const opts = () =>
      baseOptions({
        carrier,
        transport,
        captureStore: memStore(),
        systemProbe: { ...probe, uptimeSeconds: () => uptime },
      });
    const uptimeOf = (put: Uint8Array) =>
      (
        JSON.parse(strFromU8(unzipSync(put)['request.json'] as Uint8Array)) as {
          environment: { app: { uptime_s?: number } };
        }
      ).environment.app.uptime_s;
    const first = launch('tok', opts());
    clients.push(first);
    await first.logException(new Error('a'));
    expect(uptimeOf(puts[0] as Uint8Array)).toBe(10);
    uptime = 99;
    const next = await relaunch(opts());
    clients.push(next);
    await next.logException(new Error('b'));
    expect(uptimeOf(puts[puts.length - 1] as Uint8Array)).toBe(99);
  });

  it('a probe whose uptimeSeconds throws omits the field and reports once to onError; launch survives', () => {
    const onError = vi.fn();
    const boom = new Error('probe broke');
    const { client, internals } = launchCore(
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
});

describe('launch — debug-ID registrations under runtime source-map support (#185)', () => {
  afterEach(() => {
    setStackAppRoot(undefined);
    setDebugIdRegistrationVerifier(undefined);
  });

  it('installs a verifier that accepts the stamped bundle and rejects a mapped original file', () => {
    const root = mkdtempSync(join(tmpdir(), 'bugsee-sm-launch-'));
    try {
      const id = '11111111-2222-5333-8444-555555555555';
      mkdirSync(join(root, 'dist'));
      mkdirSync(join(root, 'src'));
      writeFileSync(join(root, 'dist', 'app.js'), `x\n//# debugId=${id}\n`);
      writeFileSync(join(root, 'src', 'main.js'), 'export {};\n');
      launchTracked('tok', baseOptions({ carrier: {}, appRoot: root }));
      const stack = (file: string) => `Error\n    at <anonymous> (${file}:1:1)`;
      const registry = { [stack(`${root}/dist/app.js`)]: id, [stack(`${root}/src/main.js`)]: id };
      const frames = [{ file: './dist/app.js' }, { file: './src/main.js' }] as StackFrame[];
      applyDebugIds(frames, {
        globalObject: { _bugseeDebugIds: registry },
        runtimeMapsStacks: true,
      });
      expect(frames.map((f) => f.debugId)).toEqual([id, undefined]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('rejection origin capture (captureRejectionOrigins)', () => {
  // The shared baseOptions turn the hook OFF (a unit test must not patch the real Promise); this block is about it, so it turns it on.
  const rejectionOptions = (over: Parameters<typeof baseOptions>[0] = {}) =>
    baseOptions({ captureRejectionOrigins: true, ...over });
  const realm = () => ({ Promise, Error });
  const crashOf = (transport: ReturnType<typeof uploadTransport>) => {
    const put = transport.mock.calls.find(([u]) => u === 'https://s3.test/put');
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    return JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as {
      exception: { frames: { trace: string; origin?: string }[] };
    };
  };
  const issueOf = (transport: ReturnType<typeof uploadTransport>) => {
    const call = transport.mock.calls.find(([u]) => u.endsWith('/v2/issues'));
    return JSON.parse(String((call?.[1] as HttpRequestOptions).body)) as { description?: string };
  };

  it('wraps the realm Promise by default and restores it on stop', async () => {
    const g = realm();
    const client = launchTracked(
      'tok',
      rejectionOptions({ captureStore: memStore(), rejectionGlobal: g }),
    );
    expect(g.Promise).not.toBe(Promise);
    await client.stop();
    expect(g.Promise).toBe(Promise);
  });

  it("registers the hook's own frames: a TypeError it raises for a non-callable executor is not the user's there", async () => {
    const g = realm();
    const client = launchTracked(
      'tok',
      rejectionOptions({ captureStore: memStore(), rejectionGlobal: g }),
    );
    const caught = await new g.Promise(class NotCallable {} as unknown as () => void).catch(
      (e: unknown) => e,
    );
    const frames = parseV8Stack(String((caught as Error).stack));
    const hook = frames.filter((f) => f.function === 'instrumented');
    expect(hook.length).toBeGreaterThan(0);
    expect(hook.every((f) => !isUserFrame(f))).toBe(true);
    await client.stop();
  });

  it('leaves the Promise untouched when captureRejectionOrigins is false', () => {
    const g = realm();
    launchTracked(
      'tok',
      rejectionOptions({
        captureStore: memStore(),
        rejectionGlobal: g,
        captureRejectionOrigins: false,
      }),
    );
    expect(g.Promise).toBe(Promise);
  });

  it('restores the Promise on stop even when the rejection provider is off', async () => {
    const g = realm();
    const client = launchTracked(
      'tok',
      rejectionOptions({
        captureStore: memStore(),
        rejectionGlobal: g,
        unhandledRejections: 'none',
      }),
    );
    await client.stop();
    expect(g.Promise).toBe(Promise);
  });

  it('reports an unhandled string rejection at the call that rejected it', async () => {
    const g = realm();
    const fp = fakeProcess();
    const transport = uploadTransport();
    const client = launchTracked(
      'tok',
      rejectionOptions({
        process: fp.proc,
        transport,
        captureStore: memStore(),
        rejectionGlobal: g,
        unhandledRejections: 'warn',
      }),
    );
    function chargeCard(): Promise<never> {
      return g.Promise.reject('card declined');
    }
    const promise = chargeCard();
    promise.catch(() => undefined);
    fp.fire('unhandledRejection', 'card declined', promise);
    await client.flush();
    const crash = crashOf(transport);
    expect(crash.exception.frames[0]?.origin).toBe('call');
    expect(crash.exception.frames.some((f) => f.trace.includes('chargeCard'))).toBe(true);
    expect(issueOf(transport).description ?? '').toContain('Rejected at:');
  });

  it('finds the origin through the promise when the reason was re-wrapped on the way', async () => {
    const g = realm();
    const fp = fakeProcess();
    const transport = uploadTransport();
    const client = launchTracked(
      'tok',
      rejectionOptions({
        process: fp.proc,
        transport,
        captureStore: memStore(),
        rejectionGlobal: g,
        unhandledRejections: 'warn',
      }),
    );
    function syncUsers(): Promise<never> {
      return new g.Promise((_resolve, reject) => reject({ code: 'E_SYNC' }));
    }
    const promise = syncUsers();
    promise.catch(() => undefined);
    fp.fire('unhandledRejection', { rewrapped: true }, promise);
    await client.flush();
    expect(crashOf(transport).exception.frames.some((f) => f.trace.includes('syncUsers'))).toBe(
      true,
    );
  });

  it('stays out when the realm Promise was already replaced', () => {
    class Replaced extends (Promise as unknown as new () => object) {}
    const g = { Promise: Replaced as unknown as PromiseConstructor, Error };
    launchTracked('tok', rejectionOptions({ captureStore: memStore(), rejectionGlobal: g }));
    expect(g.Promise).toBe(Replaced);
  });

  it('logException of a header-only rejected Error carries its call site', async () => {
    const g = realm();
    const transport = uploadTransport();
    const client = launchTracked(
      'tok',
      rejectionOptions({ transport, captureStore: memStore(), rejectionGlobal: g }),
    );
    const headerOnly = { name: 'Error', message: 'header only', stack: 'Error: header only' };
    function queuedJob(): Promise<never> {
      return g.Promise.reject(headerOnly);
    }
    const reason = await queuedJob().catch((e: unknown) => e);
    await client.logException(reason);
    expect(crashOf(transport).exception.frames.some((f) => f.trace.includes('queuedJob'))).toBe(
      true,
    );
  });

  it('a launch that throws after the hook went in does not leave the Promise wrapped', () => {
    const g = realm();
    // The injected `process` refuses every use once the hook is in, i.e. the launch throws AFTER the hook went in and before any provider
    // exists to release it. (Round 20: an options GETTER can no longer do this, the launch reads its options once, up front. The previous
    // fault also ran with the hook OFF — `baseOptions` disables it — so it could not tell a leaked hook from none.)
    const base = rejectionOptions({ captureStore: memStore(), rejectionGlobal: g });
    const refusing = new Proxy(base.process as object, {
      get(target, key, receiver) {
        if (g.Promise !== Promise) throw new Error('process refused');
        return Reflect.get(target, key, receiver);
      },
    });
    expect(() =>
      launchTracked('tok', { ...base, process: refusing } as BugseeLaunchOptions),
    ).toThrow('process refused');
    expect(g.Promise).toBe(Promise);
  });
});
