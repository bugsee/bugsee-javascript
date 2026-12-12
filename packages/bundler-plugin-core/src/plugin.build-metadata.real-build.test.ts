// `build_metadata` end to end, per bundler: a REAL Vite 8 / Vite 7 / Rollup / esbuild / Rspack build with the REAL
// plugin and the REAL bugsee-cli, against a mock collector that records the registration the CLI POSTs. Each
// bundler must report its own name and version, the Node it ran on, this plugin's version, and the machine the
// CLI resolved (a CI label when the CI variables say so).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rspack } from '@rspack/core';
import { build as esbuild } from 'esbuild';
import { rollup } from 'rollup';
import { build as viteBuild } from 'vite';
import { build as vite7Build } from 'vite7';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ownPackageVersion } from './build-metadata';
import {
  bugseeEsbuildPlugin,
  bugseeRollupPlugin,
  bugseeRspackPlugin,
  bugseeUnplugin,
} from './plugin';
import { resolveBugseeCli } from './run-cli';

let server: Server;
let endpoint: string;
let root: string;
/** The JSON bodies POSTed to `/v2/apps/<token>/builds`. */
const registrations: Array<{ build_metadata?: Record<string, string> }> = [];

const cli = resolveBugseeCli();
const cliProbe = cli.endsWith('.js')
  ? spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', timeout: 15_000 })
  : spawnSync(cli, ['--version'], { encoding: 'utf8', timeout: 15_000 });
const cliAvailable = cliProbe.status === 0;
const cliRequired = process.env.CI !== undefined || process.env.BUGSEE_REQUIRE_CLI !== undefined;
const describeReal = cliAvailable || cliRequired ? describe : describe.skip;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'bugsee-build-metadata-'));
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (/\/builds$/.test(req.url ?? '')) {
        registrations.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.end(JSON.stringify({ ok: true, result: { build_id: 'b-1' } }));
        return;
      }
      // Source-map uploads: "already uploaded", so the run goes on without a backend.
      res.end(
        JSON.stringify({ ok: false, error: { type: 'DuplicateSymbolsFoundError', code: 16004 } }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  registrations.length = 0;
});

const options = () => ({
  appToken: 'meta-token',
  endpoint,
  vcs: false,
  registerBuild: 'always' as const,
  failOnError: true,
});

function makeApp(name: string): { dir: string; out: string } {
  const dir = join(realpathSync(root), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.js'), "console.log('hello');\n");
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.2.3' }));
  return { dir, out: join(dir, 'dist') };
}

const installed = async (pkg: string): Promise<string> =>
  (await import(`${pkg}/package.json`, { with: { type: 'json' } })).default.version as string;

/** The one registration this build produced, with the metadata the appserver will store. */
const metadata = (): Record<string, string> => {
  expect(registrations).toHaveLength(1);
  return registrations[0]?.build_metadata ?? {};
};

describeReal('build_metadata from real builds', () => {
  const common = {
    plugin_version: ownPackageVersion(),
    build_sdk_version: `node ${process.versions.node}`,
  };

  it('Vite 8: `vite <its version>`', async () => {
    const app = makeApp('meta-vite8');
    await viteBuild({
      root: app.dir,
      logLevel: 'silent',
      configFile: false,
      plugins: [bugseeUnplugin.vite(options())],
      build: {
        outDir: app.out,
        sourcemap: true,
        minify: false,
        lib: { entry: join(app.dir, 'index.js'), formats: ['es'], fileName: 'app' },
      },
    });
    expect(metadata()).toMatchObject({
      ...common,
      build_system_version: `vite ${await installed('vite')}`,
    });
  });

  it('Vite 7: `vite <its version>`', async () => {
    const app = makeApp('meta-vite7');
    await vite7Build({
      root: app.dir,
      logLevel: 'silent',
      configFile: false,
      plugins: [bugseeUnplugin.vite(options()) as never],
      build: {
        outDir: app.out,
        sourcemap: true,
        minify: false,
        lib: { entry: join(app.dir, 'index.js'), formats: ['es'], fileName: 'app' },
      },
    });
    expect(metadata()).toMatchObject({
      ...common,
      build_system_version: `vite ${await installed('vite7')}`,
    });
  });

  it('Rollup: `rollup <its version>`', async () => {
    const app = makeApp('meta-rollup');
    const bundle = await rollup({
      input: join(app.dir, 'index.js'),
      plugins: [bugseeRollupPlugin(options())],
    });
    await bundle.write({ dir: app.out, sourcemap: true });
    await bundle.close();
    expect(metadata()).toMatchObject({
      ...common,
      build_system_version: `rollup ${await installed('rollup')}`,
    });
  });

  it('esbuild: `esbuild <its version>`', async () => {
    const app = makeApp('meta-esbuild');
    await esbuild({
      entryPoints: [join(app.dir, 'index.js')],
      outdir: app.out,
      bundle: true,
      sourcemap: 'external',
      absWorkingDir: app.dir,
      logLevel: 'silent',
      plugins: [bugseeEsbuildPlugin(options())],
    });
    expect(metadata()).toMatchObject({
      ...common,
      build_system_version: `esbuild ${await installed('esbuild')}`,
    });
  });

  it('Rspack: `rspack <its own release>`, not the webpack version it mirrors', async () => {
    const app = makeApp('meta-rspack');
    await new Promise<void>((resolve, reject) => {
      rspack(
        {
          mode: 'production',
          context: app.dir,
          entry: join(app.dir, 'index.js'),
          output: { path: app.out },
          devtool: 'source-map',
          plugins: [bugseeRspackPlugin(options())],
        },
        (error, stats) =>
          error || stats?.hasErrors() ? reject(error ?? new Error(stats?.toString())) : resolve(),
      );
    });
    expect(metadata()).toMatchObject({
      ...common,
      build_system_version: `rspack ${await installed('@rspack/core')}`,
    });
  });

  it('carries the CI machine the CLI resolves from the environment', async () => {
    const saved = { ...process.env };
    process.env.CI = 'true';
    process.env.GITHUB_ACTIONS = 'true';
    process.env.RUNNER_NAME = 'meta-runner';
    try {
      const app = makeApp('meta-machine');
      const bundle = await rollup({
        input: join(app.dir, 'index.js'),
        plugins: [bugseeRollupPlugin(options())],
      });
      await bundle.write({ dir: app.out, sourcemap: true });
      await bundle.close();
      expect(metadata().machine).toBe('github-actions:meta-runner');
    } finally {
      process.env = saved;
    }
  });
});
