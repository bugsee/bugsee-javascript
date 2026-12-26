import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUGSEE_SDK_VERSION,
  type BugseeCarrier,
  clearCarrierClient,
  contributeServiceManifest,
  getCarrier,
  getCarrierBlackout,
  getCarrierClient,
  getCarrierLifecycleSlot,
  getCarrierOwnRelaunchClaim,
  getCarrierPendingLaunch,
  getCarrierStatus,
  getFilters,
  getForeignCarrierRelaunchClaim,
  getInternal,
  getOrCreateInterceptor,
  getProcessStatus,
  getServiceManifests,
  nextCarrierId,
  openCarrierRelaunchClaim,
  runOwnRelaunchLaunch,
  type ServiceManifest,
  sealCarrierLifecycleSlot,
  setCarrierBlackout,
  setCarrierClient,
  setCarrierLastLaunch,
  setCarrierPendingLaunch,
  setCarrierStatus,
  setProcessLifecycleEventsListener,
} from './carrier';
import type { Interceptor } from './contracts';
import { BugseeStatus } from './launch-status';

// A minimal Interceptor stand-in: the carrier only stores/returns the instance (never calls its
// methods), so identity is all that matters.
const fakeInterceptor = (name: string): Interceptor<unknown> =>
  ({ name }) as unknown as Interceptor<unknown>;

// The real globalThis must be left pristine — default-arg paths write to globalThis.__BUGSEE__.
afterEach(() => {
  delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
});

describe('getCarrier', () => {
  it('creates a version-keyed slot on a fresh global', () => {
    const g = {};
    const carrier = getCarrier(g);
    expect(carrier.version).toBe(BUGSEE_SDK_VERSION);
    expect(carrier.interceptors).toBeInstanceOf(Map);
    expect(carrier.interceptors.size).toBe(0);
    // Stored under globalObj.__BUGSEE__[version].
    const host = g as { __BUGSEE__: Record<string, BugseeCarrier> };
    expect(host.__BUGSEE__[BUGSEE_SDK_VERSION]).toBe(carrier);
  });

  it('returns the SAME slot on repeated calls (the module-duplication convergence point)', () => {
    const g = {};
    const first = getCarrier(g);
    const second = getCarrier(g);
    expect(second).toBe(first); // identity — two "copies" sharing one global converge
    expect(second.interceptors).toBe(first.interceptors);
  });

  it('reuses a pre-existing registry rather than overwriting it', () => {
    const g = {};
    const a = getCarrier(g);
    a.interceptors.set('marker', fakeInterceptor('marker'));
    const b = getCarrier(g);
    expect(b.interceptors.get('marker')?.name).toBe('marker'); // not wiped
  });

  it('uses a null-prototype registry (no prototype pollution from a version-like key)', () => {
    const g = {};
    getCarrier(g);
    const host = g as { __BUGSEE__: object };
    expect(Object.getPrototypeOf(host.__BUGSEE__)).toBeNull();
  });

  it('defaults to the real globalThis for the carrier version', () => {
    const carrier = getCarrier();
    expect(carrier.version).toBe(BUGSEE_SDK_VERSION);
    expect(
      (globalThis as { __BUGSEE__?: Record<string, unknown> }).__BUGSEE__?.[BUGSEE_SDK_VERSION],
    ).toBe(carrier);
  });
});

describe('nextCarrierId', () => {
  it('counts per prefix on the carrier, so a relaunch in the same realm never repeats an id', () => {
    const g = {};
    expect([nextCarrierId('p', g), nextCarrierId('p', g), nextCarrierId('r', g)]).toEqual([
      'p1',
      'p2',
      'r1',
    ]);
    // a later launch on the same carrier continues; another realm starts fresh
    expect(nextCarrierId('p', g)).toBe('p3');
    expect(nextCarrierId('p', {})).toBe('p1');
  });
});

