// The EDGE Nitro runtime plugin for Nuxt >= 4.6 (incl. Nuxt 5 on Nitro v3): `./nitro-plugin.edge` rebuilt on
// `nuxt/server` instead of `nitropack/runtime` (see `./nitro-plugin.portable` for why).
import type { InstallBugseeNitroEdgeOptions } from '@bugsee/nuxt/edge';
import { installBugseeNitroEdge } from '@bugsee/nuxt/edge';
import { useRuntimeConfig } from 'nuxt/server';

export default (nitroApp: unknown): void => {
  const options = useRuntimeConfig().bugsee as InstallBugseeNitroEdgeOptions;
  installBugseeNitroEdge(nitroApp as never, options);
};
