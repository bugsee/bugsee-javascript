import type { Bugsee } from '@bugsee/browser';
import {
  asInternalClient,
  captureCallSiteStack,
  getCarrierClient,
  getCarrierPendingLaunch,
  guarded,
  type InternalLogExceptionOptions,
  isErrorLike,
  neverThrow,
  plainRejectionValue,
  rejectionLabel,
  rejectionOf,
  unlocatedRejectionLine,
} from '@bugsee/core';
import type { PerformanceApi } from '@bugsee/performance';
import { BugseeOption } from '@bugsee/protocol';
import { readCallerOptions, reportGuarded } from '@bugsee/util';

// Re-exported so each adapter can contain its OWN pre-report work (component-name lookup, route extraction)
// without taking a direct @bugsee/core dependency — those run inside the same host seam and carry the same
// hazard as the report itself.
export {
  guarded,
  isErrorLike,
  neverThrow,
  plainRejectionValue,
  rejectionLabel,
  rejectionOf,
  unlocatedRejectionLine,
};

// Shared plumbing for the web framework adapters (@bugsee/react / vue / svelte / angular / solid). Each
// adapter layers its framework-specific error context (component stack / name / unwrap / labels) + route-
// pattern extraction on top of these three primitives, so the carrier-client resolution, the `logException`
// call (+ mechanism/labels), and the performance naming seam live in ONE place instead of duplicated 5×.

/** Capture mechanism for an adapter error report (the `logException` mechanism vocabulary). */
export type AdapterMechanism = NonNullable<InternalLogExceptionOptions['mechanism']>;

/** Base options shared by every adapter entry point. */
export interface AdapterClientOptions {
  /** Resolve the client. Default: the process-singleton carrier client. Injectable for tests. */
  getClient?: () => Bugsee | undefined;
  /** Where an SDK-internal failure at this host boundary is reported. Never rethrown into the framework. */
  onError?: (error: unknown) => void;
}

export interface ReportErrorOptions extends AdapterClientOptions {
  /**
   * Capture mechanism (a framework hook label such as `angular.error_handler`, or `unhandledrejection`). Default `uncaught` (a detected, flood-controlled
   * mechanism: a report with no label of its own must still be limited like a window error). Every adapter passes its own label.
   */
  mechanism?: AdapterMechanism;
  /**
   * Whether the application supplied a recovery path for this error (an error boundary that renders a fallback, a chained app handler).
   * Default `false`: the framework only logged it, so the report is an `error` with `crash.json` `handled: false` (what an unhandled
   * rejection already is; the worker's signature input matches a window `error`'s). `true` files `handled: true`. Never a crash type.
   * Ignored for the `unhandledrejection` mechanism, whose handled flag is the `reportUnhandledRejectionsAsHandled` launch option.
   */
  handled?: boolean;
  /** Searchable issue labels (e.g. a framework's component name / error-info). */
  labels?: string[];
  /**
   * The adapter's PUBLIC entry function. For a value with no stack of its own (a thrown string, a plain object) the report's location
   * is the application's call site: every frame up to and including this function is dropped, so the frames the backend groups on are
   * the application's, not the SDK's. Defaults to {@link reportError} itself; an adapter that wraps it passes its own entry.
   */
  callSiteBoundary?: (...args: never[]) => unknown;
  /**
   * A call-site stack the adapter already captured (see `captureCallSiteStack`). For an entry that HOLDS the work before calling
   * {@link reportError} (a launch in flight, an `await`): by then the application's frames are gone, so it captures at call time and passes it.
   */
  callSiteStack?: string;
  /** Lines added to the report description (e.g. the component stack of a value that cannot carry a `cause`). */
  extraDescription?: string;
  /**
   * THIS report's display-only context (a component stack, as an Error): shown after the error's chain. Passed with the report so a
   * report held across a launch in flight shows its own, never one attached to the same instance for another report meanwhile.
   */
  displayContext?: Error;
}

/** Options for the route-naming seam (just the client resolver). */
export type RouteNamingOptions = AdapterClientOptions;

const defaultGetClient = (): Bugsee | undefined => getCarrierClient<Bugsee>();

/** The options every entry reads (each once, guarded: review round 19, item 6). */
const CLIENT_OPTION_KEYS = ['getClient', 'onError'] as const;
const REPORT_OPTION_KEYS = [
  ...CLIENT_OPTION_KEYS,
  'mechanism',
  'handled',
  'labels',
  'callSiteBoundary',
  'callSiteStack',
  'extraDescription',
  'displayContext',
] as const;

/** The client from an OPTION's resolver (the carrier when none): a resolver that throws, throws, for the entry to tell its `onError`. */
const resolveOrThrow = (getClient: (() => Bugsee | undefined) | undefined): Bugsee | undefined =>
  (getClient ?? defaultGetClient)();

