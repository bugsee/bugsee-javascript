import { readCallerOptions } from '@bugsee/util';
import { runInEdgeContext } from '@bugsee/vercel-edge';
import type {
  ExportedHandler,
  MessageBatch,
  ScheduledController,
  TraceItem,
} from './cloudflare-types';
import {
  emailAttributes,
  queueAttributes,
  scheduledAttributes,
  tailAttributes,
} from './handler-attributes';
import { instrumentEdgeClass } from './instrument-class';
import {
  type BugseeWorkerConfig,
  createInvocationSettings,
  createLazyLauncher,
} from './launch-config';
import { cloudflareRequestAttributes } from './request-cf';

// The unified Cloudflare Workers instrumentation wrapper. Cloudflare module
// Workers export a handler OBJECT (`export default { fetch, scheduled, queue, email, tail }`); each method is a
// distinct invocation type, and the non-fetch ones have NO incoming Request, so a fetch-only SDK misses cron /
// queue / email / tail entirely. `withBugsee` wraps every PRESENT method so it runs in its own Bugsee context
// (stamped with the trigger's faas.* attributes), captures + rethrows errors, and flushes via that handler's
// `ctx.waitUntil` — all on the shared `runInEdgeContext` core. Absent methods are left untouched.
//
// It ALSO accepts a WorkerEntrypoint CLASS (matching @sentry/cloudflare's `withSentry`): an entrypoint's ctx/env
// come from the constructor (not per-method), so a class is instrumented via the class-mixin core. Durable
// Objects use the separate `instrumentDurableObject` (they're bound separately, not the module's handler).

/** Options for instrumenting a WorkerEntrypoint class. */
export interface WorkerEntrypointInstrumentOptions {
  /** Also instrument arbitrary RPC methods on the entrypoint (default `false`): `true` = all, or a name list. */
  instrumentRpcMethods?: boolean | string[];
}

// biome-ignore lint/suspicious/noExplicitAny: the class-mixin constraint needs `any[]` constructor args (see instrument-class.ts) so the returned subclass can `super(...args)` over the user's WorkerEntrypoint base.
type WorkerEntrypointClass = new (...args: any[]) => object;

// Overload 1 is PRECISE, so an inline `{ fetch(req, env, ctx) {...} }` is contextually typed (`ctx:
// ExecutionContext`; `env` defaults to `any` so `(env) => env.TOKEN` compiles unannotated, see
// BugseeWorkerConfig). Overload 2 is the LOOSE fallback for a handler typed against a richer context or env
// (Hono's `app.fetch` declares an optional `env` and a full ExecutionContext; `@cloudflare/workers-types`
// handlers declare theirs), which would fail the precise overload by parameter contravariance. It returns
// ONLY the handler methods: the wrapper is a plain-object copy, so any other member of a class instance
// (Hono's `route`, `basePath`, ...) does not exist on the returned value. The handler's methods are called
// UNBOUND, so a class instance whose `fetch` is a prototype method using `this` is not supported (Hono
// defines `fetch` as an own arrow property, so it is).
// biome-ignore lint/suspicious/noExplicitAny: `Env` defaults to `any` so `(env) => env.TOKEN` compiles unannotated (see BugseeWorkerConfig).
export function withBugsee<Env = any, H extends ExportedHandler<Env> = ExportedHandler<Env>>(
  config: BugseeWorkerConfig<Env>,
  handler: H,
): H;
// biome-ignore lint/suspicious/noExplicitAny: see above — a precise Env/ctx here rejects correctly-typed handlers.
export function withBugsee<H extends ExportedHandler<any, any>>(
  config: BugseeWorkerConfig,
  handler: H,
): Pick<H, Extract<keyof H, keyof ExportedHandler>>;
// biome-ignore lint/suspicious/noExplicitAny: as above.
export function withBugsee<C extends WorkerEntrypointClass, Env = any>(
  config: BugseeWorkerConfig<Env>,
  entrypoint: C,
  options?: WorkerEntrypointInstrumentOptions,
): C;
export function withBugsee(
  config: BugseeWorkerConfig,
  handlerOrEntrypoint: ExportedHandler | WorkerEntrypointClass,
  givenOptions: WorkerEntrypointInstrumentOptions = {},
): unknown {
  // Read ONCE, guarded (round 22): a revoked Proxy threw out of the module's top level (the export is built at import), and an options
  // class's getters are read with the instance as receiver.
  const options = readCallerOptions<WorkerEntrypointInstrumentOptions>('withBugsee', givenOptions);
  const { settings, onResolved } = createInvocationSettings();
  const ensureClient = createLazyLauncher(config, onResolved);

  // A WorkerEntrypoint is a CLASS (typeof 'function') — its ctx/env come from the constructor; a module handler
  // is a plain OBJECT. Instrument the class via the shared class-mixin core (the same fetch/scheduled/queue/
  // email/tail attribute builders), with opt-in arbitrary RPC methods.
  if (typeof handlerOrEntrypoint === 'function') {
    return instrumentEdgeClass(
      ensureClient,
      handlerOrEntrypoint,
      [
        { name: 'fetch', attributes: (args) => cloudflareRequestAttributes(args[0] as Request) },
        {
          name: 'scheduled',
          attributes: (args) => scheduledAttributes(args[0] as ScheduledController),
        },
        { name: 'queue', attributes: (args) => queueAttributes(args[0] as MessageBatch) },
        { name: 'email', attributes: () => emailAttributes() },
        { name: 'tail', attributes: (args) => tailAttributes(args[0] as ReadonlyArray<TraceItem>) },
      ],
      options.instrumentRpcMethods ?? false,
      false,
      undefined,
      settings,
    );
  }

  const handler = handlerOrEntrypoint;
  const wrapped: ExportedHandler = { ...handler };

  const fetchFn = handler.fetch;
  if (fetchFn !== undefined) {
    wrapped.fetch = (request, env, ctx) =>
      runInEdgeContext(
        ensureClient(env),
        { attributes: cloudflareRequestAttributes(request), ctx, ...settings },
        () => fetchFn(request, env, ctx),
      );
  }
  const scheduledFn = handler.scheduled;
  if (scheduledFn !== undefined) {
    wrapped.scheduled = (controller, env, ctx) =>
      runInEdgeContext(
        ensureClient(env),
        { attributes: scheduledAttributes(controller), ctx, ...settings },
        () => scheduledFn(controller, env, ctx),
      );
  }
  const queueFn = handler.queue;
  if (queueFn !== undefined) {
    wrapped.queue = (batch, env, ctx) =>
      runInEdgeContext(
        ensureClient(env),
        { attributes: queueAttributes(batch), ctx, ...settings },
        () => queueFn(batch, env, ctx),
      );
  }
  const emailFn = handler.email;
  if (emailFn !== undefined) {
    wrapped.email = (message, env, ctx) =>
      runInEdgeContext(ensureClient(env), { attributes: emailAttributes(), ctx, ...settings }, () =>
        emailFn(message, env, ctx),
      );
  }
  const tailFn = handler.tail;
  if (tailFn !== undefined) {
    wrapped.tail = (events, env, ctx) =>
      runInEdgeContext(
        ensureClient(env),
        { attributes: tailAttributes(events), ctx, ...settings },
        () => tailFn(events, env, ctx),
      );
  }
  return wrapped;
}
