// @bugsee/cloudflare — Cloudflare Workers (workerd): the @bugsee/vercel-edge edge composition with the platform
// identity defaulted to 'workers'. ctx.waitUntil comes from the handler's 3rd arg `(req, env, ctx)`;
// AsyncLocalStorage needs the `nodejs_compat`/`nodejs_als` compatibility flag (degrades to a single-slot store
// + one-time warning otherwise). See the README.
//
// Re-export the ENTIRE edge surface (withBugseeFetch, buildEdgeEnvironment, createEdgeRequestContextStore,
// resolveWaitUntil, createEdgeUnhandledRejectionProvider, EdgeContextStoreToken, launchEdge, types) ...
export * from '@bugsee/vercel-edge';
// The Cloudflare handler surface: the unified `withBugsee` wrapper (fetch + scheduled/queue/email/tail) + the
// structural handler types.
export type {
  Awaitable,
  EmailMessage,
  ExecutionContext,
  ExportedHandler,
  MessageBatch,
  ScheduledController,
  TraceItem,
} from './cloudflare-types';
// Hono on Workers: `app.onError(honoOnError())` reports errors Hono swallows into a 500 before `withBugsee` sees them.
export {
  type HonoErrorContextLike,
  type HonoErrorHandler,
  type HonoOnErrorOptions,
  honoOnError,
} from './hono';
// Class-based handlers: Durable Objects via instrumentDurableObject; WorkerEntrypoint via withBugsee.
export {
  type DurableObjectInstrumentOptions,
  instrumentDurableObject,
} from './instrument-durable-object';
// ... then shadow the re-exported (edge-light) `launch` with Cloudflare's, which defaults platformType to
// 'workers' (an explicit named export wins over `export *` for the same name).
export { launch } from './launch';
export type { BugseeWorkerConfig } from './launch-config';
// ... and `relaunch` likewise re-runs THIS launch (shadowing the plain-edge `relaunch` of the `export *`).
export { relaunch } from './relaunch';
// request.cf geo/network enrichment — applied to fetch by `withBugsee`; exposed for manual DO-fetch use.
export { cfAttributes, cloudflareRequestAttributes } from './request-cf';
export { type WorkerEntrypointInstrumentOptions, withBugsee } from './with-bugsee';
