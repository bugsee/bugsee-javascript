import * as core from '@bugsee/core';
import {
  contributeServiceManifest,
  createSystemClock,
  getOrCreateInterceptor,
  type HttpRequestOptions,
  type HttpResponse,
  type HttpTransport,
  isUserFrame,
  parseV8Stack,
  type Scheduler,
} from '@bugsee/core';
import { strFromU8, unzipSync } from '@bugsee/util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { version as packageVersion } from '../package.json' with { type: 'json' };
import { resolveEdgeStore } from './edge-context';
import { type BugseeEdgeLaunchOptions, EdgeContextStoreToken, launchEdge } from './launch';
import { relaunch } from './relaunch';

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

// A scheduler whose timers never auto-fire (deterministic — the capture-store tick is irrelevant here).
const inertScheduler: Scheduler = {
  setInterval: () => 0 as unknown as ReturnType<Scheduler['setInterval']>,
  clearInterval: () => {},
};

// A fake global event target for unhandledrejection detection.
function fakeTarget() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const target = {
    addEventListener(type: string, listener: (event: unknown) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      listeners.get(type)?.delete(listener);
    },
  };
  return {
    target,
    emit: (type: string, event: unknown) => {
      for (const l of listeners.get(type) ?? []) l(event);
    },
    count: (type: string) => listeners.get(type)?.size ?? 0,
  };
}

