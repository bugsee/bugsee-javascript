import 'fake-indexeddb/auto';
import {
  coexistenceDatabaseName,
  createFetchTransport,
  createIdbBlobStore,
  isTerminationMarker,
  type LockManagerLike,
  markerDatabaseName,
} from '@bugsee/browser-utils';
import type { ReportMarker, UploadResult } from '@bugsee/core';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetBrowserDeviceIdCache } from './device-id';
import type { BrowserProbe } from './environment';
import { type Bugsee, type BugseeLaunchOptions, launch } from './launch';

// Round 21, item 7: the departed-page refusal of `createFetchTransport` is a RETRYABLE failure, end to end through the REAL browser
// composition (launch → client → report markers → durable bundle queue → upload pipeline → the browser-utils fetch transport) over one
// IndexedDB (fake-indexeddb) shared by two "pages" of the same origin. Page A is the one that leaves: its transport is built over
// `departed: () => left`, as `realmDeparted()` answers in WebKit once the next document is in place (round 20: its pending retry then
// ran through the next page's `setTimeout` and `fetch`, and uploaded an incident twice). Page B is the next page: a new launch over the
// same stores, whose recovery owns the incident. Only the backoff is shortened (computeBackoff), so the departed page's retries run
// in milliseconds; every retry decision is still the pipeline's own. With `backoff.park` set, the SECOND backoff is parked (its timer
// held, not scheduled) until the test lets it go: a deterministic look at the stores while the departed page is between retries.
const backoff = vi.hoisted(() => ({ park: false, PARKED: 777_777 }));
vi.mock('@bugsee/replay', () => ({ registerReplay: vi.fn() }));
vi.mock('@bugsee/util', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@bugsee/util')>()),
  computeBackoff: (attempt: number) =>
    backoff.park && attempt === 2 ? backoff.PARKED : 5 * attempt,
}));

/** Hold every timer set for the parked backoff; `release()` runs them. */
function parkTimers() {
  const parked: Array<() => void> = [];
  const schedule = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    handler: () => void,
    ms?: number,
    ...rest: unknown[]
  ) => {
    if (ms === backoff.PARKED) {
      parked.push(handler);
      return 0;
    }
    return schedule(handler, ms, ...rest);
  }) as typeof setTimeout);
  backoff.park = true;
  return {
    parked,
    release: () => {
      backoff.park = false;
      for (const handler of parked.splice(0)) handler();
    },
  };
}

const probe: BrowserProbe = {
  userAgent: () => 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15',
  uaDataPlatform: () => 'macOS',
  locale: () => 'en-US',
  utcOffsetMinutes: () => 0,
  screenWidth: () => 1280,
  screenHeight: () => 720,
  pixelRatio: () => 1,
  deviceMemoryBytes: () => undefined,
  cpuCount: () => undefined,
};

const json = (value: unknown): Response => new Response(JSON.stringify(value), { status: 200 });

/** The collector both pages reach: answers the whole upload path and records every bundle PUT. */
function collector() {
  const puts: string[] = [];
  const answer = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.endsWith('/v2/sessions')) return json({ access_token: 'access' });
    if (url.endsWith('/v2/issues')) {
      return json({ endpoint: 'https://s3.test/put', issueId: 'i1', recordingId: 'r1' });
    }
    if (url === 'https://s3.test/put') puts.push(String(init?.method));
    return new Response(new Uint8Array(), { status: 200 });
  };
  return { puts, answer };
}

/** Web Locks whose held locks can be let go of by owner: the browser releases a departed document's locks. */
function webLocks() {
  const held = new Set<string>();
  const inUse = new Set<string>();
  const manager: LockManagerLike = {
    request(name, options, callback) {
      if (options.ifAvailable) {
        if (held.has(name) || inUse.has(name)) return Promise.resolve(callback(null));
        inUse.add(name);
        return Promise.resolve(callback({ name })).finally(() => inUse.delete(name));
      }
      held.add(name);
      void callback({ name });
      return new Promise<never>(() => {});
    },
  };
  return { manager, held };
}

const window_ = { addEventListener() {}, removeEventListener() {} } as unknown as Window;

/** A window that delivers its events, so a page can fire `pagehide` as the browser does on a navigation (#600: that is a clean exit). */
function eventWindow() {
  const listeners = new Map<string, Array<(event: Event) => void>>();
  const win = {
    addEventListener: (type: string, l: (event: Event) => void) =>
      void listeners.set(type, [...(listeners.get(type) ?? []), l]),
    removeEventListener: () => {},
  } as unknown as Window;
  return {
    win,
    emit: (type: string, event: object) => {
      for (const l of listeners.get(type) ?? []) l(event as Event);
    },
  };
}

