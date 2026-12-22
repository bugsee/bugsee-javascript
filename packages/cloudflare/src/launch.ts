// REQUIRES the `nodejs_compat` compatibility flag. `globalThis.AsyncLocalStorage` does NOT exist on workerd
// under any flag — ALS is reachable ONLY through `node:async_hooks` (verified on real workerd 1.20260722.1
// across the flag x compatibility-date matrix). Importing it here is what
// makes per-request context work with ZERO user code; the
// same choice @sentry/cloudflare makes, for the same reason. A project without the flag now fails at BUILD
// with a resolver error instead of building fine and silently losing context isolation.

import { AsyncLocalStorage } from 'node:async_hooks';
import { readCallerOptions, withGuardedOnError } from '@bugsee/util';
import {
  type Bugsee,
  type BugseeEdgeLaunchOptions,
  BugseeStatus,
  getStatus,
  launchEdge,
} from '@bugsee/vercel-edge';

// @bugsee/cloudflare launch() — the Cloudflare Workers (workerd) composition root. Cloudflare runs the SAME V8-isolate, Web-APIs-only edge surface as Vercel Edge, so this reuses the ENTIRE
// @bugsee/vercel-edge composition (fetch transport, in-memory capture store, run()-only ALS, console/network
// capture, unhandledrejection safety net, incident-driven upload via waitUntil) and swaps ONE default: the
// platform identity → 'workers'. The two Cloudflare specifics are already handled GENERICALLY by the shared
// code, so there is nothing platform-specific to build here:
//   - ctx.waitUntil: withBugseeFetch reads it from the handler's 3rd arg — Cloudflare passes `(req, env, ctx)`
//     (resolveWaitUntil tries the explicit ctx first, then the Vercel global symbol).
//   - AsyncLocalStorage: the context store probes `globalThis.AsyncLocalStorage`, available on Workers ONLY with
//     the `nodejs_compat` (or `nodejs_als`) compatibility flag; without it the store degrades to a single-slot
//     fallback + a one-time warning (never throws). See the README.
// platformType stays overridable — a caller-supplied option wins (it spreads AFTER the 'workers' default).

/** Isolates (carriers) that have already been told their tenant isolation is off. */
const warnedIsolates = new WeakSet<object>();

/**
 * `partitionCaptureByTenant: false` is allowed, but on Cloudflare it silently reinstates the cross-tenant leak the
 * default exists to prevent (one isolate, many customers' Durable Objects, one capture ring), so say so, once per
 * isolate. The host's sink may throw: the warning must never break launch.
 */
function warnOnceIfIsolationDisabled(options: BugseeEdgeLaunchOptions): void {
  if (options.partitionCaptureByTenant !== false) {
    return;
  }
  const isolate: object = options.carrier ?? globalThis;
  if (warnedIsolates.has(isolate)) {
    return;
  }
  warnedIsolates.add(isolate);
  try {
    options.onError?.(
      new Error(
        "Bugsee: partitionCaptureByTenant: false turns OFF per-tenant isolation on Cloudflare, so one Durable Object incident can upload another tenant's capture. Remove the option to keep isolation on.",
      ),
    );
  } catch {
    /* the host's own sink threw: nothing left to tell */
  }
}

/** The client each isolate (carrier) was launched with through THIS package, so the lazy launchers of
 *  `withBugsee` and `instrumentDurableObject` can share it instead of launching again. */
const launchedHere = new WeakMap<object, Bugsee>();
/** The `onError` (as given) each isolate's client was launched with, so a Durable Object that was given none of its own can report
 *  to the Worker's. Kept beside `launchedHere`; read only while that client is live. */
const launchedOnError = new WeakMap<object, (error: unknown) => void>();

/** A launcher that REUSED a running client (the Worker's `withBugsee` after a Durable Object launched it, or the reverse) never goes
 *  through `launch`, so its config's `onError` is recorded here, unless the client already has one. */
export function adoptLaunchedOnError(
  carrier: object | undefined,
  onError: ((error: unknown) => void) | undefined,
): void {
  const isolate: object = carrier ?? globalThis;
  if (typeof onError === 'function' && !launchedOnError.has(isolate)) {
    launchedOnError.set(isolate, onError);
  }
}

/** The `onError` the live client of `carrier` (default: the isolate) was launched with, or else the first one a launcher's config supplied after it started without one; `undefined` when there is none or no live client. */
export function getLaunchedOnError(
  carrier: object = globalThis,
): ((error: unknown) => void) | undefined {
  return getLaunchedClient(carrier) === undefined ? undefined : launchedOnError.get(carrier);
}

/** The live client this package launched for `carrier` (default: the isolate), or `undefined`. A stopped client is
 *  not returned, so a launcher that has not launched yet starts afresh after `stop()`; a client launched through the plain edge `launch` is
 *  not returned either (it may not partition by tenant, which the repeat-launch report warns about). */
export function getLaunchedClient(carrier: object = globalThis): Bugsee | undefined {
  const client = launchedHere.get(carrier);
  // `?.`: the launch seam is stubbed with bare objects in tests; a disabled/stopped client is not reusable either.
  return client?.isLaunched?.() === true ? client : undefined;
}

/** Launch the Bugsee SDK on Cloudflare Workers. A per-isolate singleton; returns the started client.
 *  AsyncLocalStorage is wired automatically (see the import note) — a caller-supplied `asyncLocalStorage`
 *  still wins, since the caller's options spread AFTER the defaults. */
export function launch(appToken: string, rawOptions: BugseeEdgeLaunchOptions = {}): Bugsee {
  // The application's onError, made safe ONCE: every part of the SDK it is handed to then calls a sink whose throw or rejection is
  // contained, never a raw one.
  // Read ONCE, guarded (round 20): `null`, a revoked Proxy or a throwing getter is ignored (what cannot be read is told to `onError`),
  // never thrown out of the Worker's startup.
  const readOptions = readCallerOptions<BugseeEdgeLaunchOptions>('launch', rawOptions);
  const options = withGuardedOnError(readOptions);
  warnOnceIfIsolationDisabled(options);
  const isolate: object = options.carrier ?? globalThis;
  // `Stopping` counts as nothing running: `stop()` empties the client slot at once but leaves the status at
  // `Stopping` until the drain ends, so a (re)launch in that window starts a fresh client that must be recorded.
  const status = getStatus(isolate);
  const nothingRunning = status === BugseeStatus.Stopped || status === BugseeStatus.Stopping;
  const client = launchEdge(appToken, {
    platformType: 'workers',
    asyncLocalStorage: new AsyncLocalStorage(),
    ...options,
    // Durable Objects for different customers share one isolate and therefore one capture ring; partition
    // by tenant so an incident in one cannot upload another's data. The default applies ONLY for an
    // absent/`undefined` value and is placed AFTER the spread: an explicit `{partitionCaptureByTenant: undefined}`
    // would otherwise override it. Any other value is judged by launchEdge (fail ON + onError).
    partitionCaptureByTenant:
      options.partitionCaptureByTenant === undefined ? true : options.partitionCaptureByTenant,
  });
  // Remember only a client this call actually started: a repeat call returns the FIRST client, which may have
  // come from the plain edge launch and must not be claimed as ours.
  if (nothingRunning) {
    launchedHere.set(isolate, client);
    // The function AS GIVEN (not the guarded copy `options` carries): a Durable Object whose own config names the same function must
    // be the same destination, and every report to it is guarded where it is made.
    if (typeof readOptions.onError === 'function') {
      launchedOnError.set(isolate, readOptions.onError);
    } else {
      launchedOnError.delete(isolate);
    }
  }
  return client;
}