const clients: ReturnType<typeof launchEdge>[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

const baseOptions = (over: Partial<BugseeEdgeLaunchOptions> = {}): BugseeEdgeLaunchOptions => ({
  transport: uploadTransport(),
  scheduler: inertScheduler,
  captureNetwork: false, // don't patch the real fetch global in unit tests
  captureRejectionOrigins: false, // …nor the real Promise; the rejection block opts in with a fake isolate
  ...over,
});

const launchTracked = (token: string, options: BugseeEdgeLaunchOptions) => {
  const client = launchEdge(token, options);
  clients.push(client);
  return client;
};

const findPut = (transport: ReturnType<typeof uploadTransport>) =>
  transport.mock.calls.find(([url]) => url === 'https://s3.test/put');

// The /v2/issues request body (request.json) — sent as a JSON STRING (createIssue uses JSON.stringify).
const issueJson = (transport: ReturnType<typeof uploadTransport>) => {
  const call = transport.mock.calls.find(([url]) => url.endsWith('/v2/issues'));
  return JSON.parse((call?.[1] as HttpRequestOptions).body as string) as {
    summary?: string;
    description?: string;
    environment: {
      platform: { type: string; version: string };
      app?: { package_id: string; version: string; build: string };
    };
  };
};

describe('launchEdge: detectHttpErrors', () => {
  // One stub installed BEFORE launch: the interceptor wraps whatever `fetch` is at activation, so the
  // status is switched through a variable, never by re-stubbing (that would replace the wrapper).
  let status = 503;
  const stub = (initial: number) => {
    status = initial;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('x', { status })),
    );
  };

  it('reports a 5xx fetch, once per endpoint+status, and ignores a 4xx', async () => {
    stub(404);
    const transport = uploadTransport();
    const client = launchTracked(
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

  it('is off by default', async () => {
    stub(503);
    const transport = uploadTransport();
    const client = launchTracked(
      'tok',
      baseOptions({ transport, captureNetwork: true, carrier: {} }),
    );
    await fetch('https://api.example.com/orders');
    await client.flush();
    expect(transport.mock.calls.some(([url]) => url.endsWith('/v2/issues'))).toBe(false);
  });
});

describe('launchEdge', () => {
  it('uploads a bundle on logException through the full edge path (session→issue→PUT)', async () => {
    const transport = uploadTransport();
    const client = launchTracked('tok', baseOptions({ transport }));
    await client.logException(new Error('edge boom'));
    await client.flush();
    // the issue (request.json) carries the thrown error; a non-empty bundle zip is PUT to the signed URL
    expect(JSON.stringify(issueJson(transport))).toContain('edge boom');
    const put = findPut(transport);
    expect(put).toBeDefined();
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    expect(Object.keys(files).length).toBeGreaterThan(0); // a real bundle was assembled + uploaded
  });

  it('reports the edge platform type in the environment (default edge-light)', async () => {
    const transport = uploadTransport();
    const client = launchTracked('tok', baseOptions({ transport }));
    await client.logException(new Error('x'));
    await client.flush();
    expect(issueJson(transport).environment.platform.type).toBe('edge-light');
  });

  it('honors an overridden platformType (workers)', async () => {
    const transport = uploadTransport();
    const client = launchTracked('tok', baseOptions({ transport, platformType: 'workers' }));
    await client.logException(new Error('x'));
    await client.flush();
    expect(issueJson(transport).environment.platform.type).toBe('workers');
  });

  it('tags every SDK request with x-bugsee-internal WITHOUT clobbering the upstream headers', async () => {
    const transport = uploadTransport();
    const client = launchTracked('tok', baseOptions({ transport }));
    await client.logException(new Error('x'));
    await client.flush();
    // the PUT: the wrapper adds x-bugsee-internal AND the merge PRESERVES the uploader's signed-PUT
    // headers (`fileName` comes only from bundle-uploader's options.headers — proves `...options.headers`).
    const put = findPut(transport);
    expect((put?.[1] as HttpRequestOptions).headers?.['x-bugsee-internal']).toBe('1');
    expect((put?.[1] as HttpRequestOptions).headers?.fileName).toMatch(/\.zip$/);
    // the control-plane /v2/issues call: the merge also preserves the Bearer authorization header.
    const issues = transport.mock.calls.find(([url]) => url.endsWith('/v2/issues'));
    const issueHeaders = (issues?.[1] as HttpRequestOptions).headers;
    expect(issueHeaders?.['x-bugsee-internal']).toBe('1');
    expect(String(issueHeaders?.authorization)).toMatch(/^Bearer /);
  });

  it('captures console output as log entries (captureLogs default on)', async () => {
    const transport = uploadTransport();
    const client = launchTracked('tok', baseOptions({ transport }));
    console.log('hello-edge'); // captured by the console interceptor
    await client.logException(new Error('x'));
    await client.flush();
    const put = findPut(transport);
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    const logsFile = Object.keys(files).find((n) => n.includes('log'));
    expect(logsFile).toBeDefined();
    expect(strFromU8(files[logsFile as string] as Uint8Array)).toContain('hello-edge');
  });

  it('registers the edge context store under EdgeContextStoreToken (the wrapper opens contexts via run)', () => {
    const client = launchTracked('tok', baseOptions());
    const store = client.getService(EdgeContextStoreToken);
    expect(store).toBeDefined();
    expect(typeof store?.run).toBe('function');
    // stamps the active context for captures within run()
    const seen = store?.run({ contextId: 'req-1' }, () => store.getCurrent()?.contextId);
    expect(seen).toBe('req-1');
  });

  it("hands the launch's onError to the edge context store (a refused setAttribute is told, not thrown: round 20)", () => {
    const errors: unknown[] = [];
    const client = launchTracked('tok', baseOptions({ onError: (e) => errors.push(e) }));
    const store = client.getService(EdgeContextStoreToken);
    store?.run(Object.freeze({ contextId: 'c' }), () => {
      expect(() => store.setAttribute('k', 'v')).not.toThrow();
    });
    expect(errors.filter((e) => e instanceof TypeError)).toHaveLength(1);
  });

  it('wires the edge context store as the core ContextProvider (captures inside run() carry context_id)', async () => {
    const transport = uploadTransport();
    const client = launchTracked('tok', baseOptions({ transport }));
    const store = client.getService(EdgeContextStoreToken);
    // a console log recorded INSIDE a per-request context must be stamped with that context's id in the bundle —
    // proves the store is passed as createClient({contextProvider}), not merely registered under the token.
    store?.run({ contextId: 'req-stamp' }, () => console.log('inside-the-context'));
    await client.logException(new Error('x'));
    await client.flush();
    const put = findPut(transport);
    const files = unzipSync((put?.[1] as HttpRequestOptions).body as Uint8Array);
    const logsFile = Object.keys(files).find((n) => n.includes('log'));
    const logs = strFromU8(files[logsFile as string] as Uint8Array);
    expect(logs).toContain('inside-the-context');
    expect(logs).toContain('req-stamp'); // the active context's id was stamped onto the entry
  });

  it('threads app + runtime identity options into the environment', async () => {
    const transport = uploadTransport();
    const client = launchTracked(
      'tok',
      baseOptions({
        transport,
        appId: 'com.acme.edge',
        appVersion: '2.0.0',
        appBuild: '99',
        runtimeVersion: 'edge-runtime/1.2',
      }),
    );
    await client.logException(new Error('x'));
    await client.flush();
    const env = issueJson(transport).environment;
    expect(env.platform.version).toBe('edge-runtime/1.2');
    expect(env.app).toMatchObject({ package_id: 'com.acme.edge', version: '2.0.0', build: '99' });
  });

  it('accepts an injected clock + logger and a DEFAULT scheduler (none injected)', async () => {
    const logger = { warnOnce: vi.fn() };
    const clock = createSystemClock();
    const storeSpy = vi.spyOn(core, 'createMemoryCaptureStore');
    // no `scheduler` here → exercises the default-scheduler path; clock + logger → their injected branches.
    const client = launchEdge('tok', {
      transport: uploadTransport(),
      captureNetwork: false,
      clock,
      logger,
      carrier: {},
    });
    clients.push(client);
    await client.logException(new Error('x'));
    await client.flush();
    // "accepts" has to mean USES: asserting only that launch returned something passes just as well when
    // both injected seams are dropped on the floor.
    expect(storeSpy.mock.calls[0]?.[0]?.clock).toBe(clock);
    expect(logger.warnOnce).toHaveBeenCalledTimes(1); // the ALS probe misses in node → warned through OUR logger
  });

  it('defaults to the WinterCG fetch transport when none is injected', () => {
    // no transport → exercises the `?? fetchTransport` default. Not invoked (that would hit the network);
    // what is asserted is that a callable transport really got registered under the token, rather than the
    // container holding `undefined` and the first upload failing at runtime.
    const client = launchEdge('tok', { captureNetwork: false, carrier: {} });
    clients.push(client);
    expect(typeof client.getService(core.TransportToken)).toBe('function');
  });

  it('runs contributed service manifests (extension wiring) at launch', () => {
    const carrier = {}; // a fresh carrier so the manifest is isolated to this launch
    const ran = vi.fn();
    contributeServiceManifest(() => ran(), carrier);
    launchTracked('tok', baseOptions({ carrier }));
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('detects a global unhandledrejection (via globalTarget) and uploads a report', async () => {
    const transport = uploadTransport();
    const t = fakeTarget();
    const client = launchTracked('tok', baseOptions({ transport, globalTarget: t.target }));
    expect(t.count('unhandledrejection')).toBe(1); // the detection provider registered (detectCrashes on)
    t.emit('unhandledrejection', { reason: new Error('floating-edge') });
    await client.flush();
    expect(JSON.stringify(issueJson(transport))).toContain('floating-edge');
  });

  describe('flood control of detected errors (limitDetectedReports)', () => {
    const run = async (limitDetectedReports: unknown) => {
      const transport = uploadTransport();
      const t = fakeTarget();
      const client = launchTracked(
        'tok',
        baseOptions({
          transport,
          globalTarget: t.target,
          ...(limitDetectedReports !== undefined
            ? { limitDetectedReports: limitDetectedReports as boolean }
            : {}),
        }),
      );
      for (let i = 0; i < 8; i++) {
        t.emit('unhandledrejection', { reason: 'NS_ERROR_NOT_INITIALIZED' });
      }
      await client.flush();
      return transport.mock.calls.filter(([url]) => String(url).endsWith('/v2/issues')).length;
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
      const transport = uploadTransport();
      const t = fakeTarget();
      const carrier = {};
      const opts = () => baseOptions({ transport, globalTarget: t.target, carrier });
      const burst = async (client: { flush: () => Promise<boolean> }) => {
        for (let i = 0; i < 8; i++) {
          t.emit('unhandledrejection', { reason: 'NS_ERROR_NOT_INITIALIZED' });
        }
        await client.flush();
        return transport.mock.calls.filter(([url]) => String(url).endsWith('/v2/issues')).length;
      };
      expect(await burst(launchTracked('tok', opts()))).toBe(5);
      const next = await relaunch(opts());
      clients.push(next);
      expect(await burst(next)).toBe(10);
    });
  });

  it('does not wire unhandledrejection detection when detectCrashes is false', async () => {
    const transport = uploadTransport();
    const t = fakeTarget();
    launchTracked('tok', baseOptions({ transport, globalTarget: t.target, detectCrashes: false }));
    expect(t.count('unhandledrejection')).toBe(0); // the controllingOption gate kept the provider inert
    t.emit('unhandledrejection', { reason: new Error('ignored') });
    await new Promise((r) => setTimeout(r, 0));
    expect(transport).not.toHaveBeenCalledWith(
      expect.stringContaining('/v2/issues'),
      expect.anything(),
    );
  });

  it('threads a non-default maxRecordingTime + maxDataSize into the capture store (s→ms, MB→bytes)', () => {
    // Spy on createMemoryCaptureStore (call through) to assert the resolved options reach it with the right unit
    // math — otherwise a `*1000` / `*1024*1024` slip, or ignoring the resolved value, would ship undetected.
    const spy = vi.spyOn(core, 'createMemoryCaptureStore');
    const client = launchEdge('tok', {
      transport: uploadTransport(),
      captureNetwork: false,
      scheduler: inertScheduler,
      maxRecordingTime: 30, // non-default seconds
      maxDataSize: 5, // non-default MB
    });
    clients.push(client);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toMatchObject({
      maxRecordingTimeMs: 30_000, // 30 s → ms
      maxDataSizeBytes: 5 * 1024 * 1024, // 5 MB → bytes
    });
  });

  it('is a per-isolate singleton — a repeat launch is ignored (and onError-warned)', () => {
    const onError = vi.fn();
    const first = launchTracked('tok', baseOptions({ onError }));
    const second = launchEdge('tok', baseOptions({ onError }));
    expect(second).toBe(first); // same client
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String((onError.mock.calls[0]?.[0] as Error).message)).toMatch(/more than once/);
  });
});

// ---------------------------------------------------------------------------------------------------
// Supplying AsyncLocalStorage explicitly.
//
// The adversarial review proved on real workerd 1.20260722.1 that `globalThis.AsyncLocalStorage` does NOT
// exist on Cloudflare under ANY compatibility flag — it is reachable only as an export of
// `node:async_hooks`. The probe therefore always misses there, so
// per-request context is permanently degraded to the single-slot fallback and reports carry no
// contextId. The edge tier cannot import `node:async_hooks` itself without breaking the bundle for
// deployments that lack the flag, so the store must be INJECTABLE: the user imports AsyncLocalStorage in
// their own worker (where their compat flags apply) and hands it to launch().
describe('launchEdge — asyncLocalStorage injection', () => {
  it('uses an explicitly supplied store instead of probing the global', async () => {
    const seen: string[] = [];
    // A minimal run()-scoped store standing in for a real AsyncLocalStorage.
    let slot: unknown;
    const injected = {
      getStore: () => slot,
      run: <R>(store: unknown, fn: () => R): R => {
        const prev = slot;
        slot = store;
        seen.push('run');
        try {
          return fn();
        } finally {
          slot = prev;
        }
      },
    };
    const client = launchEdge('token', {
      asyncLocalStorage: injected,
    } as Parameters<typeof launchEdge>[1]);
    // The decisive assertion: running a context goes through OUR store, not the probed global.
    const store = resolveEdgeStore(client);
    expect(store).toBeDefined();
    store?.run({ contextId: 'c1' }, () => {
      expect(store?.getCurrent()?.contextId).toBe('c1');
    });
    expect(seen).toContain('run');
    await client.stop?.();
  });
});

// The partitioned store must actually be WIRED IN.
//
// Earlier changes built the owner key, the partitioned store, the scoped drain and the DO stamping — but nothing
// selected the partitioned store, so the whole chain was inert. This is the switch.
describe('launchEdge — partitionCaptureByTenant', () => {
  it('keeps tenants apart in the capture store when enabled', async () => {
    const client = launchEdge('tok', {
      partitionCaptureByTenant: true,
      carrier: {},
    } as Parameters<typeof launchEdge>[1]);
    const store = client.getService(
      (await import('@bugsee/core')).CaptureStoreToken,
    ) as unknown as {
      add: (r: { type: string; timestamp: number; serialized: string; owner?: string }) => void;
      snapshot: (o?: { owner?: string }) => {
        stream: () => AsyncIterableIterator<{ serialized: string }>;
      };
    };
    store.add({ type: 'log', timestamp: 1, serialized: 'SECRET-A', owner: 'A' });
    store.add({ type: 'log', timestamp: 2, serialized: 'SECRET-B', owner: 'B' });
    const seen: string[] = [];
    for await (const r of store.snapshot({ owner: 'B' }).stream()) seen.push(r.serialized);
    expect(seen).toEqual(['SECRET-B']);
    await client.stop?.();
  });

  it.each([
    ['true'],
    [1],
    [null],
    [0],
    [''],
    [{}],
  ])('an invalid partitionCaptureByTenant %j FAILS ON (partitioned) and is reported', async (value) => {
    const errors: Error[] = [];
    const client = launchEdge('tok', {
      partitionCaptureByTenant: value,
      carrier: {},
      onError: (e: Error) => errors.push(e),
    } as unknown as Parameters<typeof launchEdge>[1]);
    const store = client.getService(
      (await import('@bugsee/core')).CaptureStoreToken,
    ) as unknown as { owners?: () => string[] };
    expect(store.owners).toBeDefined();
    expect(errors.some((e) => e.message.includes('partitionCaptureByTenant'))).toBe(true);
    await client.stop?.();
  });

  // the warning must survive a host sink that throws, and describe ANY value without throwing
  // (JSON.stringify throws on a BigInt and prints `undefined` for a Symbol or a function).
  it.each([
    [10n, '10n'],
    [Symbol('on'), 'Symbol(on)'],
    [function enable() {}, 'function enable'],
    ['yes', '"yes"'],
    [3, '3'],
  ])('an invalid value %s is described safely and a rethrowing onError cannot break launch', async (value, text) => {
    const seen: Error[] = [];
    const onError = (e: Error): never => {
      seen.push(e);
      throw new Error('the host sink rethrows');
    };
    let client: ReturnType<typeof launchEdge> | undefined;
    expect(() => {
      client = launchEdge('tok', {
        partitionCaptureByTenant: value,
        carrier: {},
        onError,
      } as unknown as Parameters<typeof launchEdge>[1]);
    }).not.toThrow();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.message).toContain(`got ${text}`);
    expect(seen[0]?.message).toContain('tenant partitioning stays ON');
    await client?.stop?.();
  });

  it('a rethrowing onError cannot break launch when an explicit captureStore overrides partitioning', async () => {
    const inert = {
      add: () => {},
      tick: () => {},
      clear: () => {},
      snapshot: () => ({
        stream: async function* () {},
        drainAll: async () => new Map(),
        release: () => {},
      }),
    };
    const onError = vi.fn((_e: Error) => {
      throw new Error('the host sink rethrows');
    });
    let client: ReturnType<typeof launchEdge> | undefined;
    expect(() => {
      client = launchEdge('tok', {
        partitionCaptureByTenant: true,
        captureStore: inert as never,
        carrier: {},
        onError,
      } as unknown as Parameters<typeof launchEdge>[1]);
    }).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toContain('per-tenant isolation is NOT active');
    await client?.stop?.();
  });

  it.each([[undefined], [false]])('%j is OFF and reports nothing', async (value) => {
    const errors: Error[] = [];
    const client = launchEdge('tok', {
      partitionCaptureByTenant: value,
      carrier: {},
      onError: (e: Error) => errors.push(e),
    } as unknown as Parameters<typeof launchEdge>[1]);
    const store = client.getService(
      (await import('@bugsee/core')).CaptureStoreToken,
    ) as unknown as { owners?: () => string[] };
    expect(store.owners).toBeUndefined();
    expect(errors.some((e) => e.message.includes('partitionCaptureByTenant'))).toBe(false);
    await client.stop?.();
  });

  it('uses the plain single-tenant store by default (unchanged for Vercel Edge)', async () => {
    const client = launchEdge('tok', { carrier: {} } as Parameters<typeof launchEdge>[1]);
    const store = client.getService(
      (await import('@bugsee/core')).CaptureStoreToken,
    ) as unknown as { owners?: () => string[] };
    expect(store.owners).toBeUndefined(); // not a PartitionedCaptureStore
    await client.stop?.();
  });
});

// Fixes for the adversarial review of this session's changes.
describe('launchEdge — tenant partitioning bounds + diagnostics', () => {
  it('divides the byte budget across partitions instead of replicating it', async () => {
    // giving each partition the full maxDataSize put 9 x 10 MB against a 128 MB isolate
    // (measured 116 MB heap). The total must stay within maxDataSize however many tenants appear.
    const sizes: Array<number | undefined> = [];
    const core = await import('@bugsee/core');
    const spy = vi.spyOn(core, 'createMemoryCaptureStore').mockImplementation((o) => {
      sizes.push(o?.maxDataSizeBytes);
      return {
        add: () => {},
        tick: () => {},
        clear: () => {},
        snapshot: () => ({
          stream: async function* () {},
          drainAll: async () => new Map(),
          release: () => {},
        }),
      };
    });
    launchTracked('tok', baseOptions({ partitionCaptureByTenant: true, maxTenantPartitions: 3 }));
    // Force partitions to be created.
    const store = clients.at(-1)?.getService(core.CaptureStoreToken) as unknown as {
      add: (r: unknown) => void;
    };
    store.add({ type: 'log', timestamp: 1, serialized: 'x', owner: 'a' });
    store.add({ type: 'log', timestamp: 1, serialized: 'y', owner: 'b' });
    const perPartition = sizes.filter((n): n is number => n !== undefined);
    expect(perPartition.length).toBeGreaterThan(0);
    // 10 MB default / (3 + 1) partitions.
    const expected = Math.floor((10 * 1024 * 1024) / 4);
    for (const size of perPartition) expect(size).toBe(expected);
    // And the total across the maximum number of rings stays within the configured budget.
    expect(expected * 4).toBeLessThanOrEqual(10 * 1024 * 1024);
    spy.mockRestore();
  });

  it('reports through onError when an explicit captureStore silently disables isolation', () => {
    // the override wins over the switch, reinstating the cross-tenant leak with no diagnostic.
    const errors: unknown[] = [];
    const inert = {
      add: () => {},
      tick: () => {},
      clear: () => {},
      snapshot: () => ({
        stream: async function* () {},
        drainAll: async () => new Map(),
        release: () => {},
      }),
    };
    launchTracked(
      'tok',
      baseOptions({
        partitionCaptureByTenant: true,
        captureStore: inert as never,
        onError: (e) => errors.push(e),
      }),
    );
    // The whole message, not a fragment: a diagnostic is only useful if it names the OPTION that was
    // ignored, the CONSEQUENCE, and what to do instead — each of those lives in a different line of the
    // string, and asserting one of them leaves the rest free to be deleted.
    const message = String(errors[0]);
    expect(message).toContain('partitionCaptureByTenant was requested');
    expect(message).toContain('an explicit captureStore was supplied');
    expect(message).toContain('per-tenant isolation is NOT active');
    expect(message).toContain("upload another tenant's capture");
    expect(message).toContain('Omit captureStore, or partition it yourself');
  });
});

describe('launchEdge — reused non-partitioned client diagnostic', () => {
  it('names the isolation loss when a partitioning launch reuses a non-partitioned client', () => {
    // `launchEdge(token)` runs first (it is re-exported by @bugsee/cloudflare),
    // then a Durable Object's lazy launcher reuses that carrier client — which does not partition. The
    // only signal was the generic "called more than once", which does not mention the leak.
    const carrier = {};
    const errors: unknown[] = [];
    launchTracked('tok', baseOptions({ carrier })); // first: NOT partitioned
    launchTracked(
      'tok',
      baseOptions({ carrier, partitionCaptureByTenant: true, onError: (e) => errors.push(e) }),
    );
    const message = errors.map(String).join('\n');
    expect(message).toContain('per-tenant isolation');
    expect(message).toContain('created a NON-partitioned client, which is reused');
    expect(message).toContain("another tenant's capture");
    // …and the remedy, which is the only part the reader can act on.
    expect(message).toContain('Launch via @bugsee/cloudflare first');
    expect(message).toContain('or do not call launchEdge directly');
  });

  // an INVALID value asks for partitioning too (it fails ON), so the reuse warning must fire for it as well.
  it.each([
    ['true'],
    [1],
    [null],
  ])('also names the loss when the repeat launch passes %j', (value) => {
    const carrier = {};
    const errors: unknown[] = [];
    launchTracked('tok', baseOptions({ carrier }));
    launchTracked(
      'tok',
      baseOptions({
        carrier,
        partitionCaptureByTenant: value as never,
        onError: (e) => errors.push(e),
      }),
    );
    expect(errors.map(String).join('\n')).toContain('per-tenant isolation');
  });

  it('stays quiet when the reused client DOES partition', () => {
    const carrier = {};
    const errors: unknown[] = [];
    launchTracked('tok', baseOptions({ carrier, partitionCaptureByTenant: true }));
    launchTracked(
      'tok',
      baseOptions({ carrier, partitionCaptureByTenant: true, onError: (e) => errors.push(e) }),
    );
    expect(errors.map(String).join('\n')).not.toContain('per-tenant isolation');
  });
});

describe('launchEdge — the partition bound and the budget divisor cannot disagree', () => {
  // The store coerced maxPartitions but launchEdge's divisor used the RAW
  // value, so `0` restored a full budget per partition (the 90 MB blow-up) and `NaN` produced a NaN budget
  // that disabled the byte cap outright. Both now route through the one exported coercion.
  const budgetsFor = async (maxTenantPartitions: unknown): Promise<number[]> => {
    const sizes: number[] = [];
    const core = await import('@bugsee/core');
    const spy = vi.spyOn(core, 'createMemoryCaptureStore').mockImplementation((o) => {
      if (o?.maxDataSizeBytes !== undefined) sizes.push(o.maxDataSizeBytes);
      return {
        add: () => {},
        tick: () => {},
        clear: () => {},
        snapshot: () => ({
          stream: async function* () {},
          drainAll: async () => new Map(),
          release: () => {},
        }),
      };
    });
    launchTracked(
      'tok',
      baseOptions({
        partitionCaptureByTenant: true,
        maxTenantPartitions: maxTenantPartitions as number,
      }),
    );
    const store = clients.at(-1)?.getService(core.CaptureStoreToken) as unknown as {
      add: (r: unknown) => void;
    };
    store.add({ type: 'log', timestamp: 1, serialized: 'x', owner: 'a' });
    spy.mockRestore();
    return sizes;
  };

  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2.7, 'eight']) {
    it(`derives a finite, bounded per-partition budget for ${String(bad)}`, async () => {
      const sizes = await budgetsFor(bad);
      expect(sizes.length).toBeGreaterThan(0);
      for (const size of sizes) {
        expect(Number.isFinite(size)).toBe(true);
        expect(size).toBeGreaterThan(0);
        // Never the whole budget: that is the blow-up the division exists to prevent.
        expect(size).toBeLessThan(10 * 1024 * 1024);
      }
    });
  }
});

