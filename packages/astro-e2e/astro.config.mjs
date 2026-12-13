import node from '@astrojs/node';
import { bugsee } from '@bugsee/astro';
import { defineConfig } from 'astro/config';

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
          registerBuild: 'release',
          // Astro's client pass has no source map for the upload step to find ("no source maps with a debug-ID were found"), which is an error under failOnError; the registration is what is asserted.
          failOnError: false,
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
