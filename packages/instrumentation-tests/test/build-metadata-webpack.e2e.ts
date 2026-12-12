// `build_metadata` from a REAL webpack 5 build through `@bugsee/webpack-plugin` (the plain webpack path, not Next),
// with the REAL bugsee-cli against a mock collector that records the registration.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownPackageVersion } from '@bugsee/bundler-plugin-core';
import { bugseeWebpackPlugin } from '@bugsee/webpack-plugin';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import webpack from 'webpack';

let server: Server;
let endpoint: string;
let root: string;
const registrations: Array<{ build_metadata?: Record<string, string> }> = [];

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-meta-webpack-')));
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

describe('build_metadata: webpack 5 via @bugsee/webpack-plugin', () => {
  it('reports `webpack <its version>`, the runtime, this plugin and the machine', async () => {
    const dir = join(root, 'app');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.js'), "console.log('hello');\n");
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'meta-webpack', version: '1.0.0' }),
    );
    await new Promise<void>((resolve, reject) => {
      webpack(
        {
          mode: 'production',
          context: dir,
          entry: join(dir, 'index.js'),
          output: { path: join(dir, 'dist') },
          devtool: 'source-map',
          plugins: [
            bugseeWebpackPlugin({
              appToken: 'meta-token',
              endpoint,
              vcs: false,
              registerBuild: 'always',
              failOnError: true,
            }),
          ],
        },
        (error, stats) =>
          error || stats?.hasErrors() ? reject(error ?? new Error(stats?.toString())) : resolve(),
      );
    });
    expect(registrations).toHaveLength(1);
    const metadata = registrations[0]?.build_metadata ?? {};
    const installed = (
      JSON.parse(readFileSync(join(dirOfWebpack(), 'package.json'), 'utf8')) as { version: string }
    ).version;
    expect(metadata).toMatchObject({
      build_system_version: `webpack ${installed}`,
      build_sdk_version: `node ${process.versions.node}`,
      plugin_version: ownPackageVersion(),
    });
    expect(metadata.machine).toBeTruthy();
  });
});

function dirOfWebpack(): string {
  return join(realpathSync(join(import.meta.dirname, '..', 'node_modules', 'webpack')));
}