describe('getOrCreateInterceptor', () => {
  it('creates the interceptor via the factory on first request and stores it on the carrier', () => {
    const g = {};
    const made = fakeInterceptor('fetch');
    const result = getOrCreateInterceptor('fetch', () => made, g);
    expect(result).toBe(made);
    expect(getCarrier(g).interceptors.get('fetch')).toBe(made);
  });

  it('returns the SAME instance and does NOT re-invoke the factory on a later request', () => {
    const g = {};
    const first = fakeInterceptor('fetch');
    const secondFactory = vi.fn(() => fakeInterceptor('fetch-2'));
    getOrCreateInterceptor('fetch', () => first, g);
    const result = getOrCreateInterceptor('fetch', secondFactory, g);
    expect(result).toBe(first); // shared singleton — first config wins
    expect(secondFactory).not.toHaveBeenCalled();
  });

  it('keeps distinct names as distinct instances', () => {
    const g = {};
    const fetch = getOrCreateInterceptor('fetch', () => fakeInterceptor('fetch'), g);
    const xhr = getOrCreateInterceptor('xhr', () => fakeInterceptor('xhr'), g);
    expect(xhr).not.toBe(fetch);
    expect(getCarrier(g).interceptors.size).toBe(2);
  });

  it('converges two module copies on one instance via a shared global', () => {
    const sharedGlobal = {}; // both "copies" see the same globalThis
    const copyA = getOrCreateInterceptor(
      'console',
      () => fakeInterceptor('console-A'),
      sharedGlobal,
    );
    const copyBFactory = vi.fn(() => fakeInterceptor('console-B'));
    const copyB = getOrCreateInterceptor('console', copyBFactory, sharedGlobal);
    expect(copyB).toBe(copyA); // one patch, not two
    expect(copyBFactory).not.toHaveBeenCalled();
  });

  it('defaults to the real globalThis for the interceptor registry', () => {
    const made = fakeInterceptor('console');
    const result = getOrCreateInterceptor('console', () => made);
    expect(result).toBe(made);
    expect(getCarrier().interceptors.get('console')).toBe(made);
  });
});

describe('getCarrierClient / setCarrierClient (per-process singleton slot)', () => {
  it('is undefined until a client is set', () => {
    const g = {};
    expect(getCarrierClient(g)).toBeUndefined();
  });

  it('stores and returns the client, and clears it with undefined', () => {
    const g = {};
    const client = { id: 'the-client' };
    setCarrierClient(client, g);
    expect(getCarrierClient(g)).toBe(client);
    expect(getCarrier(g).client).toBe(client); // stored on the slot
    setCarrierClient(undefined, g);
    expect(getCarrierClient(g)).toBeUndefined();
  });

  it('defaults to the real globalThis for the client slot', () => {
    const client = { id: 'global-client' };
    setCarrierClient(client);
    expect(getCarrierClient()).toBe(client);
  });
});

describe('clearCarrierClient (release only your own slot)', () => {
  it('clears the slot when it still holds the given client', () => {
    const g = {};
    const client = { id: 'a' };
    setCarrierClient(client, g);
    clearCarrierClient(client, g);
    expect(getCarrierClient(g)).toBeUndefined();
  });

  it('leaves a NEWER client in the slot (a stale stop() must not evict a relaunch)', () => {
    const g = {};
    const oldClient = { id: 'old' };
    const newClient = { id: 'new' };
    setCarrierClient(newClient, g);
    clearCarrierClient(oldClient, g);
    expect(getCarrierClient(g)).toBe(newClient);
  });

  it('defaults to the real globalThis for the launch status', () => {
    const client = { id: 'g' };
    setCarrierClient(client);
    clearCarrierClient(client);
    expect(getCarrierClient()).toBeUndefined();
  });
});

describe('getCarrierStatus / setCarrierStatus (process lifecycle state)', () => {
  it('is Stopped until set, and stores each status', () => {
    const g = {};
    expect(getCarrierStatus(g)).toBe(BugseeStatus.Stopped);
    setCarrierStatus(BugseeStatus.Launching, g);
    expect(getCarrierStatus(g)).toBe(BugseeStatus.Launching);
    setCarrierStatus(BugseeStatus.Launched, g);
    expect(getCarrier(g).status).toBe(BugseeStatus.Launched);
  });

  it('defaults to the real globalThis for the process status', () => {
    setCarrierStatus(BugseeStatus.Stopping);
    expect(getCarrierStatus()).toBe(BugseeStatus.Stopping);
  });
});