/**
 * Resolve the launched client: the injected `getClient`, else the process-singleton carrier. Never throws: an argument that is not a
 * function is ignored (the carrier answers), and a resolver that throws resolves nothing.
 */
export function resolveClient(getClient?: () => Bugsee | undefined): Bugsee | undefined {
  try {
    return (typeof getClient === 'function' ? getClient : defaultGetClient)();
  } catch {
    return undefined;
  }
}

/**
 * Will the browser's window `unhandledrejection` path file a rejection for this client? It is registered only with `detectCrashes` on, and
 * it applies the same ignore / veto / flood policies a `logException` does, so when it is on, its decision (file or drop) IS the decision.
 * False with an injected resolver that yields no client, or options that cannot be read: the caller then reports for itself. True while a
 * launch is in flight on the default resolver (the early buffer replays the window event, and our own report is held for the launch too).
 */
export function detectsWindowRejections(getClient?: () => Bugsee | undefined): boolean {
  const client = resolveClient(getClient);
  // A launch in flight on the default resolver: the browser's early buffer is already recording, and replays the window event.
  if (client === undefined)
    return getClient === undefined && getCarrierPendingLaunch() !== undefined;
  try {
    return client.getLaunchOptions()[BugseeOption.DetectCrash] !== false;
  } catch {
    return false;
  }
}

/** The most deliveries held across ONE pending launch. A launch settles in well under a second, so this is
 *  generous for a first-render error burst yet bounds a pathological render loop. */
const MAX_PRE_LAUNCH_BACKLOG = 50;
let preLaunchBacklog = 0;
/** Latest call number per "last one wins" feed (route, view): a held value must not overwrite a newer one. */
const latestCall = new Map<string, number>();
let callCounter = 0;

/**
 * Run `task` with the launched client; when there is none YET but a launch is in flight on the process
 * carrier, hold it and run it (in order) once the launch settles with a client. This is the ONE place the
 * pre-launch gap is closed for every adapter: `launch()` is async and an app that renders / mounts /
 * hydrates straight after an un-awaited `launch(token)` throws before the carrier client exists, which
 * used to drop the error (and the landing route) silently.
 *
 * Only the default (carrier) resolver buffers: an injected `getClient` stays exactly synchronous. Held work
 * is bounded, in order, dropped when the launch ends without a client, and contained like the sync path.
 * `onDropped` is told, once, when the task will never run (no client and nothing to hold it for, the backlog full, the launch
 * ended without a client, or a newer "latest wins" call superseded it), so a caller can undo work it did for the task at call time.
 */
export function runWithClient(
  givenOptions: AdapterClientOptions,
  task: (client: Bugsee) => void,
  latestWinsKey?: string,
  onDropped?: () => void,
): void {
  // Read once, guarded: a hostile options argument is ignored (and what of it could not be read is told), never thrown into the host.
  const options = readCallerOptions<AdapterClientOptions>(
    'runWithClient',
    givenOptions,
    CLIENT_OPTION_KEYS,
  );
  const call = ++callCounter;
  // Only a call that actually RUNS or is HELD may supersede an earlier held one; a call dropped by the cap, the
  // injected resolver or the absence of a pending launch delivers nothing and must not cancel a held value.
  const claim = (): void => {
    if (latestWinsKey !== undefined) latestCall.set(latestWinsKey, call);
  };
  const drop = (): void => {
    if (onDropped !== undefined) neverThrow(onDropped, options.onError);
  };
  let client: Bugsee | undefined;
  try {
    client = resolveOrThrow(options.getClient);
  } catch (error) {
    reportGuarded(options.onError, error); // the resolver is the caller's: told, and the task will never run
    drop();
    return;
  }
  // With the client present and nothing held, run now. With work still held (the launch just settled, its
  // delivery waits one macrotask) a new call queues BEHIND it, so reports are never reordered. The backlog cap is an admission limit for calls made WITHOUT a client; once the client exists a call is always queued (never dropped, never overtaking).
  const queueBehindHeld =
    client !== undefined && options.getClient === undefined && preLaunchBacklog > 0;
  if (client !== undefined && !queueBehindHeld) {
    claim();
    neverThrow(() => task(client), options.onError);
    return;
  }
  if (
    options.getClient !== undefined ||
    (!queueBehindHeld && preLaunchBacklog >= MAX_PRE_LAUNCH_BACKLOG)
  ) {
    drop();
    return;
  }
  const pending = getCarrierPendingLaunch() ?? (queueBehindHeld ? Promise.resolve() : undefined);
  if (pending === undefined) {
    drop();
    return;
  }
  claim();
  preLaunchBacklog++;
  const deliver = (): void => {
    preLaunchBacklog--;
    neverThrow(() => {
      const ready = resolveOrThrow(undefined);
      // superseded by a newer "latest wins" call, or the launch ended without a client
      if (
        (latestWinsKey !== undefined && latestCall.get(latestWinsKey) !== call) ||
        ready === undefined
      ) {
        drop();
        return;
      }
      task(ready);
    }, options.onError);
  };
  // One macrotask after the launch settles: the umbrella (`@bugsee/bugsee`) wires the performance extension in the
  // microtasks that follow the client's creation, and held work (a route name feeds `ext('performance')`) must see it.
  const settled = (): void => {
    setTimeout(deliver, 0);
  };
  pending.then(settled, settled);
}