const clients: Bugsee[] = [];
beforeEach(() => {
  // The origin's localStorage: the marker journal a page's termination record needs (without it no record is written).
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
afterEach(async () => {
  vi.unstubAllGlobals();
  backoff.park = false;
  vi.restoreAllMocks();
  await Promise.all(clients.splice(0).map((client) => client.stop(1_000)));
  resetBrowserDeviceIdCache();
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

/** One page of the origin: a launch over the shared IndexedDB and locks, with its own transport. */
async function openPage(
  idb: IDBFactory,
  locks: LockManagerLike,
  transport: BugseeLaunchOptions['transport'],
  errors: unknown[],
  win: Window = window_,
): Promise<Bugsee> {
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__; // a new page is a new realm: no client yet
  resetBrowserDeviceIdCache();
  const options: BugseeLaunchOptions = {
    window: win,
    transport,
    systemProbe: probe,
    systemMetricsSampler: () => [],
    captureNetwork: false,
    replay: false,
    persist: true,
    indexedDB: idb,
    locks,
    deviceIdEnv: {
      localStorage: { getItem: () => 'dev', setItem: () => {}, removeItem: () => {} },
      randomUUID: () => 'dev',
    },
    onError: (error: unknown) => errors.push(error),
  };
  const client = await launch('tok', options);
  clients.push(client);
  return client;
}

const keysOf = async (idb: IDBFactory, databaseName: string, storeName?: string) =>
  (
    await createIdbBlobStore({
      databaseName,
      ...(storeName !== undefined ? { storeName } : {}),
      indexedDB: idb,
    }).loadAll()
  ).map(([key]) => key);
// The INCIDENT markers: a page's abnormal-termination record (#600) is a marker too, and is not what these tests are about.
const markers = async (idb: IDBFactory) =>
  (
    await createIdbBlobStore({
      databaseName: markerDatabaseName('tok'),
      storeName: 'markers',
      indexedDB: idb,
    }).loadAll()
  )
    .filter(
      ([, bytes]) =>
        !isTerminationMarker(JSON.parse(new TextDecoder().decode(bytes)) as ReportMarker), // the page's own liveness record is not an incident
    )
    .map(([key]) => key);
const staged = (idb: IDBFactory) => keysOf(idb, coexistenceDatabaseName('tok'));

/**
 * Page A: logs an incident whose first request is HELD (in flight), as a page that leaves mid-upload has it. Resolves once the request
 * is held and the incident's marker and staged bundle are in IndexedDB. The navigation is `depart()` (the window shows another
 * document, so A's transport answers departed, and the browser lets go of A's locks) and `cancel()` (A's held request fails as a
 * cancelled one does): WebKit can deliver the cancellation after the next document is in place.
 */
async function departingPage(
  idb: IDBFactory,
  locks: ReturnType<typeof webLocks>,
  errors: unknown[],
) {
  const server = collector();
  let left = false;
  const held: Array<(reason: unknown) => void> = [];
  const fetchA = vi.fn((url: string, init?: RequestInit): Promise<Response> => {
    if (held.length === 0 && !left) {
      return new Promise<Response>((_, reject) => {
        held.push(reject);
      });
    }
    return server.answer(url, init);
  });
  const before = new Set(locks.held);
  let asked = 0;
  const windowA = eventWindow();
  const pageA = await openPage(
    idb,
    locks.manager,
    createFetchTransport(fetchA, {
      departed: () => {
        asked += 1;
        return left;
      },
    }),
    errors,
    windowA.win,
  );
  const lockA = [...locks.held].filter((name) => !before.has(name));
  const result: Promise<UploadResult> = pageA.logException(new Error('departed incident'));
  await vi.waitFor(async () => {
    expect(held).toHaveLength(1);
    expect(await markers(idb)).toHaveLength(1);
    expect(await staged(idb)).toHaveLength(1);
  });
  /** The window shows the next document now, and the browser has let go of A's locks. */
  const depart = (): void => {
    windowA.emit('pagehide', { persisted: false }); // a navigation: a clean exit, before the locks go
    left = true;
    for (const name of lockA) locks.held.delete(name);
  };
  /** The navigation's cancellation of A's in-flight request reaches A. */
  const cancel = (): void => {
    for (const reject of held.splice(0)) reject(new TypeError('Load failed'));
  };
  return { fetchA, server, result, depart, cancel, lockA, departedAsked: () => asked };
}

// Round 22, item 3: the refusal is never silent. A launch over its DEFAULT transport (built at launch, in the page that is showing)
// tells the application's `onError` once when that transport refuses a request because the page has left.
describe('the default transport of a launch: a refusal is told to onError', () => {
  it('a window realm whose page leaves: its upload is refused, and onError hears it ONCE (not per retry)', async () => {
    class Document {}
    vi.stubGlobal('Document', Document);
    vi.stubGlobal('document', Object.assign(new Document(), { defaultView: globalThis }));
    const fetchImpl = vi.fn(() => Promise.reject(new Error('fetch must not be reached')));
    vi.stubGlobal('fetch', fetchImpl);
    try {
      const errors: unknown[] = [];
      const page = await openPage(new IDBFactory(), webLocks().manager, undefined, errors);
      vi.stubGlobal('document', Object.assign(new Document(), { defaultView: globalThis })); // the next page
      const settled = await page.logException(new Error('left'));
      expect(settled.ok).toBe(false);
      expect(fetchImpl).not.toHaveBeenCalled();
      const refusals = errors.filter((error) =>
        String((error as Error)?.message).includes('has left'),
      );
      expect(refusals).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // Round 23, item 4: the default transport's window-document decision is taken in `launch()`'s first, synchronous step. Taken after
  // the launch's first await (the device id's IndexedDB open), it read a document that had begun to leave: a real browser then answers
  // `defaultView === null`, so the check was `() => false` for good and the departed page's upload went out.
  it('a page that starts leaving during the launch’s IndexedDB open still has its upload refused', async () => {
    class Document {}
    let showing = true;
    const own = Object.defineProperty(new Document(), 'defaultView', {
      get: () => (showing ? globalThis : null),
    });
    vi.stubGlobal('Document', Document);
    vi.stubGlobal('document', own);
    const fetchImpl = vi.fn(() => Promise.reject(new Error('fetch must not be reached')));
    vi.stubGlobal('fetch', fetchImpl);
    let opened = 0;
    const departing = {
      read: () => {
        opened += 1;
        showing = false; // the navigation has begun: the leaving document's `defaultView` is null
        return Promise.resolve(undefined);
      },
      write: () => Promise.resolve(),
    };
    const none = { read: () => Promise.resolve(undefined), write: () => Promise.resolve() };
    try {
      const errors: unknown[] = [];
      delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
      resetBrowserDeviceIdCache();
      const page = await launch('tok', {
        window: window_,
        systemProbe: probe,
        systemMetricsSampler: () => [],
        captureNetwork: false,
        replay: false,
        persist: true, // the device id only opens its IndexedDB store when persistence is on
        recover: false,
        indexedDB: new IDBFactory(),
        deviceIdEnv: {
          localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
          cookie: { get: () => undefined, set: () => {} },
          cookieStore: none,
          indexedDB: departing,
          cache: none,
          randomUUID: () => 'dev',
        },
        onError: (error: unknown) => errors.push(error),
      });
      clients.push(page);
      expect(opened).toBeGreaterThan(0); // the precondition: the launch awaited the IndexedDB open
      vi.stubGlobal('document', Object.assign(new Document(), { defaultView: globalThis })); // the next page
      const settled = await page.logException(new Error('left'));
      expect(settled.ok).toBe(false);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(
        errors.filter((error) => String((error as Error)?.message).includes('has left')),
      ).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a page that has not left sends through the default transport, and onError hears no refusal', async () => {
    class Document {}
    vi.stubGlobal('Document', Document);
    vi.stubGlobal('document', Object.assign(new Document(), { defaultView: globalThis }));
    const server = collector();
    vi.stubGlobal('fetch', vi.fn(server.answer));
    try {
      const errors: unknown[] = [];
      const page = await openPage(new IDBFactory(), webLocks().manager, undefined, errors);
      expect((await page.logException(new Error('stayed'))).ok).toBe(true);
      expect(server.puts).toEqual(['PUT']);
      expect(
        errors.filter((error) => String((error as Error)?.message).includes('has left')),
      ).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('a page that has left: its refused requests are a RETRYABLE failure, and the next page recovers the incident once', () => {
  it('the departed page’s retries are refused without a request: its upload settles retryable, the bundle stays staged for the next page', async () => {
    const idb = new IDBFactory();
    const locks = webLocks();
    const errors: unknown[] = [];
    const a = await departingPage(idb, locks, errors);
    expect(a.lockA.length).toBeGreaterThan(0); // the precondition: A held its liveness lock
    const markerKeys = await markers(idb);
    const stagedKeys = await staged(idb);
    expect(markerKeys[0]?.split('/')[0]).toBe(stagedKeys[0]?.split('/')[0]); // both under page A's instance prefix
    const timers = parkTimers();
    let settledYet = false;
    void a.result.then(() => {
      settledYet = true;
    });

    a.depart();
    a.cancel();
    // Between retries (the first retry refused, the second parked): NOTHING retired, nothing deleted, nothing sent.
    await vi.waitFor(() => expect(timers.parked).toHaveLength(1));
    expect(a.departedAsked()).toBe(2); // the held request (not departed yet), then the first retry (refused)
    expect(a.fetchA).toHaveBeenCalledTimes(1);
    expect(await markers(idb)).toEqual(markerKeys);
    expect(await staged(idb)).toEqual(stagedKeys);
    expect(settledYet).toBe(false);

    timers.release();
    const settled = await a.result;
    // Retryable: not ok, not permanent, and RETAINED (the bytes stay staged under the incident's id for the next launch).
    expect(settled.ok).toBe(false);
    expect(settled).not.toHaveProperty('permanent', true);
    expect(settled).toHaveProperty('retained', true);
    expect(a.departedAsked()).toBe(4); // every retry (maxRetries 3) asked, and was refused before reaching fetch
    expect(a.fetchA).toHaveBeenCalledTimes(1);
    expect(a.server.puts).toEqual([]);
    // Nothing deleted: the staged bundle is still there under its key. Its marker goes once the upload SETTLED, and only because the
    // bundle is retained (client.ts: a retained retryable failure is reconciled by the next launch's replay of that bundle).
    expect(await staged(idb)).toEqual(stagedKeys);
    expect(await markers(idb)).toEqual([]);

    // Page B, the next page: its launch recovers the dead page A's staged incident, exactly once.
    const server = collector();
    const fetchB = vi.fn(server.answer);
    const pageB = await openPage(
      idb,
      locks.manager,
      createFetchTransport(fetchB, { departed: () => false }),
      errors,
    );
    await vi.waitFor(() => expect(server.puts).toEqual(['PUT']));
    await vi.waitFor(async () => expect(await staged(idb)).toEqual([])); // freed once its upload confirmed
    // Settled, not waited for: an unbounded stop() resolves only once page B's launch recovery AND its upload drain have settled, so
    // a (wrong) second delivery of B's has happened by now, and none can come later (B's client is stopped).
    expect(await pageB.stop()).toBe(true);
    expect(server.puts).toEqual(['PUT']);
    expect(a.server.puts).toEqual([]);
    expect(await markers(idb)).toEqual([]);
  });

  it('the next page recovers first, then the departed page’s retry fires: refused, so the incident uploads exactly once', async () => {
    const idb = new IDBFactory();
    const locks = webLocks();
    const errors: unknown[] = [];
    const a = await departingPage(idb, locks, errors);

    // The navigation: A's document is gone and its locks released, but A's request has not failed yet (WebKit delivered the
    // cancellation after the next document was in place).
    a.depart();
    const server = collector();
    const fetchB = vi.fn(server.answer);
    await openPage(
      idb,
      locks.manager,
      createFetchTransport(fetchB, { departed: () => false }),
      errors,
    );
    await vi.waitFor(() => expect(server.puts).toEqual(['PUT'])); // B recovered A's incident
    await vi.waitFor(async () => {
      expect(await markers(idb)).toEqual([]);
      expect(await staged(idb)).toEqual([]);
    });

    // Now A's request fails, and A's pipeline retries through its departed transport.
    a.cancel();
    const settled = await a.result;
    expect(a.server.puts).toEqual([]); // the departed page uploaded nothing: once, in all
    expect(server.puts).toEqual(['PUT']);
    expect(a.fetchA).toHaveBeenCalledTimes(1); // its retries never reached fetch (no session, no empty issue either)
    expect(settled.ok).toBe(false);
    expect(settled).not.toHaveProperty('permanent', true);
    expect(await markers(idb)).toEqual([]);
    expect(await staged(idb)).toEqual([]);
  });
});
