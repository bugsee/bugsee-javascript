// @bugsee/nuxt — the Nitro server-error bridge (the moat's server half).
//
// Nuxt's server is the Nitro engine; a Nitro server plugin runs `installBugseeNitro(nitroApp, …)` at server
// startup: it launches the node SDK (whose node:http emit-patch opens a per-request context + http.server
// txn — no `--import` preload needed, unlike Sentry's IITM approach) and subscribes to Nitro's `error` hook
// (the `onRequestError` analog), reporting real crashes stitched to the session via the shared kit.
//
// The logic is a pure function over a structural `NitroAppLike` so it is fully unit-testable; the U3 runtime
// file wraps it with `defineNitroPlugin` (from `nitropack/runtime`) + `useRuntimeConfig()`.
import {
  applyJsProfilingPolicyToRecord,
  type HeaderRecord,
  reportServerError,
  traceMetaTag,
} from '@bugsee/adapter-kit';
import {
  type Bugsee,
  type BugseeNodeLaunchOptions,
  launch as nodeLaunch,
} from '@bugsee/bugsee/node';
import {
  describeValue,
  getCarrierClient,
  readCallerOptions,
  reportGuarded,
  resolveFailClosedBoolean,
} from '@bugsee/core';

/** The Nitro error-hook context subset we read (structural; no `nitropack` dep). */
export interface NitroErrorContext {
  /** The H3 event (its `path`/`method` identify the failing route). */
  event?: { path?: string; method?: string };
  /** Nitro source tags: `'request'` | `'response'` | `'plugin'` | `'unhandledRejection'` | … */
  tags?: string[];
}

/** The Nitro/Nuxt `render:html` context subset we mutate — `head` fragments concatenated into the SSR
 *  `<head>` (structural; no `nitropack`/`nuxt` dep). */
export interface NitroRenderHtmlContext {
  head: string[];
}

/** The Nitro `render:response` payload subset we mutate (structural; no `nitropack` dep). */
export interface NitroRenderResponse {
  headers: HeaderRecord;
}

/** The Nitro app subset we use — its `hooks.hook(…)` seams for `error` (report) + `render:html` (trace
 *  `<meta>` injection) (structural; no `nitropack` dep). */
export interface NitroAppLike {
  hooks: {
    hook(event: 'error', handler: (error: unknown, context?: NitroErrorContext) => void): void;
    hook(event: 'render:html', handler: (html: NitroRenderHtmlContext) => void): void;
    hook(event: 'render:response', handler: (response: NitroRenderResponse) => void): void;
  };
}

export interface InstallBugseeNitroOptions extends BugseeNodeLaunchOptions {
  /** The Bugsee app token. */
  appToken: string;
  /** Test/advanced seam: the node launch. Default the batteries-included `bugsee/node` umbrella launch. */
  launch?: (appToken: string, options: BugseeNodeLaunchOptions) => Bugsee;
  /** Inject `<meta name="traceparent">` into the SSR `<head>` (via `render:html`) so the client pageload
   *  adopts the server-request trace (FE↔BE join, the moat's correlation capstone). Default `true`. It emits
   *  trace ids into the page, so an INVALID value (`'false'`, `1`, `0`, `null`) is treated as OFF and reported
   *  through `onError`; only boolean `true` (or absent) injects. */
  injectTraceMeta?: boolean;
  /**
   * Serve every rendered HTML page with `Document-Policy: js-profiling` (via `render:response`), which the browser
   * CPU profiler (`profiling: true` in the client options) needs: without it the `Profiler` constructor throws and
   * profiling stays off. Default `false`: the header is never added unless you ask. It is APPENDED to a
   * `Document-Policy` the response already has, never overwriting it, and only HTML documents get it. Only boolean
   * `true` turns it on; an invalid value stays OFF and is reported through `onError`. Pages served from a CDN or
   * static hosting (prerendered, `routeRules` with `swr`/`isr` cached by the edge) must carry the header from that
   * layer too: set it there if the CDN replays a cached response without running this hook.
   */
  jsProfilingDocumentPolicy?: boolean;
}

/** An H3Error carries a numeric `statusCode`; a <500 status is an expected client error (404/422/…), not a
 *  crash worth reporting. */
function isExpectedClientError(error: unknown): boolean {
  // Guarded (round 22): a throwing `statusCode` getter threw out of Nitro's `error` hook — unreadable means "report it".
  try {
    const statusCode = (error as { statusCode?: unknown } | null | undefined)?.statusCode;
    return typeof statusCode === 'number' && statusCode < 500;
  } catch {
    return false;
  }
}

