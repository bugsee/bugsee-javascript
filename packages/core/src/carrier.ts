import {
  ObjectCreate,
  ObjectDefineProperty,
  ObjectGetOwnPropertyDescriptor,
  PinnedGlobalThis,
} from '@bugsee/util';
import type { Interceptor } from './contracts';
import { type FilterStore, FiltersToken } from './filters';
import { BugseeStatus } from './launch-status';
import type {
  LifecycleDeliveryState,
  LifecycleEventsListener,
  LifecycleListenerSlot,
} from './lifecycle-events';
import type { ServiceRegistrar, ServiceResolver } from './services';
import type { NotifyItem } from './transport';

/**
 * A package's SERVICE MANIFEST: registers its contract-first services into the internal container,
 * resolving any dependencies from it. Extensions / framework adapters CONTRIBUTE a manifest to the
 * carrier (typically at module init); the platform composition root then runs every contributed
 * manifest against the launched client's internal object — so a package's components join the SDK
 * WITHOUT `launch`/`createClient` ever naming them (auto-registration via an explicit manifest, not
 * import side-effects). The manifest gets the typed register+resolve facade, so a contributed service
 * can wire itself from `transport`/`captureStore`/… already in the container.
 */
export type ServiceManifest = (internal: ServiceRegistrar & ServiceResolver) => void;

// Process-global Carrier: a version-keyed slot on `globalThis.__BUGSEE__` holding
// the SDK's process-global singletons — currently the interceptor registry. Routing interceptor
// creation through it means that even if a bundler emits multiple copies of @bugsee/capture /
// @bugsee/core (mixed dep ranges, framework adapters), all copies WITHIN ONE SDK VERSION converge on
// the SAME interceptor instance — so a runtime global (fetch/console/...) is patched exactly once.
// Different SDK versions get separate slots so they coexist without fighting over the same global
// (the documented Sentry-carrier trade-off). The carrier is reached only via a `globalThis` cast (no
// node:/DOM imports), so core stays runtime-portable.

/** The SDK's own version — the carrier slot key. Distinct from the user-facing `sdkVersion` option. */
export const BUGSEE_SDK_VERSION = '0.1.0-beta.11';

const CARRIER_PROPERTY = '__BUGSEE__';

/** What a stale client handle needs of the client that owns the process blackout. */
export interface CarrierBlackoutOwner {
  /** Start the blackout on the owner (refused by the owner itself when it is not launched). */
  start(): void;
  /** Whether the owner is launched, i.e. a forwarded `start()` can take effect. */
  isLaunched(): boolean;
}

