// `build_metadata` from a REAL SvelteKit build through the plain Vite plugin (`@bugsee/vite-plugin`): SvelteKit has
// no hook of its own, so the framework must be recognised from the resolved Vite config. The real bugsee-cli
// registers against a mock collector that records `build_metadata`.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type RegistrationCollector, startRegistrationCollector } from '@bugsee/e2e-kit';
import { bugseeVitePlugin } from '@bugsee/vite-plugin';
import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { createBuilder } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
let collector: RegistrationCollector;
beforeAll(async () => {
  collector = await startRegistrationCollector();
  // Kit re-loads the fixture's own vite.config.ts in a post-build process, which imports the annotate plugin's dist.
  const annotate = spawnSync(
    'pnpm',
    ['--filter', '@bugsee/svelte-plugin-component-annotate', 'build'],
    { cwd: appDir, encoding: 'utf8' },
  );
  if (annotate.status !== 0)
    throw new Error(`annotate build failed:\n${annotate.stdout}\n${annotate.stderr}`);
});
afterAll(async () => {
  await collector.close();
});

describe('build_metadata: a real SvelteKit build', () => {
  it('reports `sveltekit <installed version>; node <version>` next to the vite bundler', async () => {
    // The Vite CLI's own path (`vite build`): SvelteKit builds through the app builder, in several passes.
    const builder = await createBuilder({
      root: appDir,
      configFile: false,
      logLevel: 'error',
      plugins: [
        sveltekit({ adapter: adapter() }),
        bugseeVitePlugin({
          appToken: 'meta-token',
          endpoint: collector.endpoint,
          vcs: false,
          registerBuild: 'always',
          failOnError: true,
        }),
      ],
      ssr: { noExternal: [/@bugsee\//, 'bugsee'] },
    });
    await builder.buildApp();
    const { default: kit } = await import('@sveltejs/kit/package.json', { with: { type: 'json' } });
    expect(collector.registrations.length).toBeGreaterThan(0);
    for (const { build_metadata: metadata } of collector.registrations) {
      expect(metadata?.build_sdk_version).toBe(
        `sveltekit ${kit.version}; node ${process.versions.node}`,
      );
      expect(metadata?.build_system_version).toMatch(/^vite \d+\.\d+\.\d+/);
    }
  });
});
