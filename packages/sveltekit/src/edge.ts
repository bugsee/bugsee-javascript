// @bugsee/sveltekit — edge (Vercel Edge / Cloudflare) composition.
//
// SvelteKit's `handle` hook WRAPS `resolve(event)`, so — unlike Nuxt/Nitro — the edge handle can open a
// REAL per-request context around the whole request via `runInEdgeContext`: capture is correlated, and the
// incident upload is held past the Response by the resolved `waitUntil` (Cloudflare's ExecutionContext on
// `event.platform.context`, else the platform-global `waitUntil` of `cloudflare:workers` when the adapter
// gives no `event.platform` (SvelteKit 3 + adapter-cloudflare 9), else Vercel Edge's request-context symbol). This is the differentiator —
// Sentry does not support SvelteKit on edge.
//
//   // hooks.server.ts (edge — adapter-vercel `runtime: 'edge'` / adapter-cloudflare)
//   const client = registerServerEdge(appToken);
//   export const handle = createEdgeHandle({ getClient: () => client });
//   export const handleError = handleErrorWithBugsee();  // reports INSIDE the edge context (correlated)
//
// Edge subpath (composes @bugsee/vercel-edge) → never the portable `.`/`./server` entries. The trace `<meta>`
// injection is reused from the node handle (a no-op on edge until per-invocation traces are minted — v2).
import { type AttributeValue, getCarrierClient, readCallerOptions } from '@bugsee/core';
import {
  type Bugsee,
  type BugseeEdgeLaunchOptions,
  type EdgeExecutionContext,
  launchEdge,
  runInEdgeContext,
} from '@bugsee/vercel-edge';
import { relaunchEdge, rememberEdgeLaunch } from '@bugsee/vercel-edge/relaunch-edge';
import type { SvelteKitHandle, SvelteKitHandleInput, SvelteKitResolveOptions } from './handle';
import { injectTraceMeta, resolveDocumentPolicy, withDocumentPolicy } from './handle';

export interface SvelteKitEdgeOptions extends BugseeEdgeLaunchOptions {
  /** Test/advanced seam: the edge launch. Default `@bugsee/vercel-edge` `launchEdge`. */
  launch?: (appToken: string, options: BugseeEdgeLaunchOptions) => Bugsee;
}

/** Start Bugsee for the SvelteKit EDGE runtime. Returns the started client (pass it to `createEdgeHandle`). */
export function registerServerEdge(
  appToken: string,
  givenOptions: SvelteKitEdgeOptions = {},
): Bugsee {
  // Read ONCE, guarded (round 20): destructuring the argument RAW threw out of startup on `null` or a revoked Proxy.
  const { launch = launchEdge, ...launchOptions } = readCallerOptions<SvelteKitEdgeOptions>(
    'registerServerEdge',
    givenOptions,
  );
  const client = launch(appToken, launchOptions);
  rememberEdgeLaunch(launch, launchOptions.carrier); // the default for a plain relaunch()
  return client;
}

type WaitUntilFn = (promise: Promise<unknown>) => void;

export interface CreateEdgeHandleOptions {
  /** Resolve the Bugsee client. Default: the isolate carrier singleton. */
  getClient?: () => Bugsee | undefined;
  /** Serve HTML pages with `Document-Policy: js-profiling` (browser CPU profiling). Default `false`; see `createHandle`. */
  jsProfilingDocumentPolicy?: boolean;
  /**
   * Test/advanced seam: load the platform-global `waitUntil` used when `event.platform.context` is absent
   * (adapter-cloudflare 9 / SvelteKit 3). Default: `import('cloudflare:workers')` on workerd, nothing elsewhere.
   */
  loadWaitUntil?: () => Promise<WaitUntilFn | undefined>;
}

// adapter-cloudflare >= 9 (SvelteKit 3) no longer provides `event.platform`; the Workers runtime instead
// exposes a request-scoped `waitUntil` from the built-in `cloudflare:workers` module. The specifier is held
// in a variable so no bundler tries to resolve it (it only exists on workerd) and Vercel Edge / Node never
// pay for, or fail on, it. A failed import is cached as "unavailable" (the request degrades to no
// `waitUntil`), but on workerd — where the module MUST exist — the failure is surfaced once with a warning
// instead of silently leaving every incident upload unprotected from the isolate being torn down.
const CLOUDFLARE_WORKERS = 'cloudflare:workers';

const isWorkerd = (): boolean =>
  (globalThis as { navigator?: { userAgent?: unknown } }).navigator?.userAgent ===
  'Cloudflare-Workers';

async function loadCloudflareWaitUntil(): Promise<WaitUntilFn | undefined> {
  // On Vercel Edge `resolveWaitUntil` reads the request-context symbol; do not probe workerd there.
  if (typeof (globalThis as { EdgeRuntime?: unknown }).EdgeRuntime === 'string') return undefined;
  const warn = (why: string): void => {
    // Off workerd (Node, tests) the import legitimately fails: only workerd is expected to have it.
    if (isWorkerd())
      console.warn(
        `[bugsee] sveltekit/edge: no waitUntil from 'cloudflare:workers' (${why}); incident uploads may be cut off when the response returns. Update wrangler/workerd, and make sure no bundler rewrites the dynamic 'cloudflare:workers' import.`,
      );
  };
  let mod: { waitUntil?: unknown };
  try {
    mod = (await import(/* @vite-ignore */ /* webpackIgnore: true */ CLOUDFLARE_WORKERS)) as {
      waitUntil?: unknown;
    };
  } catch (e) {
    warn(`import failed: ${String(e)}`);
    return undefined;
  }
  if (typeof mod.waitUntil === 'function') return mod.waitUntil as WaitUntilFn;
  warn('the module exports no waitUntil function');
  return undefined;
}

