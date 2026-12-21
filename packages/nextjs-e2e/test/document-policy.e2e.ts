// `withBugsee({ jsProfilingDocumentPolicy: true })` against a REAL `next build` + `next start`: the header Next serves
// on a prerendered page (no middleware, no request hook runs for it), on a page that has its own `Document-Policy`,
// and on a JSON route, for a document request (Accept: text/html) and for a plain fetch.
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from './support/start-server';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const appDir = join(pkgDir, 'fixtures', 'document-policy');
const nodeModules = join(appDir, 'node_modules');
const nextBin = join(pkgDir, 'node_modules', 'next', 'dist', 'bin', 'next');
const tsxLoader = join(pkgDir, 'node_modules', 'tsx', 'dist', 'loader.mjs');

describe('@bugsee/nextjs — Document-Policy: js-profiling on a real Next server', () => {
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let port = 0;
  const HTML = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' };

  beforeAll(async () => {
    rmSync(nodeModules, { recursive: true, force: true });
    rmSync(join(appDir, '.next'), { recursive: true, force: true });
    mkdirSync(join(nodeModules, '@bugsee'), { recursive: true });
    for (const dep of ['next', 'react', 'react-dom']) {
      symlinkSync(join(pkgDir, 'node_modules', dep), join(nodeModules, dep));
    }
    symlinkSync(
      join(pkgDir, 'node_modules', '@bugsee', 'nextjs'),
      join(nodeModules, '@bugsee', 'nextjs'),
    );
    const env = {
      ...process.env,
      NEXT_TELEMETRY_DISABLED: '1',
      NODE_OPTIONS: `--import ${tsxLoader}`,
    };
    const build = spawnSync(process.execPath, [nextBin, 'build'], {
      cwd: appDir,
      encoding: 'utf8',
      env,
    });
    expect(build.status, `next build failed:\n${build.stdout}\n${build.stderr}`).toBe(0);
    server = await startServer({
      command: process.execPath,
      cwd: appDir,
      env,
      readyPattern: /Ready|started server/,
      args: (p) => [nextBin, 'start', '-p', String(p)],
    });
    port = server.port;
  });

  afterAll(async () => {
    await server?.stop();
    rmSync(join(appDir, '.next'), { recursive: true, force: true });
    rmSync(nodeModules, { recursive: true, force: true });
    for (const generated of ['next-env.d.ts', 'tsconfig.json', 'package.json', 'pnpm-lock.yaml']) {
      rmSync(join(appDir, generated), { force: true });
    }
  });

  const get = (path: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, { headers });

  it('serves a prerendered page with the header for a document request', async () => {
    const res = await get('/', HTML);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('document-policy')).toBe('js-profiling');
  });

  it("appends to the app's own Document-Policy instead of replacing it", async () => {
    const res = await get('/own-policy', HTML);
    expect(res.headers.get('document-policy')).toBe('force-load-at-top, js-profiling');
  });

  it('does not add it to a JSON route or a non-document fetch', async () => {
    expect(
      (await get('/api/data', { accept: 'application/json' })).headers.has('document-policy'),
    ).toBe(false);
    expect((await get('/', { accept: '*/*' })).headers.has('document-policy')).toBe(false);
  });
});
