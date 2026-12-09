import { readCallerOptions } from '@bugsee/util';
import { type Bugsee, type BugseeEdgeLaunchOptions, relaunchWith } from '@bugsee/vercel-edge';
import { launch } from './launch';

/**
 * Stop the running client (if any) and launch again with the same token through the CLOUDFLARE `launch` (so
 * the `workers` platform identity, the AsyncLocalStorage and the tenant partitioning are re-applied), not the
 * plain edge one the `@bugsee/vercel-edge` re-export would run. Bugsee options return to their defaults;
 * integration seams are kept. Rejects when nothing was launched yet.
 */
export const relaunch = async (givenOptions?: BugseeEdgeLaunchOptions): Promise<Bugsee> => {
  // Read ONCE, guarded (round 22): `options?.carrier` was read RAW, so a revoked Proxy or a throwing `carrier` getter threw
  // SYNCHRONOUSLY out of relaunch(), and `relaunchWith`'s spread of the raw object dropped an options class's getters.
  const options = readCallerOptions<BugseeEdgeLaunchOptions>('relaunch', givenOptions);
  return relaunchWith(launch, options, options.carrier);
};
