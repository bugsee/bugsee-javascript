// `build_metadata` from a REAL Nuxt build whose browser bundle goes through the plain Vite plugin
// (`@bugsee/vite-plugin` under `vite.plugins`). The Nuxt module only registers the Nitro SERVER build; the browser
// build has no hook of its own, so the framework must be recognised from the resolved Vite config.
import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type RegistrationCollector, startRegistrationCollector } from '@bugsee/e2e-kit';
import { JSONParse } from '@bugsee/util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const outputDir = join(appDir, '.output');
let collector: RegistrationCollector;
beforeAll(async () => {
  collector = await startRegistrationCollector();
});
afterAll(async () => {
  await collector.close();
  rmSync(outputDir, { recursive: true, force: true });
});

describe('build_metadata: a real Nuxt build', () => {
  it('reports `nuxt <installed version>; node <version>` next to the vite bundler', async () => {
    rmSync(outputDir, { recursive: true, force: true });
    // Async, not spawnSync: the mock collector lives in THIS process and must keep answering while Nuxt builds.
    const child = spawn('pnpm', ['exec', 'nuxi', 'build'], {
      cwd: appDir,
      env: {
        ...process.env,
        BUGSEE_ENDPOINT: collector.endpoint,
        BUGSEE_E2E_BUILD_METADATA: '1',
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

    const nuxt = (
      JSONParse(readFileSync(join(appDir, 'node_modules', 'nuxt', 'package.json'), 'utf8')) as {
        version: string;
      }
    ).version;
    expect(collector.registrations.length).toBeGreaterThan(0);
    for (const { build_metadata: metadata } of collector.registrations) {
      expect(metadata?.build_sdk_version).toBe(`nuxt ${nuxt}; node ${process.versions.node}`);
      expect(metadata?.build_system_version).toMatch(/^vite \d+\.\d+\.\d+/);
    }
  });
});