/** True when a report made now will reach a client: one exists, or (default resolver only) a launch is in flight
 *  and will deliver the held work. For an adapter that must do pre-report work on the error (linking a component
 *  stack) at CALL time, ahead of whatever else files the same instance, yet leave it untouched with no SDK. */
export function hasClientOrPendingLaunch(givenOptions: AdapterClientOptions = {}): boolean {
  const options = readCallerOptions<AdapterClientOptions>(
    'hasClientOrPendingLaunch',
    givenOptions,
    CLIENT_OPTION_KEYS,
  );
  let client: Bugsee | undefined;
  try {
    client = resolveOrThrow(options.getClient);
  } catch {
    return false; // a resolver that throws reaches no client (the report that follows tells `onError` when it meets it)
  }
  return (
    client !== undefined ||
    (options.getClient === undefined && getCarrierPendingLaunch() !== undefined)
  );
}

const tryGetPerf = (client: Bugsee): PerformanceApi | undefined => {
  try {
    return client.ext('performance');
  } catch {
    return undefined; // the performance extension is not registered (performanceMonitoring off)
  }
};

/** The launched client's performance extension (`ext('performance')`) — for adapters that record spans on
 *  the active transaction (e.g. the React Profiler). Undefined when the SDK / performance ext is absent. */
export function getPerformanceApi(
  getClient?: () => Bugsee | undefined,
): PerformanceApi | undefined {
  const client = resolveClient(getClient);
  return client === undefined ? undefined : tryGetPerf(client);
}

/** {@link getPerformanceApi} for an entry that reads `getClient` from its options: a resolver that throws, throws (for its `onError`). */
export function performanceApiOrThrow(
  getClient: (() => Bugsee | undefined) | undefined,
): PerformanceApi | undefined {
  const client = resolveOrThrow(getClient);
  return client === undefined ? undefined : tryGetPerf(client);
}

/**
 * Report an (already framework-preprocessed) error to the launched client. A no-op when no SDK is launched.
 *
 * Contained. This runs INSIDE the host framework's error seam — the one place whose purpose is to
 * make an error survivable — so an SDK-internal failure here did two things at once: it escaped into the
 * framework, and it stopped the customer's own handler from ever running. Measured against real Vue, that
 * turned a fully-recovered mount into a throw out of `app.mount()` and an empty DOM.
 * `neverThrow` also attaches a rejection
 * handler to `logException`'s promise, so the fire-and-forget call cannot surface as an unhandled rejection
 * in the host either.
 */
export function reportError(error: unknown, givenOptions: ReportErrorOptions = {}): void {
  // Each option read ONCE, guarded (review round 19, item 6): `reportError(err, null)`, a revoked Proxy or a throwing getter threw
  // synchronously into the framework's error seam. What cannot be read is ignored and told to `onError`; the report is still sent.
  const options = readCallerOptions<ReportErrorOptions>(
    'reportError',
    givenOptions,
    REPORT_OPTION_KEYS,
  );
  // Captured NOW, before the report is delivered: a report can be HELD until a launch in flight settles, and by then the application's
  // frames are gone. For every value (round 17): an Error carries where it was thrown, unless its stack was stripped, and then this is
  // what locates it (never this SDK function); an Error with frames of its own never reads it.
  const callSiteStack =
    options.callSiteStack ?? captureCallSiteStack(options.callSiteBoundary ?? reportError);
  const handled = options.handled === true;
  const mechanism = options.mechanism ?? 'uncaught';
  neverThrow(() => {
    runWithClient(options, (client) => {
      neverThrow(
        () =>
          asInternalClient(client).logException(error, {
            mechanism,
            // unhandled: an `error` report with handled: false (never the crash type); a rejection's flag is the client's option
            ...(!handled && mechanism !== 'unhandledrejection' ? { unhandled: true } : {}),
            detected: true, // a framework hook's report: flood-controlled like a window error (the app's own logException is not)
            ...(options.labels !== undefined ? { labels: options.labels } : {}),
            ...(callSiteStack !== undefined ? { callSiteStack } : {}),
            ...(options.extraDescription !== undefined
              ? { extraDescription: options.extraDescription }
              : {}),
            ...(options.displayContext !== undefined
              ? { displayContext: options.displayContext }
              : {}),
          }),
        options.onError,
      );
    });
  }, options.onError);
}

