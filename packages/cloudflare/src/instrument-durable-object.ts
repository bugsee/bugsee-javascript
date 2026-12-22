import { readCallerOptions } from '@bugsee/util';
import type { AttributeValue } from '@bugsee/vercel-edge';
import { instrumentEdgeClass } from './instrument-class';
import { getLaunchedOnError } from './launch';
import { type BugseeWorkerConfig, createLazyLauncher } from './launch-config';
import { cloudflareRequestAttributes } from './request-cf';

// Durable Object instrumentation (follows @sentry/cloudflare's
// `instrumentDurableObjectWithSentry`). A DO is a CLASS bound separately (not a module handler), and it receives
// its `ctx` (a DurableObjectState, which has `waitUntil`) + `env` in the CONSTRUCTOR — so it can't use the
// handler-object `withBugsee`. This wraps the DO class so its lifecycle methods (`fetch` + `alarm`) each run in
// a Bugsee context + flush via the constructor's `ctx`; arbitrary RPC methods are opt-in (default off, matching
// Sentry's `instrumentPrototypeMethods`).

type Sink = (error: unknown) => void;

/** The first of the candidates that is a function; anything else (a hostile or mistyped option) is no destination and never breaks
 *  the invocation. The runtime guards every call to it, and it is its own once-per-message key, so the same function is told once
 *  however it was reached. */
function firstSink(...candidates: unknown[]): Sink | undefined {
  return candidates.find((candidate): candidate is Sink => typeof candidate === 'function');
}

/** The DO id as the tenant key. Defensive: `id` is absent in tests/stubs and a throwing `toString` must
 *  never break construction, so anything unusable yields `undefined` (no owner → no partitioning). */
function durableObjectOwner(ctx: unknown): string | undefined {
  try {
    const id = (ctx as { id?: { toString?: () => string } } | undefined)?.id;
    const value = id?.toString?.();
    return typeof value === 'string' && value !== '' ? value : undefined;
  } catch {
    return undefined;
  }
}

const handlerAttributes = (handler: string): Record<string, AttributeValue> => ({
  'cloudflare.handler': handler,
});
const alarmAttributes = (): Record<string, AttributeValue> => ({
  'faas.trigger': 'timer',
  'cloudflare.handler': 'durable_object.alarm',
});

export interface DurableObjectInstrumentOptions {
  /** Also instrument arbitrary RPC / prototype methods (default `false`): `true` = all, or a list of names. */
  instrumentRpcMethods?: boolean | string[];
  /**
   * Deadline in milliseconds for the incident flush, default 3 s (`AWAITED_FLUSH_TIMEOUT_MS`).
   *
   * A Durable Object's `ctx.waitUntil` is inert, so the flush is AWAITED in-request — it holds the
   * response open, which is why the default is short. That also makes this the one path where the
   * default reaches zero upload retries (the first backoff is ~10 s away), so raise it if your budget
   * allows and delivery matters more than latency. `Number.POSITIVE_INFINITY` (or 2^31-1 ms and more)
   * restores the old unbounded behaviour. An invalid value (`NaN`, negative, not a number) falls back to the
   * default and is reported through `onError` (once per distinct
   * value, and not at all without one).
   */
  flushTimeoutMs?: number;
  /** Where SDK-internal failures of the instrumented invocation are reported (an invalid `flushTimeoutMs`, an abandoned flush, a failed capture or flush). Never thrown into the invocation. When omitted it falls back to the `onError` in this class's own launch config, then to the `onError` of the client running in the same isolate (the Worker's `withBugsee` / `launch` config, once the isolate's client has one; if a Durable Object launched it first, the first launch config with an `onError` that has run supplies it); only the first one that is set receives a report. Without any, they are dropped. */
  onError?: (error: unknown) => void;
}

// biome-ignore lint/suspicious/noExplicitAny: the class-mixin constraint requires `any[]` constructor args (see instrument-class.ts) so the returned subclass can `super(...args)` over the user's DO base.
type DurableObjectClass = new (...args: any[]) => object;

/** Instrument a Durable Object class — wrap the EXPORT, not just the impl:
 *  `export const MyDO = instrumentDurableObject(env => env.BUGSEE_APP_TOKEN, MyDOClass)`. Its `fetch` (with http +
 *  request.cf attrs) and `alarm` run in a Bugsee context + capture + flush via the DO's `ctx.waitUntil`. Pass
 *  `{ instrumentRpcMethods: true | [names] }` to also instrument arbitrary RPC methods. The client launches
 *  lazily from the constructor `env` (a Worker secret), cached per-isolate. */
// biome-ignore lint/suspicious/noExplicitAny: `Env` defaults to `any` so `(env) => env.TOKEN` compiles unannotated (see BugseeWorkerConfig).
export function instrumentDurableObject<C extends DurableObjectClass, Env = any>(
  config: BugseeWorkerConfig<Env>,
  durableObjectClass: C,
  givenOptions: DurableObjectInstrumentOptions = {},
): C {
  // Read ONCE, guarded (round 22): a revoked Proxy threw out of the module's top level (the export is built at import), and an options
  // class's getters are read with the instance as receiver.
  const options = readCallerOptions<DurableObjectInstrumentOptions>(
    'instrumentDurableObject',
    givenOptions,
  );
  // The runtime hands the constructor `env`, whatever the app declared it as.
  // The destination of a report: this class's own `onError`, else the one in its launch config, else the client's in this isolate (read when the
  // report is made: the Worker's launch may come after this class is declared). Undefined while there is none.
  let configOnError: ((error: unknown) => void) | undefined;
  let configCarrier: object | undefined;
  const ensureClient = createLazyLauncher(
    config as BugseeWorkerConfig<unknown>,
    (launchOptions) => {
      configOnError = launchOptions.onError;
      configCarrier = launchOptions.carrier;
    },
  );
  return instrumentEdgeClass(
    ensureClient,
    durableObjectClass,
    [
      { name: 'fetch', attributes: (args) => cloudflareRequestAttributes(args[0] as Request) },
      { name: 'alarm', attributes: alarmAttributes },
      // WebSocket Hibernation handlers — the hot path for real-time DOs; capture errors there by default.
      {
        name: 'webSocketMessage',
        attributes: () => handlerAttributes('durable_object.websocket_message'),
      },
      {
        name: 'webSocketClose',
        attributes: () => handlerAttributes('durable_object.websocket_close'),
      },
      {
        name: 'webSocketError',
        attributes: () => handlerAttributes('durable_object.websocket_error'),
      },
    ],
    options.instrumentRpcMethods ?? false,
    true, // a DO's ctx.waitUntil is a no-op → await the flush in-request (see edge-context.ts awaitFlush)
    // The TENANT key: a Durable Object id identifies the customer/room/user this instance serves, and many
    // instances share one isolate. Without it their capture shares one ring and an incident in one uploads
    // every other tenant's data.
    durableObjectOwner,
    {
      ...(options.flushTimeoutMs !== undefined ? { flushTimeoutMs: options.flushTimeoutMs } : {}),
      // A getter: the destination is resolved at each invocation.
      get onError() {
        return firstSink(options.onError, configOnError, getLaunchedOnError(configCarrier));
      },
    },
  );
}
