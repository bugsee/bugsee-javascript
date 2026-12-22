// The Nitro runtime plugin for Nuxt >= 4.6 (incl. Nuxt 5 on Nitro v3): same job as `./nitro-plugin`, but built
// on `nuxt/server` instead of `nitropack/runtime`. `nitropack` does not exist on a Nitro v3 install, so the
// legacy file only resolves there through Nuxt's transitional Nitro-v2 compatibility layer (removed in Nuxt 6).
// A Nitro plugin is just a default-exported `(nitroApp) => void`, and `defineNitroPlugin` is the identity, so it
// is not imported at all. The module picks this file or the legacy one (`module.ts`).
import type { InstallBugseeNitroOptions } from '@bugsee/nuxt/server';
import { installBugseeNitro } from '@bugsee/nuxt/server';
import { useRuntimeConfig } from 'nuxt/server';

export default (nitroApp: unknown): void => {
  const options = useRuntimeConfig().bugsee as InstallBugseeNitroOptions;
  installBugseeNitro(nitroApp as never, options);
};