describe('launchEdge — the reuse diagnostic never breaks launch()', () => {
  it('survives an already-launched client whose getService throws', () => {
    // Launch a REAL client onto the carrier first, so getCarrierClient actually returns something and the
    // diagnostic path is genuinely entered — then make its getService hostile. An earlier version of this
    // test used a hand-built carrier shape that getCarrierClient never resolved, so it passed while
    // exercising nothing.
    const carrier = {};
    const first = launchTracked('tok', baseOptions({ carrier }));
    (first as unknown as { getService: () => unknown }).getService = () => {
      throw new Error('hostile');
    };
    const errors: unknown[] = [];
    expect(() =>
      launchEdge(
        'tok',
        baseOptions({ carrier, partitionCaptureByTenant: true, onError: (e) => errors.push(e) }),
      ),
    ).not.toThrow();
    // And it still warns — a store it cannot inspect is treated as "not partitioning", the safe direction.
    expect(errors.map(String).join('\n')).toContain('per-tenant isolation');
  });
});

// ---------------------------------------------------------------------------------------------------
// The collector coordinates: WHERE the SDK uploads and WHO it says it is.
//
// `endpoint`, `appToken` and `sdkVersion` are read once at launch and handed to `createBugseeApi`; nothing
// downstream re-derives them. Nothing asserted them either, so `?? DEFAULT` degrading to a constant, or the
// options object never reaching the API factory, was invisible: the SDK would keep working in tests while
// uploading a real deployment's incidents to the wrong host under the wrong identity.
describe('launchEdge — collector endpoint + SDK identity', () => {
  const controlPlaneUrls = (transport: ReturnType<typeof uploadTransport>): string[] =>
    transport.mock.calls
      .map(([url]) => url)
      .filter((url) => new URL(url).origin !== 'https://s3.test');

  const headersOf = (transport: ReturnType<typeof uploadTransport>, path: string) =>
    (
      transport.mock.calls.find(([url]) => url.endsWith(path))?.[1] as
        | HttpRequestOptions
        | undefined
    )?.headers;

  const upload = async (options: Partial<BugseeEdgeLaunchOptions>, token = 'tok') => {
    const transport = uploadTransport();
    const client = launchTracked(token, baseOptions({ transport, ...options }));
    await client.logException(new Error('x'));
    await client.flush();
    return transport;
  };

  it('reportDefaultBugPriority applies to client.upload() at the edge too', async () => {
    const transport = uploadTransport();
    const client = launchTracked(
      'tok',
      baseOptions({ transport, reportDefaultBugPriority: 'critical' }),
    );
    await client.upload({ summary: 'bug' });
    await client.flush();
    expect((issueJson(transport) as unknown as { severity: number }).severity).toBe(4);
  });

  it('posts to https://api.bugsee.com by default', async () => {
    const transport = await upload({});
    expect(controlPlaneUrls(transport).length).toBeGreaterThan(0);
    for (const url of controlPlaneUrls(transport)) {
      expect(new URL(url).origin).toBe('https://api.bugsee.com');
    }
    expect(controlPlaneUrls(transport)).toContain('https://api.bugsee.com/v2/sessions');
  });

  it('posts to an overridden endpoint — and NOT to the default', async () => {
    const transport = await upload({ endpoint: 'https://collector.acme.test' });
    expect(controlPlaneUrls(transport)).toContain('https://collector.acme.test/v2/sessions');
    for (const url of controlPlaneUrls(transport)) {
      expect(new URL(url).origin).not.toBe('https://api.bugsee.com');
    }
  });

  it('authenticates with the app token passed to launch()', async () => {
    const transport = await upload({}, 'app-token-abc');
    expect(headersOf(transport, '/v2/sessions')?.['x-app-token']).toBe('app-token-abc');
  });

  it('identifies itself with the default SDK version, and with an override when given', async () => {
    const byDefault = await upload({});
    // The DECLARED package version, not a literal: the collector enforces a minimum SDK version, so a
    // hand-maintained copy here can (and did) drift below it without any test noticing.
    expect(headersOf(byDefault, '/v2/sessions')?.['user-agent']).toBe(`BugseeJS/${packageVersion}`);
    const overridden = await upload({ sdkVersion: '4.5.6', carrier: {} });
    expect(headersOf(overridden, '/v2/sessions')?.['user-agent']).toBe('BugseeJS/4.5.6');
    // …and the same version reaches the environment envelope, not just the header.
    expect(
      (issueJson(overridden).environment as unknown as { sdk: { version: string } }).sdk.version,
    ).toBe('4.5.6');
  });
});

