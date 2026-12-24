import { ObjectIs } from '@bugsee/util';
import {
  type AdapterClientOptions,
  detectsWindowRejections,
  isErrorLike,
  neverThrow,
  plainRejectionValue,
  readCallerOptions,
  rejectionLabel,
  rejectionOf,
  reportError,
  unlocatedRejectionLine,
} from '@bugsee/web-adapter';

// Unhandled promise rejections under zone.js (Angular's default change-detection runtime).
//
// zone.js replaces the global `Promise` with `ZoneAwarePromise`, so a rejection nobody handled never becomes
// the browser's native `unhandledrejection` event. zone.js ends it itself (`api.microtaskDrainDone`):
//   1. the rejection is thrown inside the zone it belongs to (`zone.runGuarded`). Inside NgZone that reaches
//      Angular's `ErrorHandler`, where `reportAngularError` recognises the wrapper (`isWrapper`) and reports it through `report` below as a
//      rejection (so `reportUnhandledRejectionsAsHandled` applies); in the root zone or a zone forked
//      outside Angular nothing handles it and it is rethrown to zone.js;
//   2. zone.js logs it (`console.error('Unhandled Promise rejection: …')`) and calls
//      `Zone.__zone_symbol__unhandledPromiseRejectionHandler(e)`. Its own handler (browser patch
//      `PromiseRejectionEvent`) builds `new PromiseRejectionEvent('unhandledrejection', { promise: e.promise,
//      reason: e.rejection })` and dispatches it to the window listeners registered through zone.
//      Since zone.js 0.15/0.16 `e` is the RAW rejection (no wrapper) unless the app sets
//      `__zone_symbol__DISABLE_WRAPPING_UNCAUGHT_PROMISE_REJECTION = false`: `e.promise` is undefined, the
//      constructor throws and zone.js swallows it. No window listener ever hears of the rejection, so the SDK's
//      detector never sees it (measured with zone.js 0.16.3 on Chromium, Firefox and WebKit).
//
// In the wrapping mode `e` is `{ rejection, promise, zone, task }`; the observer reports `e.rejection`. zone.js's own dispatch THROWS
// in every engine there (0.16.3: `ZoneTask.invokeTask` is called with the event as the task: `task.zone is undefined`), yet Chromium
// and WebKit still deliver a window `unhandledrejection` one task LATER (Firefox never does), so no synchronous probe can tell whether
// the window will hear of it. The observer therefore reports it (never loses it on Firefox), after a short wait in some cases (below). An Error is the same
// object on both paths, which core reports once. Any other reason in the wrapping mode (zone.js before 0.14.2, so Angular 16, wraps by default; later versions only when asked) core cannot dedupe by
// identity (a described DOM Event reason is a NEW object too), so it is held back for `WINDOW_GRACE_MS`: the window's own event for the same reason cancels it (core files that one),
// else it is sent when the wait ends or the page unloads (#690, measured on Chromium and WebKit: ONE report; before: two).
//
// This observer chains onto that handler slot, reports what reaches it, then calls the previous handler. A
// rejection handled inside NgZone never reaches the slot, so it is not reported twice. Structural peer: no
// zone.js import, no Angular import.

/** The part of zone.js's global `Zone` this adapter touches: its unhandled-rejection handler slot. */
export type ZoneLike = { [key: string]: unknown };

export interface ZoneRejectionOptions extends AdapterClientOptions {
  /** The zone.js `Zone` global. Default `globalThis.Zone`; without it (zoneless Angular) this is a no-op. */
  zone?: ZoneLike | null | undefined;
  /**
   * Treat this as a server (SSR): nothing is installed. Default: no `window` / `document`, or Angular's `ngServerMode`. On the server
   * zone.js's previous handler goes to the process `unhandledRejection` (not the window), where `@bugsee/node` already listens.
   */
  server?: boolean;
}

const HANDLER_NAME = 'unhandledPromiseRejectionHandler';
const DEFAULT_SLOT = `__zone_symbol__${HANDLER_NAME}`;

/** The slot zone.js reads: its own `__symbol__` knows a `__Zone_symbol_prefix` the application configured. */
function slotOf(zone: ZoneLike): string {
  const symbol = zone.__symbol__;
  if (typeof symbol !== 'function') return DEFAULT_SLOT;
  const name = (symbol as (name: string) => unknown).call(zone, HANDLER_NAME);
  return typeof name === 'string' && name !== '' ? name : DEFAULT_SLOT;
}
/** Where the per-Zone state lives: on the Zone object itself, so every copy of this module (a second Angular app, HMR) shares it. */
const STATE = Symbol.for('bugsee.angular.zoneRejections');

type Handler = (this: unknown, rejection: unknown) => unknown;

/** Per Zone: ONE hook for ever, however many handlers ask for it. */
interface State {
  hook: Handler;
  /** The zone.js slot this hook sits in (honours `__Zone_symbol_prefix`). */
  slot: string;
  prior: Handler | undefined;
  /** The callers that asked for the observer (ref-counted); the last one's options are used. With none, the hook is a pass-through. */
  owners: Map<symbol, ZoneRejectionOptions>;
}