describe('getProcessStatus', () => {
  it("reports the launched client's own status over the carrier's", () => {
    const g = {};
    setCarrierStatus(BugseeStatus.Launching, g);
    setCarrierClient({ getStatus: () => BugseeStatus.Stopped }, g); // e.g. a killed SDK
    expect(getProcessStatus(g)).toBe(BugseeStatus.Stopped);
    setCarrierClient({ getStatus: () => BugseeStatus.Launched }, g);
    expect(getProcessStatus(g)).toBe(BugseeStatus.Launched);
  });

  it("falls back to the carrier's status with no client (Launching / Stopping / Stopped)", () => {
    const g = {};
    expect(getProcessStatus(g)).toBe(BugseeStatus.Stopped);
    setCarrierStatus(BugseeStatus.Launching, g);
    expect(getProcessStatus(g)).toBe(BugseeStatus.Launching);
  });

  it('defaults to the real globalThis for the remembered launch options', () => {
    setCarrierStatus(BugseeStatus.Stopping);
    expect(getProcessStatus()).toBe(BugseeStatus.Stopping);
  });
});

describe('setCarrierLastLaunch', () => {
  it('stores the token on the carrier slot', () => {
    const g = {};
    setCarrierLastLaunch('tok', { a: 1 }, g);
    expect(getCarrier(g).lastLaunch?.appToken).toBe('tok');
  });

  // The slot lives on globalThis, readable by any script in the process. It keeps only what
  // relaunch() needs to find its way back, never the host's options wholesale.
  it('keeps the integration seams relaunch needs, never a host Bugsee option, header or identifier', () => {
    const g = {};
    const clock = { now: () => 1 };
    const scheduler = { setInterval: () => 'h' };
    setCarrierLastLaunch(
      'tok',
      {
        carrier: g,
        clock,
        scheduler,
        transport: () => 'bearer',
        onError: () => {},
        headers: { authorization: 'Bearer SECRET' },
        endpoint: 'https://x.test',
        captureLogs: false,
        userIdentifier: 'a@b.c',
      },
      g,
    );
    const retained = getCarrier(g).lastLaunch?.options as Record<string, unknown>;
    expect(Object.keys(retained).sort()).toEqual([
      'carrier',
      'clock',
      'endpoint', // deployment identity: a relaunch must not fall back to the production endpoint
      'onError',
      'scheduler',
      'transport',
    ]);
    expect(retained.carrier).toBe(g);
    expect(retained.clock).toBe(clock);
    expect(retained.scheduler).toBe(scheduler);
  });

  describe('bindings (edge env) retention', () => {
    const retainedBindings = (bindings: unknown): Record<string, unknown> | undefined => {
      const g = {};
      setCarrierLastLaunch('tok', { bindings }, g);
      const retained = getCarrier(g).lastLaunch?.options as { bindings?: Record<string, unknown> };
      return retained.bindings;
    };

    it('keeps only the identity fields and no other binding (secrets, KV/DO/R2 handles, vars)', () => {
      const secret = { get: () => 'kv' };
      const env = {
        BUGSEE_APP_VERSION: '2.4.1',
        BUGSEE_APP_BUILD: '381',
        CF_VERSION_METADATA: { tag: 'v9', id: 'abc', timestamp: 't', secretish: 'x' },
        DB_PASSWORD: 'hunter2',
        API_KEY: 'k',
        MY_KV: secret,
      };
      const kept = retainedBindings(env);
      expect(kept).toEqual({
        BUGSEE_APP_VERSION: '2.4.1',
        BUGSEE_APP_BUILD: '381',
        CF_VERSION_METADATA: { tag: 'v9', id: 'abc' },
      });
      expect(kept).not.toBe(env);
      expect(JSON.stringify(kept)).not.toMatch(/hunter2|MY_KV|API_KEY/);
    });

    it('keeps only the identity keys that are present', () => {
      expect(retainedBindings({ BUGSEE_APP_VERSION: '1', OTHER: 'x' })).toStrictEqual({
        BUGSEE_APP_VERSION: '1',
      });
      expect(retainedBindings({ OTHER: 'x' })).toStrictEqual({});
      expect(retainedBindings({ CF_VERSION_METADATA: { tag: 't' } })).toStrictEqual({
        CF_VERSION_METADATA: { tag: 't' },
      });
    });

    it('drops a non-object CF_VERSION_METADATA and ignores a non-object bindings', () => {
      expect(retainedBindings({ CF_VERSION_METADATA: 'nope' })).toEqual({});
      expect(retainedBindings({ CF_VERSION_METADATA: null })).toEqual({});
      const g = {};
      setCarrierLastLaunch('tok', { bindings: 'str' }, g);
      expect(getCarrier(g).lastLaunch?.options).toEqual({});
      setCarrierLastLaunch('tok', { bindings: null }, g);
      expect(getCarrier(g).lastLaunch?.options).toEqual({});
    });
  });

  it('remembers a custom carrier host on the default slot, and forgets it on the next default launch', () => {
    const x = {};
    setCarrierLastLaunch('tok', { carrier: x }, x);
    expect(getCarrier().lastHost).toBe(x);
    setCarrierLastLaunch('tok', {}, undefined);
    expect(getCarrier().lastHost).toBeUndefined();
    setCarrierLastLaunch('tok', { carrier: globalThis }, globalThis);
    expect(getCarrier().lastHost).toBeUndefined();
    delete (globalThis as { __BUGSEE__?: unknown }).__BUGSEE__;
  });

  it('retains nothing for absent or non-object options', () => {
    const g = {};
    setCarrierLastLaunch('tok', undefined, g);
    expect(getCarrier(g).lastLaunch?.options).toEqual({});
    setCarrierLastLaunch('tok', 'not-an-object', g);
    expect(getCarrier(g).lastLaunch?.options).toEqual({});
    setCarrierLastLaunch('tok', null, g);
    expect(getCarrier(g).lastLaunch?.options).toEqual({});
  });

  it('omits a seam the host did not set (no explicit undefined keys)', () => {
    const g = {};
    setCarrierLastLaunch('tok', { clock: undefined }, g);
    expect('clock' in (getCarrier(g).lastLaunch?.options as object)).toBe(false);
  });

  it('defaults to the real globalThis for the remembered launch token', () => {
    setCarrierLastLaunch('tok2', undefined);
    expect(getCarrier().lastLaunch?.appToken).toBe('tok2');
  });
});

