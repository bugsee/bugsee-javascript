import { readCallerOptions } from '@bugsee/util';
import type { Bugsee, BugseeEdgeLaunchOptions } from '@bugsee/vercel-edge';
import { adoptLaunchedOnError, getLaunchedClient, launch } from './launch';

// Shared launch config + a lazy per-isolate launcher. Because `env` (and thus
// the app token, a Worker SECRET) is NOT available at module scope on Cloudflare, the client must be launched
// from inside a handler/constructor where `env` exists. Both `withBugsee` (handler objects / WorkerEntrypoint
// classes) and `instrumentDurableObject` reuse this so the launch happens lazily on the first invocation/
// construction and is cached for the isolate's lifetime.

/** Launch config for a Cloudflare Worker: a CALLBACK that receives `env` (the usual case — the token is a
 *  Worker secret), or a static token string / options object when the token is a plain constant. */
// `Env` defaults to `any` (not `unknown`): the documented `(env) => env.BUGSEE_APP_TOKEN` must compile
// without the app declaring its bindings first. Annotate the parameter (`(env: Env) => env.TOKEN`) for a
// checked read.
// biome-ignore lint/suspicious/noExplicitAny: see above — an `unknown` env rejects the documented snippet.
export type BugseeWorkerConfig<Env = any> =
  | string
  | (BugseeEdgeLaunchOptions & { appToken: string })
  | ((env: Env) => string | (BugseeEdgeLaunchOptions & { appToken: string }));

/** Resolve a config (invoking the callback with `env` when it is one) into `{ appToken, options }`. */
export function resolveConfig<Env>(
  config: BugseeWorkerConfig<Env>,
  env: Env,
): { appToken: string; options: BugseeEdgeLaunchOptions } {
  const value = typeof config === 'function' ? config(env) : config;
  // Anything that is not an options object is taken as the token itself — including the `undefined` an unset
  // secret yields (`(env) => env.BUGSEE_APP_TOKEN`) — so launch() reports it instead of this destructure throwing.
  if (typeof value !== 'object' || value === null) {
    return { appToken: value as string, options: {} };
  }
  // Read ONCE, guarded (round 20): destructuring the application's object RAW threw on a revoked Proxy, out of the Worker's first
  // request. What cannot be read is left out (and told to the config's own `onError`, when that can be read).
  const { appToken, ...options } = readCallerOptions<
    BugseeEdgeLaunchOptions & { appToken: string }
  >('withBugsee', value);
  return { appToken: appToken as string, options };
}

/** A lazy launcher: launches the Cloudflare client on the first call (from `env`) and caches it, so later
 *  invocations/constructions reuse the one started client. Launchers share the isolate's client (see
 *  `getLaunchedClient`), so wrapping a Worker AND a Durable Object launches once. */
export function createLazyLauncher<Env>(
  config: BugseeWorkerConfig<Env>,
  /** Told the options the config resolved to, the one time it is resolved (before any launch). */
  onResolved?: (options: BugseeEdgeLaunchOptions) => void,
): (env: Env) => Bugsee {
  let client: Bugsee | undefined;
  return (env: Env): Bugsee => {
    if (client === undefined) {
      const { appToken, options } = resolveConfig(config, env);
      onResolved?.(options);
      // `withBugsee` and `instrumentDurableObject` each own a launcher, but the isolate has ONE client: reuse the
      // one the other wrapper (or a direct `launch()`) already started instead of reporting a repeat launch.
      client = getLaunchedClient(options.carrier) ?? launch(appToken, options);
      adoptLaunchedOnError(options.carrier, options.onError);
    }
    return client;
  };
}
