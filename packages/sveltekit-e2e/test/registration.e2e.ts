// Build registration e2e (#412): SvelteKit (adapter-node): client + server pass register once.
// A framework on Vite runs a client build and a server (SSR) build in ONE process. Registration used to run
// per output directory, so one release made TWO `js` builds (different uuids, same lineup). Builds the
// fixture through the REAL framework and the REAL `bugsee-cli` against a mock collector and counts the
// `/builds` registrations: exactly one. Source-map upload is unchanged: every output directory still uploads.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  type BuildCollector,
  clientBuildUuid,
  debugIdsIn,
  startBuildCollector,
} from '@bugsee/e2e-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
// Kit/Nuxt/Astro load the config (and the workspace's TS-source plugin) in plain Node: give it the tsx loader.
// A file URL: NODE_OPTIONS is split on spaces.
const tsxLoader = pathToFileURL(
  join(dirname(require_.resolve('tsx/package.json')), 'dist', 'loader.mjs'),
).href;

const clientDir = join(appDir, '.svelte-kit', 'output', 'client');
let collector: BuildCollector;
beforeAll(async () => {
  collector = await startBuildCollector();
  // In the hook, not in a test: `-t` selecting a later test must still find a built fixture.
  await build();
});
afterAll(async () => {
  await collector?.close();
});

// Async, not spawnSync: the mock collector lives in THIS process and must keep answering while the framework builds.
async function build(): Promise<void> {
  collector.reset();
  const child = spawn('pnpm', ['exec', 'vite', 'build'], {
    cwd: appDir,
    env: {
      ...process.env,
      // vitest sets NODE_ENV=test, which Vite builds as a non-release build (and a non-release build registers nothing).
      NODE_ENV: 'production',
      BUGSEE_E2E_PLUGIN_ENDPOINT: collector.url,
      BUGSEE_ENDPOINT: collector.url,
      NODE_OPTIONS: `--import ${tsxLoader}`,
    },
  });
  let log = '';
  child.stdout.on('data', (c: Buffer) => {
    log += c;
  });
  child.stderr.on('data', (c: Buffer) => {
    log += c;
  });
  const code = await new Promise<number | null>((r) => child.on('close', r));
  if (code !== 0) throw new Error(`build failed:\n${log}`);
}

describe('SvelteKit (adapter-node): client + server pass register once.', () => {
  it('registers exactly one build for the release', () => {
    expect(collector.builds).toHaveLength(1);
    expect(collector.builds[0]).toMatchObject({
      format: 'js',
      version: '1.0.0',
      package_id: '@bugsee/sveltekit-e2e',
      build_configuration: 'production',
    });
  });

  it('registers the CLIENT output (client-first): the uuid is derived from its debug-ids', () => {
    expect(debugIdsIn(clientDir).length).toBeGreaterThan(0);
    expect(collector.builds[0]?.uuid).toBe(
      // the service worker (src/service-worker.ts) is a third output written into the client directory afterwards
      clientBuildUuid(clientDir, collector.builds[0] as Record<string, unknown>, /service-worker/),
    );
  });

  it('still uploads the source maps of every output directory', () => {
    // The client directory alone cannot account for this many uploads: the server directory uploaded too
    // (`symbolIds` has one entry per uploaded map).
    const clientIds = debugIdsIn(clientDir).length;
    expect(collector.symbolIds.length).toBeGreaterThan(clientIds);
    expect(collector.symbolUploads).toBeGreaterThanOrEqual(2);
  });
});
