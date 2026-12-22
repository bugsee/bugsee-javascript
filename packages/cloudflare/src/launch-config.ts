import { readCallerOptions } from '@bugsee/util';
import type { Bugsee, BugseeEdgeLaunchOptions } from '@bugsee/vercel-edge';
import { adoptLaunchedOnError, getLaunchedClient, getLaunchedOnError, launch } from './launch';

// Shared launch config + a lazy per-isolate launcher. Because `env` (and thus
// the app token, a Worker SECRET) is NOT available at module scope on Cloudflare, the client must be launched
// from inside a handler/constructor where `env` exists. Both `withBugsee` (handler objects / WorkerEntrypoint
// classes) and `instrumentDurableObject` reuse this so the launch happens lazily on the first invocation/
// construction and is cached for the isolate's lifetime.

/** The launch options plus the per-invocation flush deadline. `flushTimeoutMs` belongs to the wrapper, not to the launch: it is read
 *  out of the config and is never handed to `launch`. */
export type BugseeWorkerLaunchOptions = BugseeEdgeLaunchOptions & {
  /** Deadline in milliseconds for the incident flush the Worker defers to `ctx.waitUntil` (default 15 s). It applies to Worker handlers only; a Durable Object uses its own `flushTimeoutMs` option. An invalid value (`NaN`, negative, not a number) falls back to the default and is reported once through `onError`. */
  flushTimeoutMs?: number;
};

/** Launch config for a Cloudflare Worker: a CALLBACK that receives `env` (the usual case — the token is a
 *  Worker secret), or a static token string / options object when the token is a plain constant. */
// `Env` defaults to `any` (not `unknown`): the documented `(env) => env.BUGSEE_APP_TOKEN` must compile
// without the app declaring its bindings first. Annotate the parameter (`(env: Env) => env.TOKEN`) for a
// checked read.
// biome-ignore lint/suspicious/noExplicitAny: see above — an `unknown` env rejects the documented snippet.
export type BugseeWorkerConfig<Env = any> =
  | string
  | (BugseeWorkerLaunchOptions & { appToken: string })
  | ((env: Env) => string | (BugseeWorkerLaunchOptions & { appToken: string }));

/** Resolve a config (invoking the callback with `env` when it is one) into `{ appToken, options }`. */
export function resolveConfig<Env>(
  config: BugseeWorkerConfig<Env>,
  env: Env,
): { appToken: string; options: BugseeWorkerLaunchOptions } {
  const value = typeof config === 'function' ? config(env) : config;
  // Anything that is not an options object is taken as the token itself — including the `undefined` an unset
  // secret yields (`(env) => env.BUGSEE_APP_TOKEN`) — so launch() reports it instead of this destructure throwing.
  if (typeof value !== 'object' || value === null) {
    return { appToken: value as string, options: {} };
  }
  // Read ONCE, guarded (round 20): destructuring the application's object RAW threw on a revoked Proxy, out of the Worker's first
  // request. What cannot be read is left out (and told to the config's own `onError`, when that can be read).
  const { appToken, ...options } = readCallerOptions<
    BugseeWorkerLaunchOptions & { appToken: string }
  >('withBugsee', value);
  return { appToken: appToken as string, options };
}

/** A lazy launcher: launches the Cloudflare client on the first call (from `env`) and caches it, so later
 *  invocations/constructions reuse the one started client. Launchers share the isolate's client (see
 *  `getLaunchedClient`), so wrapping a Worker AND a Durable Object launches once. */
export function createLazyLauncher<Env>(
  config: BugseeWorkerConfig<Env>,
  /** Told the options the config resolved to, the one time it is resolved (before any launch). */
  onResolved?: (options: BugseeWorkerLaunchOptions) => void,
): (env: Env) => Bugsee {
  let client: Bugsee | undefined;
  return (env: Env): Bugsee => {
    if (client === undefined) {
      const { appToken, options } = resolveConfig(config, env);
      onResolved?.(options);
      // `withBugsee` and `instrumentDurableObject` each own a launcher, but the isolate has ONE client: reuse the
      // one the other wrapper (or a direct `launch()`) already started instead of reporting a repeat launch.
      // `flushTimeoutMs` is the wrapper's, not the launch's.
      const { flushTimeoutMs: _flushTimeoutMs, ...launchOptions } = options;
      client = getLaunchedClient(options.carrier) ?? launch(appToken, launchOptions);
      adoptLaunchedOnError(options.carrier, options.onError);
    }
    return client;
  };
}

type Sink = (error: unknown) => void;

/** The first of the candidates that is a function; anything else (a hostile or mistyped option) is no destination and never breaks
 *  the invocation. The runtime guards every call to it, and it is its own once-per-message key, so the same function is told once
 *  however it was reached. */
export function firstSink(...candidates: unknown[]): Sink | undefined {
  return candidates.find((candidate): candidate is Sink => typeof candidate === 'function');
}

/** What every wrapper hands `runInEdgeContext` for the config it was given: where SDK-internal problems go (the config's own `onError`,
 *  else the one the isolate's client was launched with) and the config's `flushTimeoutMs` (the Worker handlers use both; a Durable Object takes only `onError`, since its flush holds the response open and has its own `flushTimeoutMs` option). Getters: the config is resolved by the lazy launcher
 *  on the first invocation, and the isolate's client may gain its `onError` later. Read it AFTER `ensureClient`. */
export function createInvocationSettings(): {
  settings: { readonly flushTimeoutMs?: number; readonly onError?: Sink };
  onResolved: (options: BugseeWorkerLaunchOptions) => void;
} {
  let configOnError: unknown;
  let configCarrier: object | undefined;
  let flushTimeoutMs: number | undefined;
  return {
    onResolved: (options) => {
      configOnError = options.onError;
      configCarrier = options.carrier;
      flushTimeoutMs = options.flushTimeoutMs;
    },
    settings: {
      get flushTimeoutMs() {
        return flushTimeoutMs;
      },
      get onError() {
        return firstSink(configOnError, getLaunchedOnError(configCarrier));
      },
    },
  };
}
