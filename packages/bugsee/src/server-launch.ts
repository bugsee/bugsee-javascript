import { readCallerOptions } from '@bugsee/core';
import type { BugseeLaunchOptions, LaunchResult, Bugsee as NodeBugsee } from '@bugsee/node';
import type { PerformanceFacade } from '@bugsee/performance';
import { withPerformanceFacade } from './performance-facade';
import { type UmbrellaExtensionOptions, wireUmbrella } from './wire';

// The shared umbrella launch() for every SERVER runtime — node and bun.
//
// Both run the same composition: a platform `launchCore`, then the on-by-default extensions via
// `wireUmbrella`. Only the `launchCore` differs, and only in its defaults — Bun swaps in the Bun identity
// probe, a guarded perf_hooks sampler and the `Bun.serve` interceptor.
// Factoring it here is what keeps the entries from drifting, which matters because the drift is
// invisible: they are selected by `exports` conditions, so only the runtime that resolves a given entry
// ever executes it.
//
// A server runtime has no pageload lifecycle, so instead of a pageload transaction it records a startup
// transaction (process-start → launch, `app.start`); web-vitals and finish-on-hidden are browser-only.

/** The launched client on a server runtime: the platform client plus the top-level performance calls. */
export type Bugsee = NodeBugsee & PerformanceFacade;

export interface BugseeServerLaunchOptions extends BugseeLaunchOptions, UmbrellaExtensionOptions {
  /** Process start time (ms) for the `app.start` startup transaction. Default `Date.now() -
   *  process.uptime()*1000`; override for determinism / a custom start mark. */
  appStartTimeMs?: number;
}

/** Bind the umbrella's server launch() to one platform composition root. */
export function createServerLaunch(
  launchCore: (appToken: string, options: BugseeLaunchOptions) => LaunchResult,
): (appToken: string, options?: BugseeServerLaunchOptions) => Bugsee {
  return (appToken: string, givenOptions: BugseeServerLaunchOptions = {}): Bugsee => {
    // Read ONCE, guarded (round 20): `options.appStartTimeMs` was read RAW below, so `null`, a revoked Proxy or a throwing getter
    // threw out of startup once a client was built. Ignored now, and what cannot be read is told to `onError`.
    const options = readCallerOptions<BugseeServerLaunchOptions>('launch', givenOptions);
    const { client, internals } = launchCore(appToken, options);
    // No internals → a prior launch already owns the process singleton (and already wired the extensions).
    if (internals === undefined) return withPerformanceFacade(client);
    // Process start = now − uptime. Reached via globalThis (no node:process import → no node types needed);
    // these entries only run on server runtimes, where process.uptime always exists (Bun
    // provides it through its node-compat layer).
    const startupAtMs =
      options.appStartTimeMs ??
      Date.now() -
        Math.round((globalThis as { process: { uptime(): number } }).process.uptime() * 1000);
    return wireUmbrella(client, internals, options, { pageload: false, startupAtMs });
  };
}
