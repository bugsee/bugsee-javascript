// Build registration e2e (#412): Astro (@astrojs/node, SSR): the server passes register once.
// A framework on Vite runs a client build and a server (SSR) build in ONE process. Registration used to run
// per output directory, so one release made TWO `js` builds (different uuids, same lineup). Builds the
// fixture through the REAL framework and the REAL `bugsee-cli` against a mock collector and counts the
// `/builds` registrations: exactly one (this fixture has no client scripts, so the held server record is flushed at `astro:build:done`). Source-map upload is unchanged: every output directory still uploads.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type BuildCollector, startBuildCollector } from '@bugsee/e2e-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
// Kit/Nuxt/Astro load the config (and the workspace's TS-source plugin) in plain Node: give it the tsx loader.
// A file URL: NODE_OPTIONS is split on spaces.
const tsxLoader = pathToFileURL(
  join(dirname(require_.resolve('tsx/package.json')), 'dist', 'loader.mjs'),
).href;

let collector: BuildCollector;
beforeAll(async () => {
  collector = await startBuildCollector();
});
afterAll(async () => {
  await collector?.close();
});

// Async, not spawnSync: the mock collector lives in THIS process and must keep answering while the framework builds.
async function build(): Promise<void> {
  collector.reset();
  const child = spawn('pnpm', ['exec', 'astro', 'build'], {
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

describe('Astro (@astrojs/node, SSR): the server passes register once.', () => {
  it('registers exactly one build for the release', async () => {
    await build();
    expect(collector.builds).toHaveLength(1);
    expect(collector.builds[0]).toMatchObject({
      format: 'js',
      version: '1.0.0',
      package_id: '@bugsee/astro-e2e',
      build_configuration: 'production',
    });
  });

  it('still uploads the source maps of every output directory', () => {
    expect(collector.symbolUploads).toBeGreaterThanOrEqual(1);
  });
});