// stop() must release the per-isolate carrier slot.
//
// The slot is what makes launch() a singleton, so a stop() that does not clear it leaves the isolate
// permanently holding a STOPPED client: every later launch() is ignored and returns the dead one, and the
// SDK is silently off for the rest of the isolate's life.
describe('launchEdge — stop() releases the isolate slot', () => {
  it('lets a later launch() start a FRESH client', async () => {
    const carrier = {};
    const onError = vi.fn();
    const first = launchEdge('tok', baseOptions({ carrier, onError }));
    await first.stop();
    const second = launchEdge('tok', baseOptions({ carrier, onError }));
    clients.push(second);
    expect(second).not.toBe(first); // a genuinely new client, not the stopped one handed back
    expect(onError).not.toHaveBeenCalled(); // and no "called more than once" — the slot was free
  });

  it('delegates to the underlying client.stop and reports its result', async () => {
    const client = launchEdge('tok', baseOptions({ carrier: {} }));
    await expect(client.stop()).resolves.toBe(true); // the core stop's value, not `undefined`
  });
});

// The diagnostics must never become the failure they are reporting.
//
// Every one of these warnings goes through `options.onError?.(…)`, and `onError` is an OPTIONAL launch
// option. Dropping the optional call turns each diagnostic into a TypeError thrown out of launch() — the
// SDK crashing the host application at startup, precisely on the paths that exist to warn about a
// misconfiguration.
describe('launchEdge — the diagnostics are safe without an onError sink', () => {
  it('a repeat launch without onError returns the first client instead of throwing', () => {
    const carrier = {};
    const first = launchTracked('tok', baseOptions({ carrier }));
    let second: ReturnType<typeof launchEdge> | undefined;
    expect(() => {
      second = launchEdge('tok', baseOptions({ carrier }));
    }).not.toThrow();
    expect(second).toBe(first);
  });

  it('the reused-non-partitioned-client warning without onError does not throw', () => {
    const carrier = {};
    launchTracked('tok', baseOptions({ carrier })); // first: NOT partitioned
    expect(() =>
      launchEdge('tok', baseOptions({ carrier, partitionCaptureByTenant: true })),
    ).not.toThrow();
  });

  it('the explicit-captureStore warning without onError does not throw', () => {
    const inert = {
      add: () => {},
      tick: () => {},
      clear: () => {},
      snapshot: () => ({
        stream: async function* () {},
        drainAll: async () => new Map(),
        release: () => {},
      }),
    };
    expect(() =>
      launchTracked(
        'tok',
        baseOptions({ partitionCaptureByTenant: true, captureStore: inert as never }),
      ),
    ).not.toThrow();
  });
});

