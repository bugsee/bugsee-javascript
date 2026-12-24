// @bugsee/nuxt — the Nitro server-error bridge for EDGE presets (`vercel-edge`/`cloudflare*`/`*-edge`). The
// U6 Nuxt Module ships this runtime plugin instead of the node one when `nuxt.options.nitro.preset` is an
// edge preset — so the edge SDK (`@bugsee/vercel-edge`, incident-driven, WinterCG fetch transport) gets
// bundled, never `bugsee/node`.
//
// Edge model: an isolate freezes the instant the Response returns, so an incident upload must be kept alive
// by `ctx.waitUntil`. Nitro owns the fetch entry (no per-request `run()` wrap exposed to a plugin), so this
// v1 reports on the `error` hook and flushes under the resolved `waitUntil` — Cloudflare's ExecutionContext
// (`event.context.cloudflare.context` on Nitro 2; `event.req.waitUntil` / `event.runtime.cloudflare.context` on Nitro 3) or Vercel Edge's global request-context symbol. This delivers the
// moat's edge value (server errors reported from Nuxt-on-edge — a differentiator Sentry lacks). Full
// per-request context/trace correlation on edge needs Nitro fetch-entry wrapping — a documented v2.

import {
  applyNitroDocumentPolicy,
  type NitroEventLike,
  type NitroResponseLike,
  resolveJsProfilingDocumentPolicy,
} from '@bugsee/adapter-kit';
import {
  asInternalClient,
  captureCallSiteStack,
  getCarrierClient,
  readCallerOptions,
  reportGuarded,
  resolveFlushTimeout,
} from '@bugsee/core';
import {
  type Bugsee,
  type BugseeEdgeLaunchOptions,
  DEFERRED_FLUSH_TIMEOUT_MS,
  type EdgeExecutionContext,
  launchEdge,
  resolveWaitUntil,
} from '@bugsee/vercel-edge';
import { relaunchEdge, rememberEdgeLaunch } from '@bugsee/vercel-edge/relaunch-edge';

/** The Nitro edge error-hook context subset we read (structural; no `nitropack` dep). On the Cloudflare
 *  preset, Nitro 2 exposes the platform `ExecutionContext` (with `waitUntil`) at `event.context.cloudflare.context`; Nitro 3 at `event.runtime.cloudflare.context` (and `event.req.waitUntil`). */
export interface EdgeNitroErrorContext {
  event?: {
    path?: string;
    method?: string;
    context?: { cloudflare?: { context?: EdgeExecutionContext } };
    /** Nitro v3 (h3 v2): the request carries `waitUntil` (Cloudflare's, bound by Nitro's module handler). */
    req?: { waitUntil?: (promise: Promise<unknown>) => void };
    /** Nitro v3: the platform bag; on Cloudflare `runtime.cloudflare.context` is the ExecutionContext. */
    runtime?: { cloudflare?: { context?: EdgeExecutionContext } };
  };
  tags?: string[];
}

/** The Nitro app subset we use on edge — its `error` hook seam (structural; no `nitropack` dep). */
export interface EdgeNitroAppLike {
  hooks: {
    hook(event: 'error', handler: (error: unknown, context?: EdgeNitroErrorContext) => void): void;
    hook(
      event: 'render:response',
      handler: (response: NitroResponseLike, context?: { event?: NitroEventLike }) => void,
    ): void;
  };
}