/** A process-global slot holding one SDK version's singletons. */
export interface BugseeCarrier {
  /** The SDK version this slot belongs to (=== its key in `__BUGSEE__`). */
  readonly version: string;
  /** Interceptor singletons keyed by interceptor `name` — one global patch per name. */
  readonly interceptors: Map<string, Interceptor<unknown>>;
  /** The process-global launched client (Bugsee is a per-process singleton); else undefined. */
  client?: unknown;
  /** The process lifecycle state; absent means {@link BugseeStatus.Stopped}. */
  status?: BugseeStatus;
  /**
   * On the DEFAULT (`globalThis`) slot only: the custom carrier host the last launch used, so a plain
   * `relaunch()` (which is not told the host) finds the client and the remembered launch there.
   */
  lastHost?: object;
  /** What the last launch that built a client leaves for `relaunch()`: the token + only the integration seams (never secrets or the full options). */
  lastLaunch?: { appToken: string; options: unknown };
  /**
   * The application's lifecycle listener (Android keeps ONE static listener). Process-level so that
   * Launching/Launched are observable by a listener registered before any client exists, and so it
   * survives `relaunch()` (a new client has a new emitter, but reads the same slot).
   */
  lifecycleListener?: LifecycleEventsListener | null;
  /** The delivery queue of that listener: shared by every emitter of the process, like the slot. */
  lifecycleDelivery?: LifecycleDeliveryState;
  /**
   * Whether a blackout is in force. Process-level, like mobile: a relaunch builds a new client, and
   * silently ending the blackout there would resume capture of a screen the app asked to hide.
   */
  blackout?: boolean;
  /**
   * The client that currently owns the process-wide blackout: the newest one created or launched on
   * this carrier. Only it may change {@link BugseeCarrier.blackout}; a stale handle's start is forwarded to it.
   */
  blackoutOwner?: CarrierBlackoutOwner;
  /** True while `relaunch()` is stopping the old client and building the new one (notify backlog handover). */
  relaunching?: boolean;
  /**
   * The application's route / view state (a `ScreenTracker`, typed `unknown` here: it is created by `screenTrackerFor`
   * in `./screen-state`). Process-level so a relaunch inherits it and the client and the platform's trace producer share
   * one instance. Deliberately NOT in {@link interceptors}: that map is "one global patch each", and this patches nothing.
   */
  screenTracker?: unknown;
  /**
   * Bumped each time a `relaunch()` attempt FAILS. A client that handed its notifications over records the
   * value when its stop() was issued; a hand-back that arrives after the value moved belongs to an attempt nobody
   * will complete, so it is dropped instead of parked on `globalThis` (user-identifying titles/e-mail).
   */
  relaunchEpoch?: number;
  /** Notifications the old client could not deliver, waiting for the client `relaunch()` builds. */
  notifyBacklog?: NotifyItem[];
  /**
   * The launched client that takes over notifications another client hands back: a late hand-back
   * after the new client already adopted the backlog goes straight to it instead of parking on the carrier.
   * `owner` is the registering client's own token, so a client never hands items to itself.
   */
  notifyAdopter?: { owner: object; adopt(items: NotifyItem[]): void };
  /**
   * The launch function an EDGE entry (`@bugsee/{sveltekit,astro,nuxt}/edge`) was installed with, so its
   * `relaunch()` re-runs the same seam by default. Typed `unknown` here (core does not know the
   * edge launch signature); owned by `@bugsee/vercel-edge`'s `rememberEdgeLaunch`.
   */
  edgeLaunch?: unknown;
  /** The launch currently being built (async platforms), so `relaunch()` can wait for it. */
  pendingLaunch?: Promise<unknown>;
  /**
   * The `relaunch()` in progress, published BEFORE it waits for a launch in flight or stops the old client (`stop()` frees the
   * client slot synchronously, so without it a plain `launch()` arriving during the stop drain found the slot free and built the
   * client the relaunch was about to build, with ITS options). A plain launch waits for it ({@link CarrierRelaunchClaim}); the
   * relaunch's own launch call is told apart by {@link BugseeCarrier.relaunchOwnLaunch}, which names ITS claim.
   */
  relaunchClaim?: CarrierRelaunchClaim;
  /** The claim of the relaunch whose own launch is being called, set only during the SYNCHRONOUS call: a launch that starts then is that relaunch, not a rival. */
  relaunchOwnLaunch?: CarrierRelaunchClaim;
  /**
   * Node: how many LIVE launches write into each on-disk subtree root, keyed by root path. On the
   * carrier (not module state) so the ESM and CJS copies of `@bugsee/node` count the same launches.
   */
  liveInstanceRoots?: Map<string, number>;
  /** Service manifests contributed by extensions / other packages; run against the launched container. */
  serviceManifests?: ServiceManifest[];
  /** Per-prefix id counters of {@link nextCarrierId}. */
  idCounters?: Map<string, number>;
}

type CarrierHost = { [CARRIER_PROPERTY]?: Record<string, BugseeCarrier> };

/**
 * Get (creating if absent) the carrier slot for this SDK version on `globalObj`. Idempotent: repeated
 * calls on the SAME global return the SAME slot — the mechanism by which duplicated module copies
 * share state. `globalObj` is injectable so tests pass a fresh object instead of the real globalThis.
 */