// The explicit-captureStore warning fires on the CONJUNCTION, not on either half.
describe('launchEdge — the captureStore diagnostic is not over-eager', () => {
  const inertStore = () => ({
    add: () => {},
    tick: () => {},
    clear: () => {},
    snapshot: () => ({
      stream: async function* () {},
      drainAll: async () => new Map(),
      release: () => {},
    }),
  });

  it('stays quiet for an explicit captureStore when partitioning was NOT requested', () => {
    const errors: unknown[] = [];
    launchTracked(
      'tok',
      baseOptions({ captureStore: inertStore() as never, onError: (e) => errors.push(e) }),
    );
    // Supplying your own store is a supported, ordinary thing to do — warning about it every time would
    // train users to ignore the one message that reports a real cross-tenant leak.
    expect(errors.map(String).join('\n')).not.toContain('captureStore');
  });

  it('stays quiet for partitioning WITHOUT an explicit captureStore (the store we built does isolate)', () => {
    const errors: unknown[] = [];
    launchTracked(
      'tok',
      baseOptions({ partitionCaptureByTenant: true, onError: (e) => errors.push(e) }),
    );
    expect(errors.map(String).join('\n')).not.toContain('captureStore');
  });
});

// The injectable seams must actually be INJECTED.
//
// `clock`, `scheduler`, `onError` and `logger` are conditionally spread into the objects they configure. A
// spread that never fires leaves the SDK silently running on the real system clock, real global timers and
// no error sink — indistinguishable from a correct launch in any test that merely passes the option in and
// checks that launch() returned something. Each assertion below reads the value back out at its destination.
describe('launchEdge — injected seams reach their destination', () => {
  it('hands the injected clock to BOTH the capture store and the client', async () => {
    const clock = createSystemClock();
    const storeSpy = vi.spyOn(core, 'createMemoryCaptureStore');
    const clientSpy = vi.spyOn(core, 'createClient');
    launchTracked('tok', baseOptions({ clock }));
    expect(storeSpy.mock.calls[0]?.[0]?.clock).toBe(clock);
    expect(clientSpy.mock.calls[0]?.[0]?.clock).toBe(clock);
  });

  it('hands the injected scheduler and onError sink to the client', () => {
    const onError = vi.fn();
    const clientSpy = vi.spyOn(core, 'createClient');
    launchTracked('tok', baseOptions({ scheduler: inertScheduler, onError }));
    expect(clientSpy.mock.calls[0]?.[0]?.scheduler).toBe(inertScheduler);
    // the launch's onError, guarded once at launch: a different function that forwards to the application's
    expect(clientSpy.mock.calls[0]?.[0]?.onError).not.toBe(onError);
    const guardProbe = new Error('probe');
    (clientSpy.mock.calls[0]?.[0]?.onError as (error: unknown) => void)(guardProbe);
    expect(onError).toHaveBeenLastCalledWith(guardProbe);
  });

  it('omits the seams entirely when they are not supplied (core keeps its own defaults)', () => {
    const clientSpy = vi.spyOn(core, 'createClient');
    // No clock / scheduler / onError. Passing the keys as present-but-undefined would be a different
    // contract for anything that checks `in` — and `false ?` (never spreading) would be indistinguishable
    // from the injected case without the assertions above.
    clients.push(
      launchEdge('tok', { transport: uploadTransport(), captureNetwork: false, carrier: {} }),
    );
    const args = clientSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect('clock' in args).toBe(false);
    // The scheduler is always present on edge: the global-scope-safe default (issue #249).
    expect('scheduler' in args).toBe(true);
    expect('onError' in args).toBe(false);
  });

  it('hands onError to the PARTITIONED store so a partition failure is reported, not swallowed', () => {
    const onError = vi.fn();
    const spy = vi.spyOn(core, 'createPartitionedCaptureStore');
    launchTracked('tok', baseOptions({ partitionCaptureByTenant: true, onError }));
    expect(spy).toHaveBeenCalledTimes(1);
    // the launch's onError, guarded once at launch: a different function that forwards to the application's
    expect(spy.mock.calls[0]?.[0]?.onError).not.toBe(onError);
    const guardProbe = new Error('probe');
    (spy.mock.calls[0]?.[0]?.onError as (error: unknown) => void)(guardProbe);
    expect(onError).toHaveBeenLastCalledWith(guardProbe);
  });

  it('warns THROUGH the injected logger when AsyncLocalStorage cannot be probed', () => {
    // node has no `globalThis.AsyncLocalStorage`, so this is the degraded path — the same one every
    // Cloudflare deployment without `nodejs_compat` takes. If the logger never reaches the context store,
    // that degradation is completely silent and reports simply arrive with no contextId.
    const logger = { warnOnce: vi.fn() };
    launchTracked('tok', baseOptions({ logger }));
    expect(logger.warnOnce).toHaveBeenCalledTimes(1);
    const message = String(logger.warnOnce.mock.calls[0]?.[0]);
    // The message has to be actionable: what broke, what it costs, and the exact fix.
    expect(message).toContain('AsyncLocalStorage unavailable');
    expect(message).toContain('per-request context isolation');
    expect(message).toContain('asyncLocalStorage: new AsyncLocalStorage()');
    expect(message).toContain('node:async_hooks');
    expect(message).toContain('nodejs_compat');
    // The correction that took a real workerd investigation to establish — losing it sends the
    // reader back to probing a global that will never be there.
    expect(message).toContain('NOT exist on workerd under any flag');
  });

  it('does NOT warn when a store was supplied explicitly', () => {
    const logger = { warnOnce: vi.fn() };
    let slot: unknown;
    launchTracked(
      'tok',
      baseOptions({
        logger,
        asyncLocalStorage: {
          getStore: () => slot as never,
          run: <R>(store: unknown, fn: () => R): R => {
            const prev = slot;
            slot = store;
            try {
              return fn();
            } finally {
              slot = prev;
            }
          },
        },
      }),
    );
    expect(logger.warnOnce).not.toHaveBeenCalled();
  });
});