/** The attribution params, read guarded (round 22): an unreadable event/tags leaves them out, the error is still reported. */
function requestErrorParams(context: NitroErrorContext | undefined): Record<string, unknown> {
  try {
    const tags = context?.tags;
    return {
      ...(context?.event?.method !== undefined ? { method: context.event.method } : {}),
      ...(context?.event?.path !== undefined ? { path: context.event.path } : {}),
      ...(tags !== undefined && tags.length > 0 ? { tags } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Launch Bugsee for the Nuxt/Nitro server and wire the `error` hook (report) + `render:html` hook (trace
 * `<meta>` injection). Returns the launched client. Call from a Nitro server plugin:
 * `export default defineNitroPlugin((nitroApp) => installBugseeNitro(nitroApp, …))`.
 */
export function installBugseeNitro(
  nitroApp: NitroAppLike,
  givenOptions: InstallBugseeNitroOptions,
): Bugsee {
  // Read ONCE, guarded (round 22): the options were DESTRUCTURED raw, so `null` or a revoked Proxy threw out of the Nitro plugin (the
  // server's startup), and an options class's getters were lost to the rest spread. A hostile argument is no options.
  const {
    appToken,
    launch = nodeLaunch,
    injectTraceMeta,
    jsProfilingDocumentPolicy,
    ...launchOptions
  } = readCallerOptions<InstallBugseeNitroOptions>('installBugseeNitro', givenOptions);
  // Emits trace ids into every rendered page, so only boolean `true` (or absent) injects: `'false'`, `1`, `0`,
  // `null` are OFF and reported, never read as "on".
  const inject = resolveFailClosedBoolean(injectTraceMeta, true);
  if (injectTraceMeta !== undefined && typeof injectTraceMeta !== 'boolean') {
    reportGuarded(
      launchOptions.onError,
      new Error(
        `Bugsee: injectTraceMeta must be a boolean (got ${describeValue(injectTraceMeta)}); trace <meta> injection stays OFF`,
      ),
    );
  }
  // Opt-in: only boolean `true` adds the header, so `'false'`, `1`, `0`, `null` are OFF and reported.
  const documentPolicy = resolveFailClosedBoolean(jsProfilingDocumentPolicy, false);
  if (jsProfilingDocumentPolicy !== undefined && typeof jsProfilingDocumentPolicy !== 'boolean') {
    reportGuarded(
      launchOptions.onError,
      new Error(
        `Bugsee: jsProfilingDocumentPolicy must be a boolean (got ${describeValue(jsProfilingDocumentPolicy)}); the Document-Policy header stays OFF`,
      ),
    );
  }
  // A missing token is the launch's to answer (the disabled client, told), as with any other launch.
  const client = launch(appToken as string, launchOptions);
  // The hooks outlive this client: `relaunch()` stops it and starts another. Resolve the CURRENT client per
  // invocation (the carrier slot), keeping the launched one as the fallback while the slot is empty.
  const current = (): Bugsee => getCarrierClient<Bugsee>(launchOptions.carrier) ?? client;

  nitroApp.hooks.hook('error', function bugseeNuxtErrorHook(error, context) {
    if (isExpectedClientError(error)) return;
    reportServerError(error, {
      getClient: current,
      callSiteBoundary: bugseeNuxtErrorHook,
      attribution: { name: 'nuxt.request-error', params: requestErrorParams(context) },
      mechanism: 'http-error',
    });
  });

  // FE↔BE trace join: inject the active request's `<meta name="traceparent">` into the SSR `<head>` so the
  // browser pageload adopts the server trace. `render:html` runs inside the run-scoped request context, so
  // `traceMetaTag` sees the active trace; it yields `''` (nothing injected) when no trace is active.
  if (inject) {
    nitroApp.hooks.hook('render:html', (html) => {
      // Best-effort: trace injection must NEVER break SSR rendering (interceptors must not alter app
      // behavior). traceMetaTag is already total; this guards the `head.push` against a non-conformant host.
      try {
        const tag = traceMetaTag({ getClient: current });
        if (tag !== '') html.head.push(tag);
      } catch {
        // swallow — a page renders fine without the trace meta
      }
    });
  }

  if (documentPolicy) {
    // Never breaks the response: the helper is total (a record that refuses the write is left as it was).
    nitroApp.hooks.hook('render:response', (response) => {
      applyJsProfilingPolicyToRecord(response?.headers);
    });
  }

  return client;
}
