// Source-map upload e2e (#423): Astro (@astrojs/node, SSR) built with `failOnError: true`.
// Astro pins `environments.client.build.sourcemap` to the USER's value (false by default), which beats the
// plugin's root-level default, so the client output had scripts but no maps and the upload step failed with
// "no source maps with a debug-ID were found in dist/client". Builds the fixture through the REAL framework
// and the REAL `bugsee-cli` against a mock collector: the build must succeed and the client scripts'
// debug-ids must each have been uploaded.
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSONParse, JSONStringify } from '@bugsee/util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');

const uploaded: string[] = [];
let server: Server;
let origin = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.endsWith('/builds') === true) {
        res.end(JSONStringify({ ok: true, result: { build_id: 'e2e-build' } }));
        return;
      }
      if (req.url?.endsWith('/symbols') === true) {
        const id = (JSONParse(Buffer.concat(chunks).toString('utf8')) as { uuid?: unknown }).uuid;
        if (typeof id === 'string') uploaded.push(id);
      }
      // "already have it": the upload succeeds without a backend
      res.end(
        JSONStringify({ ok: false, error: { type: 'DuplicateSymbolsFoundError', code: 16004 } }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const debugIdsIn = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.m?js$/.test(e.name))
    .flatMap((e) =>
      [...readFileSync(join(e.parentPath, e.name), 'utf8').matchAll(/^\/\/# debugId=(\S+)$/gm)].map(
        (m) => m[1] as string,
      ),
    );

describe('astro build with the Vite plugin and failOnError: true', () => {
  it('succeeds and uploads the maps of the client output', async () => {
    let output = '';
    const child = spawn('pnpm', ['exec', 'astro', 'build'], {
      cwd: appDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        BUGSEE_ENDPOINT: origin,
        BUGSEE_E2E_PLUGIN_ENDPOINT: origin,
      },
    });
    child.stdout.on('data', (d: Buffer) => {
      output += d;
    });
    child.stderr.on('data', (d: Buffer) => {
      output += d;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 110_000);
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    clearTimeout(timer);
    expect(code, output).toBe(0);

    const clientIds = debugIdsIn(join(appDir, 'dist', 'client'));
    expect(clientIds.length).toBeGreaterThan(0);
    for (const id of clientIds) expect(uploaded).toContain(id);
    // The maps the plugin forced on were deleted after the upload: a user who pinned `false` must not ship them.
    const left = readdirSync(join(appDir, 'dist'), { recursive: true }) as string[];
    expect(left.filter((f) => f.endsWith('.map'))).toEqual([]);
  });
});