const stateOf = (zone: ZoneLike): State | undefined =>
  (zone as { [STATE]?: State | undefined })[STATE];

/** zone.js's wrapping mode hands over `{ rejection, promise, zone, task }`; the raw mode hands over the rejection itself. */
export function isWrapper(value: unknown): value is { rejection: unknown; promise: unknown } {
  return (
    value !== null &&
    typeof value === 'object' &&
    'rejection' in value &&
    'promise' in value &&
    'zone' in value &&
    'task' in value
  );
}

function isServer(): boolean {
  const g = globalThis as { window?: unknown; document?: unknown; ngServerMode?: unknown };
  return g.ngServerMode === true || g.window === undefined || g.document === undefined;
}

/**
 * Report one rejection. A value that is not an Error (a string, a bare object) has no location of its own, and the only frames the SDK
 * could give it are zone.js's own (the polyfill that called us): it is reported the way `@bugsee/browser` reports an unlocatable
 * rejection, with NO frames, the structural label and the "cannot be named" description line.
 */
export function report(
  reason: unknown,
  options: ZoneRejectionOptions,
  boundary: (...args: never[]) => unknown,
  /** The CALLER's own context (the `ErrorHandler` seam only): kept alongside the generated rejection description. */
  caller: { extraDescription?: string | undefined; displayContext?: Error | undefined } = {},
): void {
  // The SAME description every other rejection path gives (core's `rejectionOf`): an ErrorEvent's thrown error keeps its stack, an Event
  // is "Event: error on <img>", a CustomEvent's inner reason is unwrapped. The label classifies what the rejection CARRIED.
  const target = plainRejectionValue(reason);
  const label = rejectionLabel(rejectionOf(reason).reason);
  const located = isErrorLike(target);
  reportError(target, {
    ...(options.getClient !== undefined ? { getClient: options.getClient } : {}),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
    mechanism: 'unhandledrejection',
    callSiteBoundary: boundary,
    // This hook never has an application call site (its stack is zone.js's drain loop), so NO reason is given one: an Error that
    // carries a stack uses its own, and a stackless one (stripped, or from a platform API) gets the marker-only report a primitive gets.
    callSiteStack: '',
    ...(caller.displayContext !== undefined ? { displayContext: caller.displayContext } : {}),
    ...(located
      ? caller.extraDescription !== undefined
        ? { extraDescription: caller.extraDescription }
        : {}
      : {
          extraDescription:
            caller.extraDescription !== undefined
              ? `${caller.extraDescription}\n${unlocatedRejectionLine(target)}`
              : unlocatedRejectionLine(target),
          ...(label !== undefined ? { labels: [label] } : {}),
        }),
  });
}

/** How long a wrapped, non-Error rejection waits for the window's own `unhandledrejection` (delivered one task later on Chromium and WebKit). */
export const WINDOW_GRACE_MS = 100;

interface Pending {
  reason: unknown;
  send: () => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}
type WindowTarget = {
  addEventListener?: (type: string, listener: (event: never) => void, capture?: boolean) => void;
  removeEventListener?: (type: string, listener: (event: never) => void, capture?: boolean) => void;
};

/** Rejections waiting for the window's own event: ONE pair of listeners serves them all, so a burst costs no more than its size. */
const pending: Pending[] = [];

/** `Object.is` (NaN is the same reason on both paths) and `===` (+0 and -0 are one value for a rejection too). */
const sameReason = (a: unknown, b: unknown): boolean => a === b || ObjectIs(a, b);

function onWindowRejection(event: { reason?: unknown }): void {
  // ONE window event answers ONE held rejection (two held rejections with equal reasons have two window events coming).
  const index = pending.findIndex((entry) => sameReason(entry.reason, event.reason));
  if (index >= 0) settle(pending[index] as Pending, false);
}
const onPageHide = (): void => {
  for (const entry of [...pending]) settle(entry, true);
};
const isHidden = (): boolean =>
  (globalThis as { document?: { visibilityState?: unknown } }).document?.visibilityState ===
  'hidden';
/** The SDK flushes once when the page is HIDDEN (and again on unload only if it was shown in between): a held report must be in flight by then. */
const onVisibility = (): void => {
  if (isHidden()) onPageHide();
};
type DocumentTarget = Pick<WindowTarget, 'addEventListener' | 'removeEventListener'>;
const documentOf = (): DocumentTarget | undefined =>
  (globalThis as unknown as { document?: DocumentTarget }).document;

function settle(entry: Pending, send: boolean): void {
  // Every path settles an entry once (its timer is cleared here, and it leaves the list), so it is always present.
  pending.splice(pending.indexOf(entry), 1);
  clearTimeout(entry.timer);
  if (pending.length === 0) {
    const g = globalThis as unknown as WindowTarget;
    g.removeEventListener?.call(g, 'unhandledrejection', onWindowRejection as never);
    g.removeEventListener?.call(g, 'pagehide', onPageHide, true);
    const doc = documentOf();
    doc?.removeEventListener?.call(doc, 'visibilitychange', onVisibility, true);
  }
  if (send) entry.send();
}