describe('getInternal (the singleton client as a service resolver)', () => {
  it('is undefined internally when no client is launched', () => {
    expect(getInternal({})).toBeUndefined();
  });

  it('returns the carrier client (which IS a service resolver)', () => {
    const g = {};
    const resolver = { getService: vi.fn(() => 1), getServiceProvider: vi.fn() };
    setCarrierClient(resolver, g);
    expect(getInternal(g)).toBe(resolver);
  });
});

describe('getFilters (the singleton client filters service)', () => {
  it('filters are undefined when no client is launched', () => {
    expect(getFilters({})).toBeUndefined();
  });

  it('returns the client filters service', () => {
    const g = {};
    const filterStore = { network: null };
    setCarrierClient(
      {
        getService: (token: { name: string }) =>
          token.name === 'filters' ? filterStore : undefined,
        getServiceProvider: vi.fn(),
      },
      g,
    );
    expect(getFilters(g)).toBe(filterStore);
  });
});

describe('service manifests', () => {
  const noop: ServiceManifest = () => {};

  it('returns no manifests by default', () => {
    expect(getServiceManifests({})).toEqual([]);
  });

  it('appends contributed manifests in contribution order', () => {
    const host = {};
    const m1: ServiceManifest = () => {};
    const m2: ServiceManifest = () => {};
    contributeServiceManifest(m1, host);
    contributeServiceManifest(m2, host);
    expect(getServiceManifests(host)).toEqual([m1, m2]);
  });

  it('isolates manifests per carrier host (a fresh host sees none)', () => {
    const a = {};
    const b = {};
    contributeServiceManifest(noop, a);
    expect(getServiceManifests(a)).toEqual([noop]);
    expect(getServiceManifests(b)).toEqual([]);
  });
});

