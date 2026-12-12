// `build_metadata` from a REAL Astro build through the plain Vite plugin (`@bugsee/vite-plugin`, added under Astro's
// `vite.plugins`): Astro has no hook of its own, so the framework must be recognised from the resolved Vite config.
// The real bugsee-cli registers against a mock collector that records `build_metadata`.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import node from '@astrojs/node';
import { type RegistrationCollector, startRegistrationCollector } from '@bugsee/e2e-kit';
import { bugseeVitePlugin } from '@bugsee/vite-plugin';
import { build } from 'astro';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
let collector: RegistrationCollector;
beforeAll(async () => {
  collector = await startRegistrationCollector();
});
afterAll(async () => {
  await collector.close();
});

describe('build_metadata: a real Astro build', () => {
  it('reports `astro <installed version>; node <version>` next to the vite bundler', async () => {
    await build({
      root: appDir,
      configFile: false,
      logLevel: 'error',
      output: 'server',
      adapter: node({ mode: 'standalone' }),
      vite: {
        build: { sourcemap: true },
        plugins: [
          bugseeVitePlugin({
            appToken: 'meta-token',
            endpoint: collector.endpoint,
            vcs: false,
            registerBuild: 'always',
            // The fixture ships no client script, so a client output with nothing to upload is not an error here.
            failOnError: false,
          }),
        ],
      },
    });
    const { default: astro } = await import('astro/package.json', { with: { type: 'json' } });
    expect(collector.registrations.length).toBeGreaterThan(0);
    for (const { build_metadata: metadata } of collector.registrations) {
      expect(metadata?.build_sdk_version).toBe(
        `astro ${astro.version}; node ${process.versions.node}`,
      );
      expect(metadata?.build_system_version).toMatch(/^vite \d+\.\d+\.\d+/);
    }
  });
});
