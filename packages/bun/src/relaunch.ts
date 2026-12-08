import { readCallerOptions, relaunchWith } from '@bugsee/core';
import type { Bugsee, BugseeLaunchOptions } from '@bugsee/node';
import { launch } from './launch';

/** Stop the running client (if any) and launch again with the same token through THIS package's launch, so the
 *  Bun system probe and the runtime gates are re-applied (the re-exported @bugsee/node `relaunch` would run the
 *  plain node launch). Bugsee options return to their defaults; integration seams are kept. */
export const relaunch = async (givenOptions?: BugseeLaunchOptions): Promise<Bugsee> => {
  // Read ONCE, guarded (round 22): `options?.carrier` was read RAW, so a revoked Proxy or a throwing `carrier` getter threw
  // SYNCHRONOUSLY out of relaunch(), and `relaunchWith`'s spread of the raw object dropped an options class's getters.
  const options = readCallerOptions<BugseeLaunchOptions>('relaunch', givenOptions);
  return relaunchWith(launch, options, options.carrier);
};