describe('process-level lifecycle listener', () => {
  it('is held on the carrier slot, shared by every reader of the same host, and cleared with null', () => {
    const g = {};
    const listener = vi.fn();
    setProcessLifecycleEventsListener(listener, g);
    expect(getCarrierLifecycleSlot(g).get()).toBe(listener);
    getCarrierLifecycleSlot(g).set(null);
    expect(getCarrierLifecycleSlot(g).get()).toBeNull();
    expect(getCarrierLifecycleSlot({}).get()).toBeNull(); // another host is untouched
  });

  it('defaults to nothing', () => {
    expect(getCarrierLifecycleSlot({}).get()).toBeNull();
  });

  describe('sealCarrierLifecycleSlot', () => {
    const pageView = (g: object): Record<string, unknown> =>
      (g as { __BUGSEE__: Record<string, Record<string, unknown>> }).__BUGSEE__[
        BUGSEE_SDK_VERSION
      ] as Record<string, unknown>;

    it('moves the listener and delivery queue off the carrier: page writes cannot install a listener', () => {
      const g = {};
      const owner = vi.fn();
      setProcessLifecycleEventsListener(owner, g);
      sealCarrierLifecycleSlot(g);
      const slot = getCarrierLifecycleSlot(g);
      expect(slot.get()).toBeNull(); // pre-seal carrier contents are untrusted and discarded
      setProcessLifecycleEventsListener(owner, g); // the owner installs AFTER the seal

      const page = vi.fn();
      expect(() => {
        pageView(g).lifecycleListener = page;
      }).toThrow(TypeError); // strict mode; sloppy page script is silently ignored
      expect(pageView(g).lifecycleListener).toBeUndefined();
      expect(slot.get()).toBe(owner);
      expect(() => {
        pageView(g).lifecycleDelivery = { queue: [], delivering: false };
      }).toThrow(TypeError);
      expect(pageView(g).lifecycleDelivery).toBeUndefined();
      expect(Object.getOwnPropertyDescriptor(pageView(g), 'lifecycleListener')?.configurable).toBe(
        false,
      );

      // the owner still sets and reads, through the same module-private state, from any later reader
      const next = vi.fn();
      slot.set(next);
      expect(getCarrierLifecycleSlot(g).get()).toBe(next);
      setProcessLifecycleEventsListener(null, g);
      expect(getCarrierLifecycleSlot(g).get()).toBeNull();
      expect(getCarrierLifecycleSlot(g).delivery).toBe(slot.delivery);
    });

    it('discards a listener/queue PLANTED on the carrier by page script before the seal', () => {
      const g = {};
      const planted = vi.fn();
      const plantedDelivery = { queue: [], delivering: false };
      getCarrierLifecycleSlot(g); // create the carrier slot, as the host's own getCarrier would
      const view = pageView(g);
      view.lifecycleListener = planted;
      view.lifecycleDelivery = plantedDelivery;
      sealCarrierLifecycleSlot(g);
      const slot = getCarrierLifecycleSlot(g);
      expect(slot.get()).toBeNull();
      expect(slot.delivery).not.toBe(plantedDelivery);
      expect(planted).not.toHaveBeenCalled();
    });

    // A second copy of the bundle in the same document (an iOS user script that ran again after document.open(), a re-injection) bundles its own
    // core, so its SEALED_LIFECYCLE is empty while the shared carrier already holds the first copy's non-configurable accessors.
    it('a second module copy seals without throwing over the first copy accessors, and keeps its own private state', async () => {
      const g = {};
      const first = vi.fn();
      sealCarrierLifecycleSlot(g);
      setProcessLifecycleEventsListener(first, g);
      vi.resetModules();
      const copy = await import('./carrier');
      expect(() => copy.sealCarrierLifecycleSlot(g)).not.toThrow();
      const own = vi.fn();
      copy.setProcessLifecycleEventsListener(own, g);
      expect(copy.getCarrierLifecycleSlot(g).get()).toBe(own); // the second copy works from its own private slot
      expect(getCarrierLifecycleSlot(g).get()).toBe(first); // the first copy is untouched
      expect(pageView(g).lifecycleListener).toBeUndefined(); // and the page still sees nothing
      expect(() => {
        pageView(g).lifecycleListener = vi.fn();
      }).toThrow(TypeError);
    });

    it('a non-configurable lifecycleListener that is NOT the sealed shape (a page plant) still throws: it is not mistaken for a first copy', () => {
      const g = {};
      getCarrierLifecycleSlot(g);
      Object.defineProperty(pageView(g), 'lifecycleListener', {
        value: () => {},
        writable: true,
        configurable: false,
      });
      expect(() => sealCarrierLifecycleSlot(g)).toThrow(TypeError);
    });

    it('an accessor of the sealed shape planted by the page is skipped too, and is never read: the slot is private state that starts empty', () => {
      const g = {};
      const planted = vi.fn();
      const read = vi.fn(() => planted);
      getCarrierLifecycleSlot(g);
      for (const key of ['lifecycleListener', 'lifecycleDelivery']) {
        Object.defineProperty(pageView(g), key, { get: read, configurable: false });
      }
      expect(() => sealCarrierLifecycleSlot(g)).not.toThrow();
      expect(getCarrierLifecycleSlot(g).get()).toBeNull();
      expect(getCarrierLifecycleSlot(g).delivery).toEqual({ queue: [], delivering: false });
      expect(read).not.toHaveBeenCalled();
    });

    it('a CONFIGURABLE accessor of that shape is replaced by the sealed one, and one with a setter is not taken for it', () => {
      const g = {};
      getCarrierLifecycleSlot(g);
      Object.defineProperty(pageView(g), 'lifecycleListener', {
        get: () => undefined,
        configurable: true,
      });
      sealCarrierLifecycleSlot(g);
      expect(Object.getOwnPropertyDescriptor(pageView(g), 'lifecycleListener')?.configurable).toBe(
        false,
      );
      const h = {};
      getCarrierLifecycleSlot(h);
      Object.defineProperty(pageView(h), 'lifecycleListener', {
        get: () => undefined,
        set: () => {},
        configurable: false,
      });
      expect(() => sealCarrierLifecycleSlot(h)).toThrow(TypeError);
    });

    it('is idempotent and per carrier', () => {
      const g = {};
      const other = {};
      sealCarrierLifecycleSlot(g);
      const delivery = getCarrierLifecycleSlot(g).delivery;
      setProcessLifecycleEventsListener(vi.fn(), g);
      sealCarrierLifecycleSlot(g); // second seal keeps the state
      expect(getCarrierLifecycleSlot(g).delivery).toBe(delivery);
      expect(getCarrierLifecycleSlot(g).get()).not.toBeNull();
      // `other` is not sealed: still an ordinary writable slot
      setProcessLifecycleEventsListener(vi.fn(), other);
      expect(pageView(other).lifecycleListener).toBeTypeOf('function');
    });
  });
});

