import { readCallerOptions, relaunchWith } from '@bugsee/core';
import { launchCore } from '@bugsee/node';
import { type Bugsee, type BugseeServerLaunchOptions, createServerLaunch } from './server-launch';

// The `bugsee` umbrella launch() for NODE — the batteries-included server entry, selected via the package
// `exports` "node" condition. The composition itself lives in ./server-launch, shared with the bun
// entry; this file is only the binding to @bugsee/node's composition root.

export type BugseeNodeLaunchOptions = BugseeServerLaunchOptions;

export const launch: (appToken: string, options?: BugseeNodeLaunchOptions) => Bugsee =
  createServerLaunch(launchCore);

/** Stop the running client (if any) and launch again with the same token, re-wiring the on-by-default
 *  extensions; `options` replace the previous launch options when given. */
export const relaunch = async (givenOptions?: BugseeNodeLaunchOptions): Promise<Bugsee> => {
  // Read ONCE, guarded (round 22): `options?.carrier` was read RAW, so a revoked Proxy or a throwing `carrier` getter threw
  // SYNCHRONOUSLY out of relaunch(), and `relaunchWith`'s spread of the raw object dropped an options class's getters.
  const options = readCallerOptions<BugseeNodeLaunchOptions>('relaunch', givenOptions);
  return relaunchWith(launch, options, options.carrier);
};