// Network capture configuration.
describe('launchEdge — network capture wiring', () => {
  it('captures bodies by default, on the launch carrier, at the documented size limit', async () => {
    const capture = await import('@bugsee/capture');
    const spy = vi.spyOn(capture, 'installNetworkCapture');
    const carrier = {};
    launchTracked('tok', baseOptions({ carrier, captureNetwork: true }));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toEqual({
      carrier,
      captureBodies: true, // default ON — turning it off by default silently drops payload capture
      maxBodyBytes: 20480,
    });
  });

  it('threads captureNetworkBodies:false and a custom maxNetworkBodySize through', async () => {
    const capture = await import('@bugsee/capture');
    const spy = vi.spyOn(capture, 'installNetworkCapture');
    launchTracked(
      'tok',
      baseOptions({
        captureNetwork: true,
        captureNetworkBodies: false,
        maxNetworkBodySize: 4096,
      }),
    );
    expect(spy.mock.calls[0]?.[0]).toMatchObject({ captureBodies: false, maxBodyBytes: 4096 });
  });

  it('REUSES a console interceptor already on the carrier rather than patching console twice', async () => {
    const capture = await import('@bugsee/capture');
    const carrier = {};
    const existing = capture.createConsoleInterceptor();
    getOrCreateInterceptor('console', () => existing, carrier);
    launchTracked('tok', baseOptions({ carrier }));
    // If launch had registered its interceptor under a DIFFERENT key, the 'console' slot would still hold
    // only ours — and a second copy of the console patch would be live. Probing a fresh key proves launch
    // did not create a slot of its own.
    const probe = capture.createConsoleInterceptor();
    expect(getOrCreateInterceptor('', () => probe, carrier)).toBe(probe);
    expect(getOrCreateInterceptor('console', () => probe, carrier)).toBe(existing);
  });
});

describe('EdgeContextStoreToken', () => {
  it('has a distinct, non-empty name — the container is keyed BY NAME', () => {
    // `serviceToken(name)` is just `{ name }`, and ServiceContainer stores/looks services up by that
    // string. An empty or duplicated name makes two unrelated contracts resolve to each other's service.
    expect(EdgeContextStoreToken.name).not.toBe('');
    expect(EdgeContextStoreToken.name).not.toBe(core.TransportToken.name);
    expect(EdgeContextStoreToken.name).not.toBe(core.CaptureStoreToken.name);
  });
});