export function getCarrier(globalObj: object = PinnedGlobalThis): BugseeCarrier {
  const host = globalObj as CarrierHost;
  let registry = host[CARRIER_PROPERTY];
  if (registry === undefined) {
    // Null-prototype so a version string like `__proto__` can never pollute Object.prototype.
    registry = ObjectCreate(null) as Record<string, BugseeCarrier>;
    host[CARRIER_PROPERTY] = registry;
  }
  let slot = registry[BUGSEE_SDK_VERSION];
  if (slot === undefined) {
    slot = { version: BUGSEE_SDK_VERSION, interceptors: new Map() };
    registry[BUGSEE_SDK_VERSION] = slot;
  }
  return slot;
}

/**
 * Return the process-global interceptor registered under `name`, creating it via `factory()` on the
 * first request and storing it on the carrier. Subsequent calls (any module copy, same global +
 * version) return the SAME instance and do NOT invoke `factory` — so the runtime global is patched
 * once and the first caller's configuration wins.
 */
export function getOrCreateInterceptor<StageMap>(
  name: string,
  factory: () => Interceptor<StageMap>,
  globalObj: object = PinnedGlobalThis,
): Interceptor<StageMap> {
  const { interceptors } = getCarrier(globalObj);
  const existing = interceptors.get(name);
  if (existing !== undefined) {
    return existing as Interceptor<StageMap>;
  }
  const created = factory();
  interceptors.set(name, created as Interceptor<unknown>);
  return created;
}

/**
 * The next id of a per-realm sequence (`p1`, `p2`, ...): the counter lives on the carrier, so a stop() and a later launch() in the
 * same document never repeat an id (the interceptors' own counters live on their carrier singletons and behave the same way).
 */
export function nextCarrierId(prefix: string, globalObj: object = PinnedGlobalThis): string {
  const carrier = getCarrier(globalObj);
  carrier.idCounters ??= new Map<string, number>();
  const counters = carrier.idCounters;
  const next = (counters.get(prefix) ?? 0) + 1;
  counters.set(prefix, next);
  return `${prefix}${next}`;
}

/**
 * Contribute a {@link ServiceManifest} to the carrier — appended in contribution order. An extension /
 * framework adapter calls this (at module init or explicitly); the launched client runs it. Idempotent
 * only in that it appends; contributing the same manifest twice runs it twice (and a duplicate service
 * name then throws on the second registration — register each contract once).
 */
export function contributeServiceManifest(
  manifest: ServiceManifest,
  globalObj: object = PinnedGlobalThis,
): void {
  const carrier = getCarrier(globalObj);
  if (carrier.serviceManifests === undefined) {
    carrier.serviceManifests = [];
  }
  carrier.serviceManifests.push(manifest);
}

/** Every service manifest contributed to the carrier, in contribution order (empty if none). */
export function getServiceManifests(
  globalObj: object = PinnedGlobalThis,
): readonly ServiceManifest[] {
  return getCarrier(globalObj).serviceManifests ?? [];
}

/** The process-global launched client (Bugsee is a per-process singleton), or undefined if none. */
export function getCarrierClient<T = unknown>(globalObj: object = PinnedGlobalThis): T | undefined {
  return getCarrier(globalObj).client as T | undefined;
}

/** Set (or, with `undefined`, clear) the process-global launched client. */
export function setCarrierClient(client: unknown, globalObj: object = PinnedGlobalThis): void {
  getCarrier(globalObj).client = client;
}

/**
 * Clear the process-global client slot, but ONLY if it still holds `client`. A stale `stop()` (called
 * twice, or after a relaunch) must not evict the newer client that has since taken the slot.
 */
export function clearCarrierClient(client: unknown, globalObj: object = PinnedGlobalThis): void {
  const carrier = getCarrier(globalObj);
  if (carrier.client === client) {
    carrier.client = undefined;
  }
}

/** The process lifecycle state (Stopped until a launch begins). */
export function getCarrierStatus(globalObj: object = PinnedGlobalThis): BugseeStatus {
  return getCarrier(globalObj).status ?? BugseeStatus.Stopped;
}

/** Record the process lifecycle state. */
export function setCarrierStatus(status: BugseeStatus, globalObj: object = PinnedGlobalThis): void {
  getCarrier(globalObj).status = status;
}