/**
 * Run `send` unless the window reports the SAME reason itself (core then files it, so sending would double it), after at most
 * `WINDOW_GRACE_MS` (Firefox never delivers it) or at once when the page is hidden or unloading (a pending report must not be lost with it).
 * Without a window to listen on, send now. The caller holds only while the window path is live for its client (`detectsWindowRejections`:
 * `detectCrashes` on), whose ignore / veto / flood policy is the one a report of ours would meet. Known limit: on Firefox a NATIVE rejection of an equal reason within the wait cancels
 * the held one (core files only the native one).
 */
function sendUnlessWindowHears(reason: unknown, send: () => void): void {
  const g = globalThis as unknown as WindowTarget;
  if (
    typeof g.addEventListener !== 'function' ||
    typeof g.removeEventListener !== 'function' ||
    isHidden() // no visibility event is coming to flush it, and a hidden page may be frozen before the timer fires
  ) {
    send();
    return;
  }
  const entry: Pending = { reason, send, timer: undefined };
  if (pending.length === 0) {
    g.addEventListener('unhandledrejection', onWindowRejection as never);
    // CAPTURE: at the window itself capture listeners run first, so this runs BEFORE the SDK's own unload flush (registered at launch, in
    // the bubble phase) and the report we send is in flight when it flushes.
    g.addEventListener('pagehide', onPageHide, true);
    const doc = documentOf();
    doc?.addEventListener?.call(doc, 'visibilitychange', onVisibility, true);
  }
  pending.push(entry);
  entry.timer = setTimeout(() => settle(entry, true), WINDOW_GRACE_MS);
}

/** The options of the latest caller that still owns the observer; undefined when none does (pass-through). */
function activeOptions(state: State): ZoneRejectionOptions | undefined {
  let latest: ZoneRejectionOptions | undefined;
  for (const options of state.owners.values()) latest = options;
  return latest;
}

function createState(zone: ZoneLike, slot: string): State {
  const state: State = {
    slot,
    prior: zone[slot] as Handler | undefined,
    owners: new Map(),
    hook: function bugseeZoneRejectionHandler(this: unknown, rejection: unknown) {
      const options = activeOptions(state);
      if (options === undefined) return state.prior?.call(this, rejection); // every owner uninstalled: a pass-through
      // Contained: a hostile value (a Proxy whose traps throw) must never cost zone.js its own handler.
      neverThrow(() => {
        const wrapper = isWrapper(rejection);
        const reason = wrapper ? rejection.rejection : rejection;
        const send = (): void =>
          neverThrow(() => report(reason, options, state.hook), options.onError);
        // Only the wrapping mode can be heard twice, and only for a reason core cannot dedupe by identity (an Error is the same object on
        // both paths): wait for the window to hear of it too.
        if (wrapper && !isErrorLike(reason) && detectsWindowRejections(options.getClient))
          sendUnlessWindowHears(reason, send);
        else send();
      }, options.onError);
      return state.prior?.call(this, rejection);
    },
  };
  return state;
}

/**
 * Report unhandled promise rejections that zone.js swallows (raised outside the Angular zone, or in the root zone).
 *
 * One hook per `Zone`, however many times this is called (a second Angular app, an HMR re-bootstrap): each call is an owner of it, and the
 * returned uninstall releases only that owner. When the last owner leaves, the hook is removed if it is still the top of zone.js's slot,
 * else (another library chained after it) it stays in the chain as a pass-through. A no-op without zone.js and on a server.
 */
export function observeZoneUnhandledRejections(
  givenOptions: ZoneRejectionOptions = {},
): () => void {
  const options = readCallerOptions<ZoneRejectionOptions>(
    'observeZoneUnhandledRejections',
    givenOptions,
    ['getClient', 'onError', 'zone', 'server'] as const,
  );
  const zone =
    'zone' in options ? options.zone : (globalThis as { Zone?: ZoneLike | undefined }).Zone;
  if (zone === undefined || zone === null) return () => {};
  if (options.server ?? isServer()) return () => {};
  let state = stateOf(zone);
  // A hook someone removed from the slot altogether (it was deleted, not chained over) is installed afresh.
  const slot = slotOf(zone);
  if (state !== undefined && zone[state.slot] === undefined) state = undefined;
  if (state === undefined) {
    state = createState(zone, slot);
    (zone as { [STATE]?: State })[STATE] = state;
    zone[slot] = state.hook;
  }
  const owner = Symbol('owner');
  const mine = state;
  mine.owners.set(owner, options);
  return () => release(zone, mine, owner);
}

function release(zone: ZoneLike, state: State, owner: symbol): void {
  if (!state.owners.delete(owner) || state.owners.size > 0) return;
  if (zone[state.slot] !== state.hook) return; // chained over: stays as a pass-through
  if (state.prior === undefined) delete zone[state.slot];
  else zone[state.slot] = state.prior;
  delete (zone as { [STATE]?: State })[STATE];
}
