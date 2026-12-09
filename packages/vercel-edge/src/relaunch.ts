import { relaunchWith } from '@bugsee/core';
import { readCallerOptions } from '@bugsee/util';
import { type Bugsee, type BugseeEdgeLaunchOptions, launchEdge } from './launch';

/**
 * Stop the running client (if any) and launch again with the same token through THIS package's launch
 * (Android/iOS `relaunch`). Bugsee options return to their defaults, integration seams are kept; `options` are
 * the new Bugsee options. Rejects when nothing was launched yet.
 */
export const relaunch = (givenOptions?: BugseeEdgeLaunchOptions): Promise<Bugsee> => {
  // Read ONCE, guarded (review round 19, item 6): a hostile options argument no longer throws out of relaunch synchronously; it is
  // ignored, and what of it cannot be read is told to its `onError`.
  const options = readCallerOptions<BugseeEdgeLaunchOptions>('relaunch', givenOptions);
  return relaunchWith(launchEdge, options, options.carrier);
};
