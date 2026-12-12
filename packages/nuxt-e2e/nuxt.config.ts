// Fixture Nuxt app for the real-boot e2e. Registers @bugsee/nuxt and points the server SDK at a mock
// collector (via the NUXT_BUGSEE_ENDPOINT env override at boot — the port is only known at test time).
// Opt-in (registration.e2e.ts): the Bugsee Vite plugin with build registration on, pointed at a mock collector.
const buildEndpoint = process.env.BUGSEE_E2E_PLUGIN_ENDPOINT;
const bugseeBuildPlugins =
  buildEndpoint === undefined
    ? []
    : [
        (await import('@bugsee/vite-plugin')).bugseeVitePlugin({
          appToken: 'e2e-token',
          appVersion: '1.0.0',
          endpoint: buildEndpoint,
          vcs: false,
          registerBuild: true,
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
  ssr: true,
  telemetry: false,
  devtools: { enabled: false },
  compatibilityDate: '2025-01-01',
});