/** Resolve the client's `method` when it exists. A client from another copy of the SDK that predates `setRoute` /
 *  `setView` lacks it: the adapter then simply has nothing to feed, and must not report an error on every navigation. */
const clientMethod = <K extends 'setRoute' | 'setView'>(
  client: Bugsee,
  name: K,
): Bugsee[K] | undefined => (typeof client[name] === 'function' ? client[name] : undefined);

/**
 * Report the route the user is on, as the router's PATTERN (`/users/:id`): feeds the `route` trace (`client.setRoute`) and
 * refines the active navigation transaction's name via the performance naming seam. The two feeds are independent (either
 * may be absent: no performance extension, or an older client without `setRoute`). A no-op when no SDK is launched: a
 * navigation reported before a client exists is DROPPED, not held. This is a public export (re-exported by every
 * adapter), so a direct caller of `setRouteName` now writes the `route` trace too.
 * Callers pass COMMITTED navigations only (a held `route` would otherwise record a route the user never reached).
 */
export function setRouteName(name: string, givenOptions: RouteNamingOptions = {}): void {
  const options = readCallerOptions<RouteNamingOptions>(
    'setRouteName',
    givenOptions,
    CLIENT_OPTION_KEYS,
  );
  // Contained for the same reason `reportError` is: this runs from a host callback (a router subscription,
  // a navigation hook), and `getClient` is a public option that can throw. The rule is "every
  // host-facing entry point", and this one was missed in the first pass.
  // The client is resolved ONCE per call (a hot path: every navigation), and the two feeds are independent.
  neverThrow(() => {
    runWithClient(
      options,
      (client) => {
        neverThrow(() => {
          tryGetPerf(client)?.setRouteName(name);
        }, options.onError);
        neverThrow(() => {
          clientMethod(client, 'setRoute')?.call(client, name);
        }, options.onError);
      },
      'latest-route',
    );
  }, options.onError);
}

/**
 * Names that are a framework's WRAPPER, never the page: `wrap` is what solid-js `lazy()` returns,
 * `AsyncComponentWrapper` what Vue's `defineAsyncComponent` returns, and `Navigate` / `RequireAuth` / `Outlet` /
 * `Suspense` / `Fragment` / `ProtectedRoute` / `PrivateRoute` / `AuthGuard` / `RouteGuard` / `Layout` are the usual
 * element types of a React route that only redirects, guards or lays out. Reporting one would be a fabricated view name.
 * Known limit: the page behind a Vue `defineAsyncComponent` or a React `lazy` is not recovered (that needs private
 * fields, `__asyncResolved` / `_payload._result`), so such a route writes no `view`. The list is a floor, not a guarantee: an application's own guard component has
 * a name nothing here can know, which is why `client.setView` is the only reliable source.
 */
const WRAPPER_VIEW_NAMES: ReadonlySet<string> = new Set([
  'wrap',
  'AsyncComponentWrapper',
  'Navigate',
  'RequireAuth',
  'Outlet',
  'Suspense',
  'Fragment',
  'ProtectedRoute',
  'PrivateRoute',
  'AuthGuard',
  'RouteGuard',
  'Layout',
  'anonymous',
  'Anonymous',
]);

/** True when `name` is usable as a `view` name: a string that is not empty, not one or two characters (the mark of a
 *  minified class or function name) and not a known framework wrapper name. A heuristic, as the spec says: the
 *  application's own `setView` is the only guaranteed source. */
export function isObtainableViewName(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 2 && !WRAPPER_VIEW_NAMES.has(name.trim());
}

/**
 * Report the view (component) the user is looking at, as the `view` trace: `client.setView({ name, type })`, where `type`
 * is the adapter id. BEST EFFORT: a name that is empty or looks minified writes NOTHING (never a fabricated name, never
 * the route in its place; the previous view then stays held: a known spec question). A no-op when no SDK is launched.
 */
export function setViewName(
  name: unknown,
  type: string,
  givenOptions: AdapterClientOptions = {},
): void {
  if (!isObtainableViewName(name)) return;
  const options = readCallerOptions<AdapterClientOptions>(
    'setViewName',
    givenOptions,
    CLIENT_OPTION_KEYS,
  );
  neverThrow(() => {
    runWithClient(
      options,
      (client) => {
        neverThrow(() => {
          clientMethod(client, 'setView')?.call(client, { name: name.trim(), type });
        }, options.onError);
      },
      'latest-view',
    );
  }, options.onError);
}