/**
 * The process lifecycle state a top-level `getStatus()` reports: the launched client's own state when
 * there is one (so a killed SDK reads Stopped), else the carrier's (Launching during an async launch,
 * Stopping while the previous client drains, Stopped otherwise).
 */
export function getProcessStatus(globalObj: object = PinnedGlobalThis): BugseeStatus {
  const client = getCarrierClient<{ getStatus(): BugseeStatus }>(globalObj);
  return client !== undefined ? client.getStatus() : getCarrierStatus(globalObj);
}

/**
 * The launch options a carrier slot retains for `relaunch()`. Two kinds, both of which say WHERE and HOW the
 * SDK lives in this process rather than WHAT it should capture:
 *
 *  - INTEGRATION SEAMS (transport, carrier host, time source, stores, runtime handles, the error sink);
 *  - DEPLOYMENT IDENTITY (endpoint, app id/version/build, platform type, persistence and recovery, the
 *    tenant partitioning, the runtime scope handles). A relaunch that forgot these would upload to the
 *    DEFAULT production endpoint (a data-residency breach) and under the wrong app version.
 *
 * Everything else (host Bugsee options, identifiers, tokens other than the app token) is deliberately NOT
 * kept, so a relaunch without options starts from the defaults like Android and iOS. The slot sits on
 * `globalThis` next to the client itself, which already exposes more than these. Note that it therefore pins
 * the kept objects (transport, stores, `window`/`document`, `indexedDB`...) for the life of the process, after
 * the client that used them is gone: accepted, and the reason secrets and the full options are never kept.
 *
 * This list is the SINGLE source of truth: a table test in `@bugsee/bugsee` requires every launch option of
 * every platform to be classified as kept (here) or reset (listed in that test), so a new option cannot be
 * forgotten.
 */
export const RELAUNCH_KEPT_OPTIONS: readonly string[] = [
  // integration seams
  'transport',
  'carrier',
  'clock',
  'scheduler',
  'captureStore',
  'bundleStore',
  'capturedDataStore',
  'dataDir',
  'dataRootBase',
  'systemProbe',
  'cpuProfiler',
  'hangWatchdogFactory',
  'systemMetricsSampler',
  'requestContextStore',
  'triggerPipeline',
  'reportSnapshots',
  'fileEncoders',
  'streamEncoders',
  'hardwareExtras',
  'process',
  'window',
  'document',
  'locks',
  'indexedDB',
  'deleteDrainedLegacyDatabases', // a deployment's storage-hygiene policy
  'storageBuckets',
  'deviceIdEnv',
  'onError',
  'asyncLocalStorage',
  'globalScope',
  'globalTarget',
  'global',
  'logger',
  'captureWriter',
  'serverInterceptor',
  'serverInstrumentations',
  'appRoot',
  'appStartTimeMs',
  'hostOwnedTraces',
  // redaction hooks: forgetting one is a FAIL-OPEN privacy regression (the defaults keep the built-in
  // sanitizer, but whatever the application added on top would silently stop applying)
  'breadcrumbFilter',
  'urlSanitizer',
  'logFilter',
  'networkFilter',
  'reportHandler',
  // deployment identity
  'endpoint',
  'appId',
  'appVersion',
  'appBuild',
  'bindings', // edge env (version/build source): kept on relaunch, as an identity-only copy (see identityOnlyBindings), else the version falls back to 0.0.0
  'appIdentitySource',
  'platformType',
  'sdkVersion',
  'runtimeVersion',
  'deviceId',
  'persist',
  'recover',
  'partitionCaptureByTenant',
  'maxTenantPartitions',
];

/**
 * The host's `bindings` (Cloudflare's whole per-deployment `env`: secrets, KV/DO/R2 handles, vars) reduced to the only
 * keys the SDK reads for the app identity, so a relaunch keeps its version without the carrier (a process-global) holding
 * every binding. `CF_VERSION_METADATA` is narrowed to its `tag` and `id`.
 */