describe('app identity resolution', () => {
  // `processStub`, when given, replaces `globalThis.process` for the SYNCHRONOUS launch only (the app
  // identity is resolved there) and is undone before any await. Vitest's withSafeTimers schedules
  // `nextTick(() => { globalThis.process.nextTick = ... })` after every console/RPC send, so a tick landing
  // while `process` is undefined throws "Cannot set properties of undefined (setting 'nextTick')".
  const reportedApp = async (
    over: Partial<BugseeEdgeLaunchOptions> = {},
    processStub?: { value: unknown },
  ) => {
    const transport = uploadTransport();
    let client: ReturnType<typeof launchTracked>;
    if (processStub !== undefined) {
      vi.stubGlobal('process', processStub.value);
    }
    try {
      client = launchTracked('tok', baseOptions({ transport, carrier: {}, ...over }));
    } finally {
      if (processStub !== undefined) {
        vi.unstubAllGlobals();
      }
    }
    await client.logException(new Error('x'));
    await client.flush();
    return issueJson(transport).environment.app;
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('uses the build-time constants and does not warn', async () => {
    vi.stubGlobal('__BUGSEE_APP_VERSION__', '4.5.6');
    vi.stubGlobal('__BUGSEE_APP_BUILD__', '777');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await reportedApp()).toMatchObject({ version: '4.5.6', build: '777' });
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('app version'))).toEqual([]);
  });

  it('lets explicit options win over the build-time constants', async () => {
    vi.stubGlobal('__BUGSEE_APP_VERSION__', '4.5.6');
    vi.stubGlobal('__BUGSEE_APP_BUILD__', '777');
    expect(await reportedApp({ appVersion: '1.0.0', appBuild: '5' })).toMatchObject({
      version: '1.0.0',
      build: '5',
    });
  });

  it('reads the version and build from the `bindings` option (Cloudflare env + version metadata)', async () => {
    vi.stubEnv('BUGSEE_APP_VERSION', '');
    vi.stubEnv('BUGSEE_APP_BUILD', '');
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', '');
    expect(
      await reportedApp({
        bindings: { BUGSEE_APP_VERSION: '8.1.0', CF_VERSION_METADATA: { id: 'ver-1', tag: 'x' } },
      }),
    ).toMatchObject({ version: '8.1.0', build: 'ver-1' });
  });

  it('takes the build from VERCEL_GIT_COMMIT_SHA when nothing else supplies it', async () => {
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', 'abc123');
    vi.stubGlobal('__BUGSEE_APP_VERSION__', '4.5.6');
    expect(await reportedApp()).toMatchObject({ version: '4.5.6', build: 'abc123' });
  });

  it('prefers the build-time build over VERCEL_GIT_COMMIT_SHA', async () => {
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', 'abc123');
    vi.stubGlobal('__BUGSEE_APP_BUILD__', '777');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await reportedApp()).toMatchObject({ build: '777' });
  });

  it('reads BUGSEE_APP_VERSION and BUGSEE_APP_BUILD from the environment, below the constants', async () => {
    vi.stubEnv('BUGSEE_APP_VERSION', '7.0.0');
    vi.stubEnv('BUGSEE_APP_BUILD', '88');
    expect(await reportedApp()).toMatchObject({ version: '7.0.0', build: '88' });
    vi.stubGlobal('__BUGSEE_APP_VERSION__', '4.5.6');
    vi.stubGlobal('__BUGSEE_APP_BUILD__', '777');
    expect(await reportedApp()).toMatchObject({ version: '4.5.6', build: '777' });
  });

  it('prefers BUGSEE_APP_BUILD over the Vercel commit, and skips blank values', async () => {
    vi.stubEnv('BUGSEE_APP_VERSION', '  ');
    vi.stubEnv('BUGSEE_APP_BUILD', '');
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', 'abc123');
    vi.stubGlobal('__BUGSEE_APP_VERSION__', '4.5.6');
    expect(await reportedApp()).toMatchObject({ version: '4.5.6', build: 'abc123' });
    vi.stubEnv('BUGSEE_APP_BUILD', '99');
    expect(await reportedApp()).toMatchObject({ build: '99' });
  });

  it('copes with a process whose env throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const throwingEnv = {
      get env(): never {
        throw new Error('no env');
      },
    };
    expect(await reportedApp({}, { value: throwingEnv })).toMatchObject({
      version: '0.0.0',
      build: '0',
    });
  });

  it('copes with a runtime that has no process', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await reportedApp({}, { value: undefined })).toMatchObject({
      version: '0.0.0',
      build: '0',
    });
  });

  it('warns exactly once when no version can be found, and falls back to the defaults', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    warn.mockClear(); // a spy that outlived an earlier test would still hold that test's calls
    launchTracked('tok', baseOptions({ carrier: {} }));
    // Checked straight after launch: the warning is a launch-time event, so later async work cannot add to it.
    const appWarnings = warn.mock.calls.filter((c) => String(c[0]).includes('app version'));
    expect(appWarnings).toHaveLength(1);
    const text = String(appWarnings[0]?.[0]);
    expect(text).toContain('appVersion');
    expect(text).toContain('Vite or webpack plugin');
    expect(text).toContain('BUGSEE_APP_VERSION');
    expect(text).not.toContain('bugsee:app-version');
    expect(await reportedApp()).toMatchObject({ version: '0.0.0', build: '0' });
  });
});

// Issue #249: workerd refuses timers/random in GLOBAL scope, and the Nuxt/SvelteKit/Astro adapters launch at
// module scope. The launch must not touch either; the tick starts once the isolate runs request code.
describe('launchEdge — global scope (issue #249)', () => {
  it('does not throw when the global timers refuse (workerd global scope); the tick starts on the first capture write after', () => {
    let refuse = true;
    const started: number[] = [];
    vi.stubGlobal('setInterval', (_cb: () => void, ms: number) => {
      if (refuse) throw new Error('Disallowed operation called within global scope.');
      started.push(ms);
      return 1;
    });
    vi.stubGlobal('clearInterval', () => {});
    const onError = vi.fn();
    let client: ReturnType<typeof launchEdge> | undefined;
    expect(() => {
      client = launchEdge('tok', { transport: uploadTransport(), onError, carrier: {} });
    }).not.toThrow();
    clients.push(client as ReturnType<typeof launchEdge>);
    expect(onError).not.toHaveBeenCalled();
    expect(started).toEqual([]);
    console.log('module-scope log'); // a capture write while timers are still refused: stays held
    expect(started).toEqual([]);
    refuse = false;
    console.log('first request-time log');
    expect(started).toHaveLength(1);
    console.log('second request-time log');
    expect(started).toHaveLength(1); // started once only
  });

  it('re-arms a tick that workerd cancelled with its request, on the next capture write (#302)', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(10_000);
      const started: number[] = [];
      const cleared: unknown[] = [];
      vi.stubGlobal('setInterval', () => {
        started.push(Date.now());
        return started.length;
      });
      vi.stubGlobal('clearInterval', (handle: unknown) => void cleared.push(handle));
      clients.push(launchEdge('tok', { transport: uploadTransport(), carrier: {} }));
      expect(started).toHaveLength(1);
      console.log('same request');
      expect(started).toHaveLength(1);
      vi.setSystemTime(10_000 + 2 * 1000); // the tick never fired: the first request is long over
      console.log('next request');
      expect(cleared).toEqual([1]);
      expect(started).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a non-global-scope timer failure through onError instead of swallowing it (#303)', () => {
    const failure = new Error('timers broken');
    vi.stubGlobal('setInterval', () => {
      throw failure;
    });
    vi.stubGlobal('clearInterval', () => {});
    const onError = vi.fn();
    let client: ReturnType<typeof launchEdge> | undefined;
    expect(() => {
      client = launchEdge('tok', { transport: uploadTransport(), onError, carrier: {} });
    }).not.toThrow();
    clients.push(client as ReturnType<typeof launchEdge>);
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
  });

  it('draws no random value at launch (crypto.randomUUID is the global-scope-forbidden call)', () => {
    const randomUUID = vi.fn(() => '11111111-2222-3333-4444-555555555555');
    vi.stubGlobal('crypto', { randomUUID });
    clients.push(
      launchEdge('tok', { transport: uploadTransport(), scheduler: inertScheduler, carrier: {} }),
    );
    expect(randomUUID).not.toHaveBeenCalled();
  });

  it('an explicitly injected scheduler is used as given, and its store is not wrapped', () => {
    const setInterval = vi.fn(() => 7);
    const store = core.createMemoryCaptureStore({});
    const clientSpy = vi.spyOn(core, 'createClient');
    clients.push(
      launchEdge('tok', {
        transport: uploadTransport(),
        scheduler: { setInterval, clearInterval: () => {} },
        captureStore: store,
        carrier: {},
      }),
    );
    expect(setInterval).toHaveBeenCalledTimes(1);
    expect(clientSpy.mock.calls[0]?.[0]?.captureStore).toBe(store);
  });
});

