// @bugsee/nuxt — the Vue client-plugin core (browser). The U2 Nuxt Module `addPlugin`s a `.client` runtime
// plugin that calls `installBugseeClient(nuxtApp, useRuntimeConfig().public.bugsee)`; it launches the
// batteries-included browser SDK and installs @bugsee/vue's error handler on the Nuxt Vue app.
//
// Browser-only (composes `bugsee` browser + @bugsee/vue) → behind the `@bugsee/nuxt/client` subpath. A pure
// function over a structural `NuxtAppLike` so it is fully unit-testable; the runtime file wraps it with
// `defineNuxtPlugin` (from `nuxt/app`).

import {
  type Bugsee,
  type BugseeLaunchOptionsWithPerformance,
  launch as browserLaunch,
} from '@bugsee/bugsee';
import { readCallerOptions } from '@bugsee/core';
import {
  installBugseeErrorHandler,
  instrumentVueRouter,
  type VueAppLike,
  type VueRouterLike,
} from '@bugsee/vue';

/** The Nuxt app subset we use — its `vueApp` (a Vue app) (structural; no `nuxt`/`vue` dep). */
export interface NuxtAppLike {
  vueApp: VueAppLike;
  /** Nuxt's vue-router instance (provided by Nuxt's router plugin). Present: its committed navigations feed the `route` and `view` traces. */
  $router?: VueRouterLike;
}

export interface InstallBugseeClientOptions extends BugseeLaunchOptionsWithPerformance {
  /** The Bugsee app token. */
  appToken: string;
  /** Test/advanced seam: the browser launch. Default the batteries-included `bugsee` browser umbrella launch. */
  launch?: (
    appToken: string,
    options: BugseeLaunchOptionsWithPerformance,
  ) => Bugsee | Promise<Bugsee>;
}

/**
 * Launch Bugsee for the Nuxt client (browser) and install `@bugsee/vue`'s error handler on the Nuxt Vue app
 * (which captures Vue errors + reports them to the launched client). Returns the started client. Call from a
 * `.client` Nuxt plugin: `defineNuxtPlugin((nuxtApp) => installBugseeClient(nuxtApp, …))`.
 */
export async function installBugseeClient(
  nuxtApp: NuxtAppLike,
  givenOptions: InstallBugseeClientOptions,
): Promise<Bugsee> {
  // Read ONCE, guarded (round 22): the options were DESTRUCTURED raw, so `null` or a revoked Proxy rejected the Nuxt plugin, and an
  // options class's getters were lost to the rest spread. A hostile argument is no options (the launch answers the missing token).
  const {
    appToken,
    launch = browserLaunch,
    ...launchOptions
  } = readCallerOptions<InstallBugseeClientOptions>('installBugseeClient', givenOptions);
  const client = await launch(appToken as string, launchOptions);
  // Nuxt installs its OWN `errorHandler` before plugins run (flagged `__nuxt_default` only from Nuxt 4.4.3, so it cannot be told apart on older
  // Nuxt, or once minified): that is the framework, not an app recovery path. Vue errors are therefore UNHANDLED here; the handler is still chained.
  installBugseeErrorHandler(nuxtApp.vueApp, { handled: false });
  // The `route` / `view` traces: Nuxt runs vue-router, so its committed navigations (a failure-carrying `afterEach` is
  // skipped) report the matched route pattern and the page component name. No router (a test double): nothing to feed.
  if (typeof nuxtApp.$router?.afterEach === 'function') instrumentVueRouter(nuxtApp.$router);
  return client;
}

// API parity with the umbrella entries: the same VALUE surface, thin re-exports of the same functions.
export {
  addReportAttachment,
  BugseeStatus,
  getDefaultNetworkSanitizer,
  getStatus,
  LifecycleEvents,
  type LifecycleEventsListener,
  type LifecycleEventType,
  type ReportAttachmentInput,
  relaunch,
} from '@bugsee/bugsee';
