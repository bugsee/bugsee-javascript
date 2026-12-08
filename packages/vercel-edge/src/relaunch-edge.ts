// The edge-ENTRY relaunch seam, deliberately NOT exported from the package index: the umbrella's
// `edge-light` entry and `@bugsee/cloudflare` `export *` the index, and a plain `relaunchEdge()` there would
// silently re-run `launchEdge`, dropping the umbrella's extensions / the Cloudflare launch. Only the
// meta-framework edge adapters (`@bugsee/{sveltekit,astro,nuxt}/edge`) import this subpath
// (`@bugsee/vercel-edge/relaunch-edge`).
import { getCarrier, relaunchHost, relaunchWith } from '@bugsee/core';
import { readCallerOptions } from '@bugsee/util';
import { type Bugsee, type BugseeEdgeLaunchOptions, launchEdge } from './launch';

/** An edge launch function: `launchEdge`, or a platform's own (e.g. Cloudflare's). */
export type EdgeLaunch = (appToken: string, options: BugseeEdgeLaunchOptions) => Bugsee;

/**
 * Remember the launch function an edge entry was installed with on its carrier (`carrier` default
 * `globalThis`), so {@link relaunchEdge} re-runs the same seam by default.
 */
export function rememberEdgeLaunch(launch: EdgeLaunch, carrier?: object): void {
  try {
    getCarrier(carrier ?? globalThis).edgeLaunch = launch;
  } catch {
    // a host that cannot hold it (a revoked Proxy, a primitive): nothing is remembered, and the relaunch falls back to `launchEdge`
  }
}

/**
 * `relaunch` for the edge entries that take a `launch` seam. Which launch runs: the explicit `options.launch`;
 * else the one {@link rememberEdgeLaunch} stored when the entry was installed (so a custom launch, e.g.
 * Cloudflare's, is re-run rather than silently replaced by `launchEdge`); else `launchEdge`. Whichever runs
 * becomes the remembered one. The seam is not a launch option and is not passed on.
 */
export async function relaunchEdge(
  givenOptions: BugseeEdgeLaunchOptions & { launch?: EdgeLaunch } = {},
): Promise<Bugsee> {
  // Read ONCE, guarded (review round 19, item 6): a hostile options argument is ignored (what cannot be read is told to its `onError`)
  // instead of failing the relaunch before it starts.
  const { launch, ...launchOptions } = readCallerOptions<
    BugseeEdgeLaunchOptions & { launch?: EdgeLaunch }
  >('relaunchEdge', givenOptions);
  // The host relaunchWith will use, chosen by the SAME rule (`relaunchHost`): the told one, else the host the last launch remembered,
  // else the global; a host that cannot hold the SDK's state (a revoked Proxy, a frozen object: round 23) is skipped. `undefined` when
  // the remembered host itself cannot (round 24: it was read unchecked, and the engine's revoked-Proxy TypeError escaped): no seam is
  // read, and relaunchWith rejects with its own answer.
  const host = relaunchHost(launchOptions.carrier);
  const remembered = host === undefined ? undefined : getCarrier(host).edgeLaunch;
  const chosen = launch ?? (remembered as EdgeLaunch | undefined) ?? launchEdge;
  const client = await relaunchWith(chosen, launchOptions, launchOptions.carrier);
  rememberEdgeLaunch(chosen, host); // only a launch that came up is worth remembering (`host` is defined: relaunchWith resolved)
  return client;
}