const identityOnlyBindings = (bindings: unknown): Record<string, unknown> | undefined => {
  if (typeof bindings !== 'object' || bindings === null) {
    return undefined;
  }
  const source = bindings as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const key of ['BUGSEE_APP_VERSION', 'BUGSEE_APP_BUILD']) {
    if (source[key] !== undefined) {
      kept[key] = source[key];
    }
  }
  const metadata = source.CF_VERSION_METADATA;
  if (typeof metadata === 'object' && metadata !== null) {
    const { tag, id } = metadata as { tag?: unknown; id?: unknown };
    kept.CF_VERSION_METADATA = {
      ...(tag !== undefined && { tag }),
      ...(id !== undefined && { id }),
    };
  }
  return kept;
};

/** Remember the token and the integration seams of a launch that built a client, for `relaunch()`. */
export function setCarrierLastLaunch(
  appToken: string,
  options: unknown,
  globalObj: object = PinnedGlobalThis,
): void {
  const retained: Record<string, unknown> = {};
  if (typeof options === 'object' && options !== null) {
    for (const key of RELAUNCH_KEPT_OPTIONS) {
      const raw = (options as Record<string, unknown>)[key];
      const value = key === 'bindings' ? identityOnlyBindings(raw) : raw;
      if (value !== undefined) {
        retained[key] = value;
      }
    }
  }
  getCarrier(globalObj).lastLaunch = { appToken, options: retained };
  // Remember the custom host on the default slot, so a plain relaunch() can find it.
  const host = retained.carrier;
  getCarrier().lastHost =
    typeof host === 'object' && host !== null && host !== PinnedGlobalThis ? host : undefined;
}

/**
 * The internal aggregated object (the singleton client's service resolver) for in-process consumers —
 * e.g. the capture pipeline resolving services without importing the Client. Undefined until launched.
 */
export function getInternal(globalObj: object = PinnedGlobalThis): ServiceResolver | undefined {
  return getCarrierClient<ServiceResolver>(globalObj);
}

/**
 * The process-global redaction filters (the singleton client's `filters` service), for the capture
 * pipeline to read live. Undefined when no client is launched (capture then applies defaults).
 */
export function getFilters(globalObj: object = PinnedGlobalThis): FilterStore | undefined {
  return getInternal(globalObj)?.getService(FiltersToken);
}

// Lifecycle state of SEALED carriers. Module-private on purpose: a property on the carrier is page-
// reachable in a WebView (the carrier is `window.__BUGSEE__`), and a listener there both observes the session
// and receives events page script could forge. A WebView normally runs one self-contained bundle, so one module copy
// holds this (a second evaluation in the same document holds its own, see sealCarrierLifecycleSlot); node/browser never seal and keep the cross-copy carrier slot.
const SEALED_LIFECYCLE = new WeakMap<
  BugseeCarrier,
  { listener: LifecycleEventsListener | null; delivery: LifecycleDeliveryState }
>();

/**
 * Take the lifecycle listener slot and its delivery queue OFF the carrier object into module-private state,
 * leaving read-only accessors (no setter, non-configurable) in their place so a write from page script
 * throws (strict) or is ignored (sloppy) and a read sees nothing. Anything already on the carrier is DISCARDED (it is page-writable, so untrusted).
 * Idempotent, also ACROSS module copies: a second copy of the bundle in the same document (a user script that ran again, a re-injection) has
 * an empty module-private state while the shared carrier already holds the first copy's accessors, so it starts its own private state and
 * leaves an accessor of the sealed shape (own, non-configurable, getter, no setter) in place instead of redefining it (which throws). Anything
 * else that is non-configurable (a page plant) is not mistaken for that shape and still throws as before.
 * The owner keeps using {@link getCarrierLifecycleSlot} / {@link setProcessLifecycleEventsListener}.
 */
