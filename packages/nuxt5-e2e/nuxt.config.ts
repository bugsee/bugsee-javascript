// Fixture Nuxt 5 app (Nitro 3) for the real-boot e2e: the same test files as `@bugsee/nuxt-e2e` (Nuxt 4), run
// against this app. Registers @bugsee/nuxt and points the server SDK at a mock collector (via the
// NUXT_BUGSEE_ENDPOINT env override at boot — the port is only known at test time).
//
// Nuxt 5 NOTE: its Vite `ssr` environment writes to an INTERMEDIATE directory (`.nuxt/vite/services/ssr`) that
// Nitro's bridge plugin reads back, source maps included. `@bugsee/vite-plugin` deletes the maps it uploaded
// (`deleteMaps`, default on), which fails the Nuxt 5 build with ENOENT on a `.js.map`. Until the plugin leaves
// that output alone, the Vite plugins here set `deleteMaps: false` (tracked in bugsee-javascript#623).
import { bugseeVitePlugin } from '@bugsee/vite-plugin';

// Opt-in (registration.e2e.ts): the Bugsee Vite plugin with build registration on, pointed at a mock collector.
const buildEndpoint = process.env.BUGSEE_E2E_PLUGIN_ENDPOINT;
const bugseeBuildPlugins =
  buildEndpoint === undefined
    ? []
    : [
        bugseeVitePlugin({
          appToken: 'e2e-token',
          appVersion: '1.0.0',
          endpoint: buildEndpoint,
          vcs: false,
          registerBuild: 'release',
          deleteMaps: false,
          failOnError: true,
        }),
      ];

export default defineNuxtConfig({
  vite: { plugins: bugseeBuildPlugins },
  modules: ['@bugsee/nuxt'],
  bugsee: {
    appToken: 'e2e-token',
    // `endpoint` must exist in runtimeConfig so `NUXT_BUGSEE_ENDPOINT` can override it at boot. Lean +
    // deterministic capture: memory store, no background detectors/traces.
    server: {
      endpoint: '',
      capturedDataStore: 'memory',
      detectHangs: false,
      captureSystemTraces: false,
      captureSystemEvents: false,
    },
    client: { endpoint: '' },
    // Opt-in server source maps for the source-maps e2e only (BUGSEE_E2E_SOURCEMAPS=keep|delete); the
    // endpoint comes from BUGSEE_ENDPOINT (a mock collector). `keep` leaves the maps for the test to inspect.
    ...(process.env.BUGSEE_E2E_SOURCEMAPS
      ? {
          sourceMaps: {
            vcs: false,
            registerBuild: false,
            failOnError: true,
            ...(process.env.BUGSEE_E2E_SOURCEMAPS === 'keep' ? { deleteMaps: false } : {}),
          },
        }
      : {}),
  },
  ...(process.env.BUGSEE_E2E_SOURCEMAPS ? { sourcemap: { server: true } } : {}),
  // The @bugsee/* + bugsee packages are consumed as TS SOURCE in the workspace — Nuxt/Vite must transpile
  // them (they are not pre-built to JS in dev).
  build: { transpile: [/bugsee/] },
  // The plain Vite plugin for the browser/SSR builds (build-metadata e2e only): the registration endpoint comes from
  // BUGSEE_ENDPOINT (a mock collector).
  ...(process.env.BUGSEE_E2E_BUILD_METADATA
    ? {
        vite: {
          plugins: [
            bugseeVitePlugin({
              appToken: 'meta-token',
              endpoint: process.env.BUGSEE_ENDPOINT,
              vcs: false,
              registerBuild: 'always',
              deleteMaps: false,
              failOnError: true,
            }),
          ],
        },
        sourcemap: { client: true },
      }
    : {}),
  ssr: true,
  telemetry: false,
  devtools: { enabled: false },
  compatibilityDate: '2025-01-01',
});