export interface InstallBugseeNitroEdgeOptions extends BugseeEdgeLaunchOptions {
  /** The Bugsee app token. */
  appToken: string;
  /** Test/advanced seam: the edge launch. Default `@bugsee/vercel-edge` `launchEdge`. */
  launch?: (appToken: string, options: BugseeEdgeLaunchOptions) => Bugsee;
  /**
   * Deadline in milliseconds for the incident flush held past the Response by `waitUntil`. Defaults to
   * the edge tier's `DEFERRED_FLUSH_TIMEOUT_MS`. Bounded on purpose: a bundle's retry ladder is
   * 10s + 20s + 40s in `createIssue` and again in the signed PUT, so an unbounded flush asks the isolate
   * to stay alive ~140 s — past any platform's extend-lifetime budget, so it is killed mid-flight anyway.
   * `Infinity` (or 2^31-1 ms and more) is unbounded; an invalid value (`NaN`, negative, not a number) falls back
   * to the default and is reported once through `onError`.
   */
  flushTimeoutMs?: number;
  /** Serve rendered HTML pages with `Document-Policy: js-profiling` (browser CPU profiling). Default `false`; the same option and rules as `installBugseeNitro`. */
  jsProfilingDocumentPolicy?: boolean;
}

/** An H3Error carries a numeric `statusCode`; a <500 status is an expected client error (404/422/…), not a
 *  crash worth reporting. (Edge-local copy — importing the node `nitro.ts` would pull `bugsee/node` into the
 *  edge bundle.) */
function isExpectedClientError(error: unknown): boolean {
  // Guarded (round 22): a throwing `statusCode` getter threw out of Nitro's `error` hook — unreadable means "report it".
  try {
    const statusCode = (error as { statusCode?: unknown } | null | undefined)?.statusCode;
    return typeof statusCode === 'number' && statusCode < 500;
  } catch {
    return false;
  }
}

/** The platform ExecutionContext, read guarded (round 22): an unreadable event means "none" (resolveWaitUntil's fallback). */
function executionContextOf(
  context: EdgeNitroErrorContext | undefined,
): EdgeExecutionContext | undefined {
  try {
    const event = context?.event;
    // Nitro v2 puts the ExecutionContext on `event.context`; Nitro v3 (h3 v2) does not (it is on `event.runtime`, and the
    // request carries `waitUntil`).
    const v2 = event?.context?.cloudflare?.context;
    if (v2 !== undefined) return v2;
    const req = event?.req;
    // Read ONCE (a getter must not be able to throw later, inside the error hook); called with the request as `this`.
    const reqWaitUntil = req?.waitUntil;
    if (typeof reqWaitUntil === 'function') {
      return { waitUntil: (promise) => reqWaitUntil.call(req, promise) };
    }
    return event?.runtime?.cloudflare?.context;
  } catch {
    return undefined;
  }
}

/**
 * Launch Bugsee for a Nuxt/Nitro EDGE server and wire the `error` hook to report incidents, keeping the
 * isolate alive for the upload via the resolved `waitUntil`. Returns the launched client. Call from a Nitro
 * server plugin: `export default defineNitroPlugin((nitroApp) => installBugseeNitroEdge(nitroApp, …))`.
 */