/** SvelteKit's adapter-cloudflare puts the platform `ExecutionContext` (with `waitUntil`) on
 *  `event.platform.context` (adapter <= 7); adapter 9 and Vercel Edge have none — the former falls back to
 *  `cloudflare:workers`, the latter to the global symbol read by `resolveWaitUntil`. */
function edgeCtxFromEvent(event: unknown): EdgeExecutionContext | undefined {
  return (event as { platform?: { context?: EdgeExecutionContext } } | null | undefined)?.platform
    ?.context;
}

/** Per-request attributes stamped on the edge context (merged into any incident report). */
function edgeAttributes(event: unknown): Record<string, AttributeValue> {
  const e = event as
    | { request?: { method?: string }; url?: { pathname?: string }; route?: { id?: string | null } }
    | null
    | undefined;
  const attrs: Record<string, AttributeValue> = {};
  if (e?.request?.method !== undefined) attrs['http.method'] = e.request.method;
  if (e?.url?.pathname !== undefined) attrs['http.target'] = e.url.pathname;
  if (typeof e?.route?.id === 'string' && e.route.id !== '') attrs['http.route'] = e.route.id;
  return attrs;
}

/**
 * Build a SvelteKit EDGE `handle` hook: run `resolve(event)` inside a per-request Bugsee edge context
 * (correlated capture + incident flush via `waitUntil`) and inject the trace `<meta>`. When no client is
 * launched it degrades to a plain `resolve` (no context).
 */
export function createEdgeHandle(givenOptions: CreateEdgeHandleOptions = {}): SvelteKitHandle {
  // Read ONCE, guarded (round 20): `options.getClient` was read RAW, so `null` or a revoked Proxy threw out of building the hook.
  const options = readCallerOptions<CreateEdgeHandleOptions>('createEdgeHandle', givenOptions);
  const getClient = options.getClient ?? (() => getCarrierClient<Bugsee>());
  // `getClient` is APPLICATION-supplied and needs no SDK bug to throw (a TDZ'd module binding, a lazy
  // import, a throwing getter). This handle wraps EVERY SSR request, so an unguarded throw here would turn
  // the whole site into a 500 — the SDK breaking the app it exists to observe. A failed resolve degrades to
  // "not launched", exactly like a `getClient` that returns undefined. (Same shape as the @bugsee/react
  // `report.ts` and hono `options.user`.)
  const resolveClient = (): Bugsee | undefined => {
    try {
      return getClient();
    } catch {
      return undefined;
    }
  };
  // Resolved at most once per handle (a rejected/absent module is cached as undefined).
  const loadWaitUntil = options.loadWaitUntil ?? loadCloudflareWaitUntil;
  let platformWaitUntil: Promise<WaitUntilFn | undefined> | undefined;
  const resolvePlatformCtx = async (): Promise<EdgeExecutionContext | undefined> => {
    // Contain a loader that throws synchronously or returns a non-promise too (an app-supplied seam must
    // never fail the request).
    platformWaitUntil ??= Promise.resolve()
      .then(loadWaitUntil)
      .catch(() => undefined);
    const waitUntil = await platformWaitUntil;
    return typeof waitUntil === 'function' ? { waitUntil } : undefined;
  };
  const documentPolicy = resolveDocumentPolicy(options.jsProfilingDocumentPolicy);
  const handle = <E, R>({
    event,
    resolve,
  }: SvelteKitHandleInput<E, R>): R | Promise<Awaited<R>> => {
    const resolveOptions: SvelteKitResolveOptions = {
      transformPageChunk: ({ html }) => injectTraceMeta(html, { getClient: resolveClient }),
    };
    const client = resolveClient();
    if (client === undefined) return resolve(event, resolveOptions);
    const attributes = edgeAttributes(event);
    const run = (ctx: EdgeExecutionContext | undefined) =>
      runInEdgeContext(
        client,
        { ctx, attributes },
        () => resolve(event, resolveOptions) as Awaited<R>,
      );
    const eventCtx = edgeCtxFromEvent(event);
    // Adapter provided a context (Kit 2 / adapter-cloudflare <= 7): go straight in, no loader round-trip.
    if (typeof eventCtx?.waitUntil === 'function') return run(eventCtx);
    return resolvePlatformCtx().then(run);
  };
  return documentPolicy
    ? <E, R>(input: SvelteKitHandleInput<E, R>) => withDocumentPolicy(handle(input))
    : handle;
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

/**
 * Stop the running client and launch again with the remembered token through the SAME launch seam
 * `registerServerEdge` was installed with (default `launchEdge`), so a custom launch (e.g. Cloudflare's) is re-run
 * rather than silently replaced by the plain edge one the `@bugsee/vercel-edge` `relaunch` would use.
 * That install-time seam is remembered on the carrier and is the DEFAULT here; an explicit `launch`
 * argument wins and is remembered in turn.
 * Bugsee options return to their defaults; integration seams are kept. Rejects when nothing was launched.
 */
export function relaunch(options: SvelteKitEdgeOptions = {}): Promise<Bugsee> {
  return relaunchEdge(options);
}