export function sealCarrierLifecycleSlot(globalObj: object = PinnedGlobalThis): void {
  const carrier = getCarrier(globalObj);
  if (SEALED_LIFECYCLE.has(carrier)) {
    return;
  }
  SEALED_LIFECYCLE.set(carrier, {
    // Never adopt prior carrier values: the carrier is page-reachable, so a listener/queue found there may be
    // PLANTED by page script before the host launched. Sealing starts from empty state.
    listener: null,
    delivery: { queue: [], delivering: false },
  });
  for (const key of ['lifecycleListener', 'lifecycleDelivery'] as const) {
    const existing = ObjectGetOwnPropertyDescriptor(carrier, key);
    if (
      existing !== undefined &&
      existing.configurable === false &&
      typeof existing.get === 'function' &&
      existing.set === undefined
    ) {
      continue; // sealed by another copy of this module: its accessor already hides the slot from the page
    }
    ObjectDefineProperty(carrier, key, {
      get: () => undefined,
      enumerable: false,
      configurable: false,
    });
  }
}

/** The carrier's lifecycle-listener slot, in the shape the lifecycle emitter reads and writes. */
export function getCarrierLifecycleSlot(
  globalObj: object = PinnedGlobalThis,
): LifecycleListenerSlot {
  const carrier = getCarrier(globalObj);
  const sealed = SEALED_LIFECYCLE.get(carrier);
  if (sealed !== undefined) {
    return {
      delivery: sealed.delivery,
      get: () => sealed.listener,
      set: (listener) => {
        sealed.listener = listener;
      },
    };
  }
  carrier.lifecycleDelivery ??= { queue: [], delivering: false };
  return {
    delivery: carrier.lifecycleDelivery,
    get: () => carrier.lifecycleListener ?? null,
    set: (listener) => {
      carrier.lifecycleListener = listener;
    },
  };
}

/**
 * Install the process-level lifecycle listener (replacing any previous one; `null` clears it). Callable
 * BEFORE `launch()`, so Launching and Launched are observable, and it survives `relaunch()`.
 */
export function setProcessLifecycleEventsListener(
  listener: LifecycleEventsListener | null,
  globalObj: object = PinnedGlobalThis,
): void {
  getCarrierLifecycleSlot(globalObj).set(listener);
}

/** Whether a blackout is in force process-wide. */
export function getCarrierBlackout(globalObj: object = PinnedGlobalThis): boolean {
  return getCarrier(globalObj).blackout === true;
}

/** Record the process-wide blackout state. */
export function setCarrierBlackout(active: boolean, globalObj: object = PinnedGlobalThis): void {
  getCarrier(globalObj).blackout = active;
}

/** The client that owns the process-wide blackout, if any client was ever created on this carrier. */
export function getCarrierBlackoutOwner(
  globalObj: object = PinnedGlobalThis,
): CarrierBlackoutOwner | undefined {
  return getCarrier(globalObj).blackoutOwner;
}

/** Make `owner` the client that owns the process-wide blackout (the newest created or launched wins). */
export function claimCarrierBlackoutOwner(
  owner: CarrierBlackoutOwner,
  globalObj: object = PinnedGlobalThis,
): void {
  getCarrier(globalObj).blackoutOwner = owner;
}

/** The launch that is still being built (async platforms), if any. */
export function getCarrierPendingLaunch(
  globalObj: object = PinnedGlobalThis,
): Promise<unknown> | undefined {
  return getCarrier(globalObj).pendingLaunch;
}

/** Record (or, with `undefined`, clear) the launch that is still being built. */
export function setCarrierPendingLaunch(
  pending: Promise<unknown> | undefined,
  globalObj: object = PinnedGlobalThis,
): void {
  getCarrier(globalObj).pendingLaunch = pending;
}

/** A `relaunch()` in progress, as a plain `launch()` sees it. */
export interface CarrierRelaunchClaim {
  /** Settles (never rejects) when the relaunch ended, successfully or not. */
  readonly done: Promise<void>;
  /**
   * The client the relaunch is stopping, once known. A SYNCHRONOUS launch cannot wait for the relaunch, so it hands this
   * (stopped, or stopping) client back as the ignored repeat, the way Android refuses a launch made during a relaunch's stop.
   */
  previous?: unknown;
  /** False once the relaunch ended. Internal: lets a release restore the claim this one replaced. */
  open: boolean;
  /** The claim this one replaced on the carrier (an overlapping relaunch); restored when this one ends while that one is still open. */
  readonly replaced?: CarrierRelaunchClaim;
}