describe('process-level blackout flag', () => {
  it('defaults to false and is per host', () => {
    const g = {};
    expect(getCarrierBlackout(g)).toBe(false);
    setCarrierBlackout(true, g);
    expect(getCarrierBlackout(g)).toBe(true);
    expect(getCarrierBlackout({})).toBe(false);
    setCarrierBlackout(false, g);
    expect(getCarrierBlackout(g)).toBe(false);
  });
});

describe('in-flight launch', () => {
  it('is recorded and cleared per host', () => {
    const g = {};
    expect(getCarrierPendingLaunch(g)).toBeUndefined();
    const pending = Promise.resolve();
    setCarrierPendingLaunch(pending, g);
    expect(getCarrierPendingLaunch(g)).toBe(pending);
    expect(getCarrierPendingLaunch({})).toBeUndefined();
    setCarrierPendingLaunch(undefined, g);
    expect(getCarrierPendingLaunch(g)).toBeUndefined();
  });
});

describe('relaunch claim (#326)', () => {
  it('is published per host, seen by a plain launch, and released once (waking what waited)', async () => {
    const g = {};
    expect(getForeignCarrierRelaunchClaim(g)).toBeUndefined();
    const { claim, release } = openCarrierRelaunchClaim(g);
    expect(getForeignCarrierRelaunchClaim(g)).toBe(claim);
    expect(getForeignCarrierRelaunchClaim({})).toBeUndefined();
    let woke = false;
    void claim.done.then(() => {
      woke = true;
    });
    await Promise.resolve();
    expect(woke).toBe(false);
    release();
    release(); // idempotent
    await claim.done;
    expect(woke).toBe(true);
    expect(getForeignCarrierRelaunchClaim(g)).toBeUndefined();
    expect(getCarrier(g).relaunchClaim).toBeUndefined();
  });

  it('releasing a claim that was replaced by an overlapping relaunch leaves the newer claim in place', () => {
    const g = {};
    const first = openCarrierRelaunchClaim(g);
    const second = openCarrierRelaunchClaim(g);
    first.release();
    expect(getForeignCarrierRelaunchClaim(g)).toBe(second.claim);
    second.release();
    expect(getForeignCarrierRelaunchClaim(g)).toBeUndefined();
  });

  it("is not foreign to the relaunch's own launch call: only during its synchronous part, whatever it returns or throws", async () => {
    const g = {};
    const { claim, release } = openCarrierRelaunchClaim(g);
    const seen = runOwnRelaunchLaunch(g, () => getForeignCarrierRelaunchClaim(g), claim);
    expect(seen).toBeUndefined();
    expect(getForeignCarrierRelaunchClaim(g)).toBe(claim);
    expect(() =>
      runOwnRelaunchLaunch(
        g,
        () => {
          throw new Error('boom');
        },
        claim,
      ),
    ).toThrow('boom');
    expect(getForeignCarrierRelaunchClaim(g)).toBe(claim);
    // an async launch: what it reads AFTER its first await is no longer the relaunch's own call
    let later: unknown = 'unset';
    await runOwnRelaunchLaunch(
      g,
      async () => {
        await Promise.resolve();
        later = getForeignCarrierRelaunchClaim(g);
      },
      claim,
    );
    expect(later).toBe(claim);
    // nested: the outer mark is restored, not cleared
    const other = openCarrierRelaunchClaim(g);
    runOwnRelaunchLaunch(
      g,
      () => {
        runOwnRelaunchLaunch(g, () => undefined, other.claim);
        expect(getCarrierOwnRelaunchClaim(g)).toBe(claim); // the outer claim, not the inner one and not cleared
        expect(getForeignCarrierRelaunchClaim(g)).toBeUndefined();
      },
      claim,
    );
    expect(getCarrierOwnRelaunchClaim(g)).toBeUndefined(); // and nothing is left marked afterwards
    other.release();
    release();
  });

  it('own-ness is a property of the claim: a launch that captured it at entry still skips it after an await, others do not', async () => {
    const g = {};
    const { claim, release } = openCarrierRelaunchClaim(g);
    expect(getCarrierOwnRelaunchClaim(g)).toBeUndefined();
    let captured: unknown;
    let later: unknown = 'unset';
    let laterForOthers: unknown = 'unset';
    await runOwnRelaunchLaunch(
      g,
      async () => {
        captured = getCarrierOwnRelaunchClaim(g);
        const own = getCarrierOwnRelaunchClaim(g);
        await Promise.resolve();
        later = getForeignCarrierRelaunchClaim(g, own);
        laterForOthers = getForeignCarrierRelaunchClaim(g);
      },
      claim,
    );
    expect(captured).toBe(claim);
    expect(later).toBeUndefined();
    expect(laterForOthers).toBe(claim);
    release();
  });

  it('the own claim is the one the relaunch filed, not whatever overlapping claim is on top of the carrier', () => {
    const g = {};
    const mine = openCarrierRelaunchClaim(g);
    const other = openCarrierRelaunchClaim(g); // an overlapping relaunch opened after mine: on top
    let seen: unknown;
    runOwnRelaunchLaunch(
      g,
      () => {
        seen = getCarrierOwnRelaunchClaim(g);
      },
      mine.claim,
    );
    expect(seen).toBe(mine.claim);
    expect(seen).not.toBe(other.claim);
    other.release();
    mine.release();
  });

  it('releasing the newer of two overlapping claims restores the older one while it is open (it keeps its protection)', () => {
    const g = {};
    const first = openCarrierRelaunchClaim(g);
    const second = openCarrierRelaunchClaim(g);
    second.release();
    expect(getForeignCarrierRelaunchClaim(g)).toBe(first.claim);
    first.release();
    expect(getForeignCarrierRelaunchClaim(g)).toBeUndefined();
  });

  it('a claim restored from the chain skips the ones already released', () => {
    const g = {};
    const a = openCarrierRelaunchClaim(g);
    const b = openCarrierRelaunchClaim(g);
    const c = openCarrierRelaunchClaim(g);
    b.release(); // not the current one
    expect(getForeignCarrierRelaunchClaim(g)).toBe(c.claim);
    c.release(); // restores a, skipping the released b
    expect(getForeignCarrierRelaunchClaim(g)).toBe(a.claim);
    a.release();
    expect(getForeignCarrierRelaunchClaim(g)).toBeUndefined();
  });
});
