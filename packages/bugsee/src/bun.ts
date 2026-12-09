import { launchCore } from '@bugsee/bun';
import { readCallerOptions, relaunchWith } from '@bugsee/core';
import { type Bugsee, type BugseeServerLaunchOptions, createServerLaunch } from './server-launch';

// The `bugsee` umbrella launch() for BUN — selected via the package `exports` "bun" condition, which must
// be listed BEFORE "node" because Bun sets both.
//
// Without this entry the umbrella resolved to @bugsee/node on Bun, and a customer on the documented
// single-install path silently lost every Bun-specific default: the `Bun.serve` interceptor (so idiomatic
// `Bun.serve({fetch})` apps, which bypass node:http entirely, were NOT instrumented), the guarded
// perf_hooks metrics sampler, and the runtime identity — reports said `node` 24.3.0 for Bun 1.3.14.

export type BugseeBunLaunchOptions = BugseeServerLaunchOptions;

export const launch: (appToken: string, options?: BugseeBunLaunchOptions) => Bugsee =
  createServerLaunch(launchCore);

/** Stop the running client (if any) and launch again with the same token, re-wiring the on-by-default
 *  extensions; `options` replace the previous launch options when given. */
export const relaunch = async (givenOptions?: BugseeBunLaunchOptions): Promise<Bugsee> => {
  // Read ONCE, guarded (round 22): `options?.carrier` was read RAW, so a revoked Proxy or a throwing `carrier` getter threw
  // SYNCHRONOUSLY out of relaunch(), and `relaunchWith`'s spread of the raw object dropped an options class's getters.
  const options = readCallerOptions<BugseeBunLaunchOptions>('relaunch', givenOptions);
  return relaunchWith(launch, options, options.carrier);
};