describe('launchEdge — rejection origins (captureRejectionOrigins)', () => {
  // The shared baseOptions turn the hook OFF (a unit test must not patch the real Promise); this block is about it, so it turns it on.
  const rejectionOptions = (over: Parameters<typeof baseOptions>[0] = {}) =>
    baseOptions({ captureRejectionOrigins: true, ...over });
  const isolate = () => {
    const t = fakeTarget();
    return { t, global: Object.assign(t.target, { Promise, Error }) };
  };
  const crashOf = (transport: ReturnType<typeof uploadTransport>) => {
    const files = unzipSync((findPut(transport)?.[1] as HttpRequestOptions).body as Uint8Array);
    return JSON.parse(strFromU8(files['crash.json'] as Uint8Array)) as {
      exception: { frames: { trace: string; origin?: string }[] };
    };
  };

  it('wraps the isolate Promise by default and restores it on stop', async () => {
    const { global } = isolate();
    const client = launchTracked('tok', rejectionOptions({ globalTarget: global }));
    expect(global.Promise).not.toBe(Promise);
    await client.stop();
    expect(global.Promise).toBe(Promise);
  });

  it("registers the hook's own frames: a TypeError it raises for a non-callable executor is not the user's there", async () => {
    const { global } = isolate();
    const client = launchTracked('tok', rejectionOptions({ globalTarget: global }));
    const caught = await new global.Promise(class NotCallable {} as unknown as () => void).catch(
      (e: unknown) => e,
    );
    const frames = parseV8Stack(String((caught as Error).stack));
    const hook = frames.filter((f) => f.function === 'instrumented');
    expect(hook.length).toBeGreaterThan(0);
    expect(hook.every((f) => !isUserFrame(f))).toBe(true);
    await client.stop();
  });

  it('leaves the Promise untouched when captureRejectionOrigins is false', () => {
    const { global } = isolate();
    launchTracked(
      'tok',
      rejectionOptions({ globalTarget: global, captureRejectionOrigins: false }),
    );
    expect(global.Promise).toBe(Promise);
  });

  it('restores the Promise on stop even when detection is off', async () => {
    const { global } = isolate();
    const client = launchTracked(
      'tok',
      rejectionOptions({ globalTarget: global, detectCrashes: false }),
    );
    await client.stop();
    expect(global.Promise).toBe(Promise);
  });

  it('reports an unhandled string rejection at the call that rejected it', async () => {
    const { t, global } = isolate();
    const transport = uploadTransport();
    const client = launchTracked('tok', rejectionOptions({ transport, globalTarget: global }));
    function chargeCard(): Promise<never> {
      return global.Promise.reject('card declined');
    }
    const promise = chargeCard();
    promise.catch(() => undefined);
    t.emit('unhandledrejection', { reason: 'card declined', promise });
    await client.flush();
    const crash = crashOf(transport);
    expect(crash.exception.frames[0]?.origin).toBe('call');
    expect(crash.exception.frames.some((f) => f.trace.includes('chargeCard'))).toBe(true);
    expect(issueJson(transport).description ?? '').toContain('Rejected at:');
    expect(issueJson(transport).description ?? '').not.toContain('cannot be named');
  });

  it('finds the origin through the promise when the reason was re-wrapped', async () => {
    const { t, global } = isolate();
    const transport = uploadTransport();
    const client = launchTracked('tok', rejectionOptions({ transport, globalTarget: global }));
    function syncUsers(): Promise<never> {
      return new global.Promise((_resolve, reject) => reject({ code: 'E_SYNC' }));
    }
    const promise = syncUsers();
    promise.catch(() => undefined);
    t.emit('unhandledrejection', { reason: { rewrapped: true }, promise });
    await client.flush();
    expect(crashOf(transport).exception.frames.some((f) => f.trace.includes('syncUsers'))).toBe(
      true,
    );
  });

  it('says nothing about a call site when none was recorded, and tolerates an event with no reason', async () => {
    const { t, global } = isolate();
    const transport = uploadTransport();
    const client = launchTracked('tok', rejectionOptions({ transport, globalTarget: global }));
    t.emit('unhandledrejection', { reason: 'never went through the hook' });
    t.emit('unhandledrejection', undefined);
    await client.flush();
    expect(issueJson(transport).description ?? '').not.toContain('Rejected at:');
    expect(issueJson(transport).description ?? '').toContain('cannot be named');
  });

  it('logException of a header-only rejected Error carries its call site', async () => {
    const { global } = isolate();
    const transport = uploadTransport();
    const client = launchTracked('tok', rejectionOptions({ transport, globalTarget: global }));
    const headerOnly = { name: 'Error', message: 'header only', stack: 'Error: header only' };
    function queuedJob(): Promise<never> {
      return global.Promise.reject(headerOnly);
    }
    const reason = await queuedJob().catch((e: unknown) => e);
    await client.logException(reason);
    expect(crashOf(transport).exception.frames.some((f) => f.trace.includes('queuedJob'))).toBe(
      true,
    );
  });

  it('a launch that throws after the hook went in does not leave the isolate Promise wrapped', () => {
    const { global } = isolate();
    const scheduler = {
      setInterval: () => {
        throw new Error('scheduler refused');
      },
      clearInterval: () => {},
    };
    expect(() => launchEdge('tok', rejectionOptions({ globalTarget: global, scheduler }))).toThrow(
      'scheduler refused',
    );
    expect(global.Promise).toBe(Promise);
  });
});

// #749: the default scheduler is wrapped by `createDeferredTimers`, which used to drop its `yield`: an edge report was one long task.
describe('launchEdge: report assembly pacing (#749)', () => {
  const slowClock = () => {
    let now = 0;
    return { wallNow: () => 1000, monotonicNow: () => (now += 20) }; // every reading is a whole slice
  };
  const spyImmediate = () => {
    const real = (globalThis as unknown as { setImmediate: (cb: () => void) => unknown })
      .setImmediate;
    const spy = vi.fn((callback: () => void) => real(callback));
    vi.stubGlobal('setImmediate', spy);
    return spy;
  };
  const reportWith = async (scheduler?: Scheduler) => {
    const transport = uploadTransport();
    const { scheduler: _inert, ...rest } = baseOptions({
      transport,
      clock: slowClock(),
      carrier: {},
    });
    const client = launchTracked('tok', {
      ...rest,
      ...(scheduler !== undefined ? { scheduler } : {}),
    });
    for (let i = 0; i < 6; i += 1) console.log(`edge-pace-line ${i}`);
    await client.logException(new Error('paced'));
    await client.flush();
    return transport;
  };

  it('by default the assembly takes a turn of the loop between slices, and still ships every line', async () => {
    const turns = spyImmediate();
    const transport = await reportWith();
    expect(turns.mock.calls.length).toBeGreaterThan(1);
    const files = unzipSync((findPut(transport)?.[1] as HttpRequestOptions).body as Uint8Array);
    const text = strFromU8(files['logs.json'] as Uint8Array);
    for (let i = 0; i < 6; i += 1) expect(text).toContain(`edge-pace-line ${i}`);
  });

  it('without setImmediate (workerd without nodejs_compat) the turn is a 0 ms timer, which the core default would not take', async () => {
    vi.stubGlobal('setImmediate', undefined);
    const realTimeout = globalThis.setTimeout;
    const zero = vi.fn();
    vi.stubGlobal('setTimeout', ((callback: () => void, ms?: number) => {
      if (ms === 0) zero();
      return realTimeout(callback, ms);
    }) as typeof setTimeout);
    await reportWith(inertScheduler); // the baseline: the zero-delay timers the rest of the report path uses
    const baseline = zero.mock.calls.length;
    await reportWith();
    expect(zero.mock.calls.length - baseline).toBeGreaterThan(baseline + 1);
  });

  it("an injected scheduler is the application's: with no yield of its own, no turn is taken", async () => {
    const turns = spyImmediate();
    await reportWith(inertScheduler);
    expect(turns).not.toHaveBeenCalled();
  });
});