/**
 * Publish a relaunch claim on the carrier. `release()` ends it (idempotent) and wakes every launch that waited for it. If this claim
 * is the published one, the claim it REPLACED (an overlapping relaunch still draining) is published again, so a second relaunch ending
 * (a failed one included) never drops the first one's protection; a replaced claim that already ended is skipped.
 */
export function openCarrierRelaunchClaim(globalObj: object = PinnedGlobalThis): {
  readonly claim: CarrierRelaunchClaim;
  release(): void;
} {
  let wake!: () => void;
  const done = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const carrier = getCarrier(globalObj);
  const claim: CarrierRelaunchClaim = {
    done,
    open: true,
    ...(carrier.relaunchClaim !== undefined ? { replaced: carrier.relaunchClaim } : {}),
  };
  carrier.relaunchClaim = claim;
  return {
    claim,
    release: () => {
      claim.open = false;
      if (carrier.relaunchClaim === claim) {
        let older = claim.replaced;
        while (older !== undefined && !older.open) older = older.replaced;
        carrier.relaunchClaim = older;
      }
      wake();
    },
  };
}

/**
 * The claim of the relaunch whose OWN launch call is running right now (synchronously), else `undefined`. It is the claim that relaunch
filed, NOT whatever claim is on top of the carrier (an overlapping relaunch's may be). A launch captures it at entry
 * and passes it to {@link getForeignCarrierRelaunchClaim} for every later check: own-ness is a property of the claim, not of the call
 * stack, because the launch waits (awaits) and must still not take its own claim for a rival's.
 */
export function getCarrierOwnRelaunchClaim(
  globalObj: object = PinnedGlobalThis,
): CarrierRelaunchClaim | undefined {
  const carrier = getCarrier(globalObj);
  return carrier.relaunchOwnLaunch;
}

/**
 * The relaunch a plain `launch()` must defer to: `undefined` when none is in progress, while the relaunch's own launch call is running
 * synchronously, and, given `own` (what {@link getCarrierOwnRelaunchClaim} answered at the launch's entry), for that claim.
 */
export function getForeignCarrierRelaunchClaim(
  globalObj: object = PinnedGlobalThis,
  own?: CarrierRelaunchClaim,
): CarrierRelaunchClaim | undefined {
  const carrier = getCarrier(globalObj);
  if (carrier.relaunchOwnLaunch !== undefined) return undefined;
  return carrier.relaunchClaim === own ? undefined : carrier.relaunchClaim;
}

/** Run the relaunch's own launch call, marked as that relaunch's (`claim`) for the SYNCHRONOUS part of it (what it reads before its first await). */
export function runOwnRelaunchLaunch<T>(
  globalObj: object,
  call: () => T,
  claim: CarrierRelaunchClaim,
): T {
  const carrier = getCarrier(globalObj);
  const outer = carrier.relaunchOwnLaunch;
  carrier.relaunchOwnLaunch = claim;
  try {
    return call();
  } finally {
    carrier.relaunchOwnLaunch = outer;
  }
}

/** Whether `relaunch()` is in progress on this carrier (the old client hands its notify backlog over). */
export function getCarrierRelaunching(globalObj: object = PinnedGlobalThis): boolean {
  return getCarrier(globalObj).relaunching === true;
}

/** The failed-relaunch counter a notify hand-over is tied to. */
export function getCarrierRelaunchEpoch(globalObj: object = PinnedGlobalThis): number {
  return getCarrier(globalObj).relaunchEpoch ?? 0;
}

/** Record that a `relaunch()` attempt failed: every hand-over issued before now is stale. */
export function bumpCarrierRelaunchEpoch(globalObj: object = PinnedGlobalThis): void {
  const carrier = getCarrier(globalObj);
  carrier.relaunchEpoch = (carrier.relaunchEpoch ?? 0) + 1;
}

/** Mark `relaunch()` in progress (or finished). */
export function setCarrierRelaunching(active: boolean, globalObj: object = PinnedGlobalThis): void {
  getCarrier(globalObj).relaunching = active;
}
