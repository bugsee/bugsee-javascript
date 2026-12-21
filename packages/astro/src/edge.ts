// @bugsee/astro — edge (Vercel Edge / Cloudflare) composition.
//
// Astro's middleware WRAPS `next()`, so — like SvelteKit — the edge middleware opens a REAL per-request
// context around the request via `runInEdgeContext`: correlated capture + the incident upload held past the
// Response by the resolved `waitUntil` (Cloudflare's ExecutionContext on `context.locals.runtime.ctx`, else
// Vercel Edge's global request-context symbol). It reuses the node middleware's trace injection on success.
// On a thrown route error, `runInEdgeContext` captures + rethrows (so Astro renders its error page) — so the
// edge middleware does NOT also run the node middleware's try/catch (avoids a double report).
//
// Edge subpath (composes @bugsee/vercel-edge) → never the portable `.`/`./middleware`/`./server` entries.
import {
  type AttributeValue,
  getCarrierClient,
  readCallerOptions,
  resolveFailClosedBoolean,
} from '@bugsee/core';
import { sanitizeUrl } from '@bugsee/protocol';
import {
  type Bugsee,
  type BugseeEdgeLaunchOptions,
  type EdgeExecutionContext,
  launchEdge,
  runInEdgeContext,
} from '@bugsee/vercel-edge';
import { relaunchEdge, rememberEdgeLaunch } from '@bugsee/vercel-edge/relaunch-edge';
import type { AstroMiddleware, AstroMiddlewareContext } from './middleware';
import { injectTraceIntoResponse, withJsProfilingDocumentPolicy } from './middleware';

export interface AstroEdgeOptions extends BugseeEdgeLaunchOptions {
  /** Test/advanced seam: the edge launch. Default `@bugsee/vercel-edge` `launchEdge`. */
  launch?: (appToken: string, options: BugseeEdgeLaunchOptions) => Bugsee;
}

/** Start Bugsee for the Astro EDGE runtime. Returns the started client (pass it to `createEdgeMiddleware`). */
export function registerServerEdge(appToken: string, givenOptions: AstroEdgeOptions = {}): Bugsee {
  // Read ONCE, guarded (round 20): destructuring the argument RAW threw out of startup on `null` or a revoked Proxy.
  const { launch = launchEdge, ...launchOptions } = readCallerOptions<AstroEdgeOptions>(
    'registerServerEdge',
    givenOptions,
  );
  const client = launch(appToken, launchOptions);
  rememberEdgeLaunch(launch, launchOptions.carrier); // the default for a plain relaunch()
  return client;
}

export interface CreateEdgeMiddlewareOptions {
  /** Resolve the Bugsee client. Default: the isolate carrier singleton. */
  getClient?: () => Bugsee | undefined;
  /** Serve rendered HTML pages with `Document-Policy: js-profiling` (browser CPU profiling). Default `false`; the same option and rules as `createBugseeMiddleware`. */
  jsProfilingDocumentPolicy?: boolean;
}

/** The edge context we read — Astro's `@astrojs/cloudflare` exposes the platform `ExecutionContext` (with
 *  `waitUntil`) at `context.locals.runtime.ctx`; Vercel Edge has none (the global symbol is read instead). */
interface EdgeAstroContext extends AstroMiddlewareContext {
  locals?: { runtime?: { ctx?: EdgeExecutionContext } };
}

function edgeCtxFromContext(context: EdgeAstroContext): EdgeExecutionContext | undefined {
  return context?.locals?.runtime?.ctx;
}

/** Per-request attributes stamped on the edge context. */
function edgeAttributes(context: AstroMiddlewareContext): Record<string, AttributeValue> {
  const attrs: Record<string, AttributeValue> = {};
  const method = context?.request?.method;
  const url = context?.request?.url;
  if (method !== undefined) attrs['http.method'] = method;
  // Astro exposes the FULL request URL (query included), unlike vercel-edge's pathname reduction — so it
  // needs the same scrub the network path got.
  if (url !== undefined) attrs['http.url'] = sanitizeUrl(url);
  return attrs;
}

/**
 * Build an Astro EDGE `onRequest` middleware: run `next()` inside a per-request Bugsee edge context
 * (correlated capture + incident flush via `waitUntil`) and inject the trace `<meta>` on success. Degrades
 * to a plain `next()` when no client is launched.
 */
export function createEdgeMiddleware(
  givenOptions: CreateEdgeMiddlewareOptions = {},
): AstroMiddleware {
  // Read ONCE, guarded (round 20): `options.getClient` was read RAW, so `null` or a revoked Proxy threw out of building the middleware.
  const options = readCallerOptions<CreateEdgeMiddlewareOptions>(
    'createEdgeMiddleware',
    givenOptions,
  );
  const resolveClient = options.getClient ?? (() => getCarrierClient<Bugsee>());
  const documentPolicy = resolveFailClosedBoolean(options.jsProfilingDocumentPolicy, false);
  return (context, next) => {
    const client = resolveClient();
    // No client: a plain next(), but the opt-in header is not about the SDK being launched, so it still applies.
    if (client === undefined) {
      return documentPolicy ? next().then(withJsProfilingDocumentPolicy) : next();
    }
    return runInEdgeContext(
      client,
      { ctx: edgeCtxFromContext(context), attributes: edgeAttributes(context) },
      async () => {
        const injected = await injectTraceIntoResponse(await next(), { getClient: () => client });
        return documentPolicy ? withJsProfilingDocumentPolicy(injected) : injected;
      },
    );
  };
}

/** The ready-made edge middleware bound to the carrier client — the `addMiddleware` entrypoint the Integration
 *  wires for edge (`{ entrypoint: '@bugsee/astro/edge', order: 'pre' }`). */
export const onRequest: AstroMiddleware = createEdgeMiddleware();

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
export function relaunch(options: AstroEdgeOptions = {}): Promise<Bugsee> {
  return relaunchEdge(options);
}
