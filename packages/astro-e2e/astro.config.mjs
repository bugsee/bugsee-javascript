import node from '@astrojs/node';
import { bugsee } from '@bugsee/astro';
import { defineConfig } from 'astro/config';

// Opt-in (registration.e2e.ts, sourcemaps.e2e.ts): the Bugsee Vite plugin with build registration on and
// `failOnError: true` (the source-map upload must succeed too), pointed at a mock collector.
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
          registerBuild: 'release',
          failOnError: true,
        }),
      ];

// SSR fixture on the node adapter. The Integration inlines the server config into the generated
// server-middleware module AT BUILD TIME, so the collector endpoint (only known at test time) is read from
// the env HERE and baked in — the e2e sets BUGSEE_ENDPOINT before building. Lean, deterministic capture.
export default defineConfig({
  output: 'server',
  adapter: node({ mode: 'standalone' }),
  integrations: [
    bugsee({
      appToken: 'e2e-token',
      // Opt-in: HTML pages are served with `Document-Policy: js-profiling` (asserted in astro.e2e.ts).
      jsProfilingDocumentPolicy: true,
      server: {
        endpoint: process.env.BUGSEE_ENDPOINT,
        capturedDataStore: 'memory',
        detectHangs: false,
        captureSystemTraces: false,
        captureSystemEvents: false,
      },
    }),
  ],
  // The @bugsee/* + bugsee packages are TS SOURCE in the workspace — Vite must bundle+transpile them for SSR.
  vite: { plugins: bugseeBuildPlugins, ssr: { noExternal: [/@bugsee\//, 'bugsee'] } },
});
