// Real-Nuxt build e2e for `bugsee: { sourceMaps }` (#260). Nitro re-bundles the server with its own Rollup, so a
// Vite plugin never sees `.output/server/chunks/**`: before this, a green build left those bundles without a
// debug-ID and their maps neither uploaded nor deleted. Builds the fixture through the REAL module, the REAL
// `bugsee-cli` and a mock collector, then asserts on disk and on the wire. The first build has the option off:
// the control that proves the assertions can fail.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDir } from './app-dir';

const outputDir = join(appDir, '.output');
const serverDir = join(outputDir, 'server');
const DEBUG_ID = /\/\/# debugId=([0-9a-f-]{36})/i;

let server: Server;
let endpoint = '';
const bodies: string[] = [];

beforeAll(async () => {
  // Every upload is answered "already have it": it succeeds without a backend and the body is kept, so a
  // test can look for the exact debug-IDs that were sent.
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('latin1'));
      res.setHeader('content-type', 'application/json');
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
  rmSync(outputDir, { recursive: true, force: true });
});

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
}

// Async, not spawnSync: the mock collector lives in THIS process and must keep answering while Nuxt builds.
async function build(mode: 'off' | 'keep' | 'delete'): Promise<void> {
  rmSync(outputDir, { recursive: true, force: true });
  bodies.length = 0;
  const child = spawn('pnpm', ['exec', 'nuxi', 'build'], {
    cwd: appDir,
    env: {
      ...process.env,
      BUGSEE_ENDPOINT: endpoint,
      ...(mode === 'off' ? {} : { BUGSEE_E2E_SOURCEMAPS: mode }),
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

const serverFiles = (): string[] => walk(serverDir);
const bundles = (): string[] => serverFiles().filter((f) => f.endsWith('.mjs'));
const debugIdOf = (file: string): string | undefined =>
  DEBUG_ID.exec(readFileSync(file, 'utf8'))?.[1];

describe('@bugsee/nuxt — real Nuxt build, server source maps', () => {
  it('control: without `sourceMaps` the Nitro server bundles are not stamped', async () => {
    await build('off');
    const mapped = bundles().filter((f) => existsSync(`${f}.map`));
    expect(mapped.length).toBeGreaterThan(5);
    expect(mapped.filter((f) => debugIdOf(f) === undefined).length).toBeGreaterThan(5);
    expect(bodies).toHaveLength(0);
  });

  it('with `sourceMaps`, every mapped Nitro server bundle is stamped and its map reaches the collector', async () => {
    await build('keep');
    const mapped = bundles().filter((f) => existsSync(`${f}.map`));
    expect(mapped.length).toBeGreaterThan(5);
    // Nitro 2 writes routes under `chunks/routes`, Nitro 3 under `_routes`.
    expect(mapped.some((f) => /[\\/](?:chunks[\\/]routes|_routes)[\\/]/.test(f))).toBe(true);
    const ids = mapped.map(debugIdOf);
    expect(ids.every((id) => id !== undefined)).toBe(true);
    const sent = bodies.join('\n');
    for (const id of ids) expect(sent).toContain(id);
  });

  it('deletes the uploaded server maps by default (deleteMaps)', async () => {
    await build('delete');
    expect(serverFiles().filter((f) => f.endsWith('.map'))).toEqual([]);
    expect(bundles().some((f) => debugIdOf(f) !== undefined)).toBe(true);
  });
});