export function installBugseeNitroEdge(
  nitroApp: EdgeNitroAppLike,
  givenOptions: InstallBugseeNitroEdgeOptions,
): Bugsee {
  // Read ONCE, guarded (round 20): destructuring the argument RAW threw out of the Nitro plugin on `null` or a revoked Proxy.
  const {
    appToken,
    launch = launchEdge,
    flushTimeoutMs: givenFlushTimeoutMs,
    jsProfilingDocumentPolicy,
    ...launchOptions
  } = readCallerOptions<InstallBugseeNitroEdgeOptions>('installBugseeNitroEdge', givenOptions);
  const flushTimeoutMs = resolveFlushTimeout(
    givenFlushTimeoutMs,
    DEFERRED_FLUSH_TIMEOUT_MS,
    'flushTimeoutMs',
    launchOptions.onError,
  );
  const documentPolicy = resolveJsProfilingDocumentPolicy(
    jsProfilingDocumentPolicy,
    launchOptions.onError,
  );
  const client = launch(appToken as string, launchOptions);
  rememberEdgeLaunch(launch, launchOptions.carrier); // the default for a plain relaunch()
  // The hook outlives this client: `relaunch()` stops it and starts another. Resolve the CURRENT client per
  // error (the carrier slot), keeping the launched one as the fallback while the slot is empty.
  const current = (): Bugsee => getCarrierClient<Bugsee>(launchOptions.carrier) ?? client;

  nitroApp.hooks.hook('error', function onNitroError(error, context) {
    if (isExpectedClientError(error)) return;
    // The application's call site, taken NOW (synchronously, before the work is handed to waitUntil): a thrown string has no stack, and the
    // frames the backend would group on must not be the SDK's. Nitro's own frames stay as context behind the marker.
    // For every value (round 17): an Error whose stack was stripped is located by it too.
    const callSiteStack = captureCallSiteStack(onNitroError);
    // Cloudflare passes the ExecutionContext on the event; Vercel Edge has none (resolveWaitUntil reads its
    // global request-context symbol instead).
    const waitUntil = resolveWaitUntil(executionContextOf(context));
    // Assemble + upload the incident, held past the Response by waitUntil. Best-effort — never break the edge
    // response.
    waitUntil(
      (async () => {
        try {
          const target = current();
          await asInternalClient(target).logException(error, {
            mechanism: 'http-error',
            detected: true, // a request error the hook caught: flood-controlled like an HTTP error
            // h3's request error is no recovery path and the isolate survives: `handled: false`, never a crash (#689); an app's `captureError`, a cache or plugin error is not that
            ...(isUnrecoveredNitroError(context) ? { unhandled: true } : {}),
            ...(callSiteStack !== undefined ? { callSiteStack } : {}),
          });
          // `undefined` (Infinity / 2^31-1 ms or more, see resolveFlushTimeout) is the unbounded form.
          const delivered = await target.flush(flushTimeoutMs as number);
          if (delivered === false) {
            // Abandoned on the deadline rather than completed. The edge tier has no durable queue, so
            // this incident is gone — reporting it is what makes that a tuning problem rather than an
            // invisible one.
            reportGuarded(
              launchOptions.onError,
              new Error(
                flushTimeoutMs === undefined
                  ? 'Bugsee: incident upload did not complete (no flush deadline was set) and was abandoned.'
                  : `Bugsee: incident upload did not finish within ${flushTimeoutMs}ms and was abandoned; ` +
                      'raise flushTimeoutMs if your platform budget allows.',
              ),
            );
          }
        } catch {
          // swallow — the edge response is unaffected
        }
      })(),
    );
  });

  if (documentPolicy) {
    nitroApp.hooks.hook('render:response', (response, context) => {
      applyNitroDocumentPolicy(response, context);
    });
  }

  return client;
}

// API parity with the umbrella entries: the same VALUE surface, thin re-exports of the same functions.
export {
  addReportAttachment,
  BugseeStatus,
  getDefaultNetworkSanitizer,
  getStatus,
  LifecycleEvents,
  type LifecycleEventsListener,
  type LifecycleEventType,
  type ReportAttachmentInput,
} from '@bugsee/vercel-edge';

import { isUnrecoveredNitroError } from './nitro-tags';

/** Options for the edge {@link relaunch}: the launch options plus the same launch seam as {@link InstallBugseeNitroEdgeOptions}. */
export interface NitroEdgeRelaunchOptions extends BugseeEdgeLaunchOptions {
  /** The edge launch to re-run. Default `@bugsee/vercel-edge` `launchEdge`. */
  launch?: (appToken: string, options: BugseeEdgeLaunchOptions) => Bugsee;
}

/**
 * Stop the running client and launch again with the remembered token through the SAME launch seam
 * `installBugseeNitroEdge` was installed with (default `launchEdge`), so a custom launch (e.g. Cloudflare's) is re-run
 * rather than silently replaced by the plain edge one the `@bugsee/vercel-edge` `relaunch` would use.
 * That install-time seam is remembered on the carrier and is the DEFAULT here; an explicit `launch`
 * argument wins and is remembered in turn. The installed Nitro hooks follow
 * the new client.
 * Bugsee options return to their defaults; integration seams are kept. Rejects when nothing was launched.
 */
export function relaunch(options: NitroEdgeRelaunchOptions = {}): Promise<Bugsee> {
  return relaunchEdge(options);
}
