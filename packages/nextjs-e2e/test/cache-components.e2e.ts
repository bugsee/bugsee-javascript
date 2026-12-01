// #259 — with Next 16 `cacheComponents`, Next flags every `Math.random()` read while prerendering. The OTel
// provider @bugsee/nextjs self-registers used the SDK's default id generator (`Math.random` per id), so EVERY
// dynamic request logged `Route "/dyn": Next.js encountered the unstable value Math.random() while prerendering`.
// Assert against a REAL Next 16 production server that the log stays clean and the page still renders.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const appDir = join(pkgDir, 'fixtures', 'cache-components');
const nodeModules = join(appDir, 'node_modules');
const nextBin = join(nodeModules, 'next', 'dist', 'bin', 'next');
const PORT = 20_000 + Math.floor(Math.random() * 20_000);

describe('@bugsee/nextjs — Next 16 cacheComponents server log', () => {
  let server: ChildProcess | undefined;
  let log = '';

  beforeAll(async () => {
    rmSync(nodeModules, { recursive: true, force: true });
    rmSync(join(appDir, '.next'), { recursive: true, force: true });
    // `next` must resolve to Next 16 for this fixture (the package default `next` is 15.5): link the installed copy.
    mkdirSync(join(nodeModules, '@bugsee'), { recursive: true });
    symlinkSync(join(pkgDir, 'node_modules', 'next16'), join(nodeModules, 'next'));
    for (const dep of ['react', 'react-dom']) {
      symlinkSync(join(pkgDir, 'node_modules', dep), join(nodeModules, dep));
    }
    symlinkSync(
      join(pkgDir, 'node_modules', '@bugsee', 'nextjs'),
      join(nodeModules, '@bugsee', 'nextjs'),
    );
    // The OTel SDK peers the zero-config provider needs (optional peers of @bugsee/nextjs, installed as its devDeps).
    symlinkSync(
      join(pkgDir, '..', 'nextjs', 'node_modules', '@opentelemetry'),
      join(nodeModules, '@opentelemetry'),
    );
    const env = { ...process.env, NEXT_TELEMETRY_DISABLED: '1' };
    const build = spawnSync(process.execPath, [nextBin, 'build', '--webpack'], {
      cwd: appDir,
      encoding: 'utf8',
      env,
    });
    expect(build.status, `next build failed:\n${build.stdout}\n${build.stderr}`).toBe(0);
    server = spawn(process.execPath, [nextBin, 'start', '-p', String(PORT)], { cwd: appDir, env });
    server.stdout?.on('data', (c) => (log += String(c)));
    server.stderr?.on('data', (c) => (log += String(c)));
    for (let i = 0; i < 100 && !log.includes('Ready'); i++)
      await new Promise((r) => setTimeout(r, 100));
  });

  afterAll(async () => {
    if (server !== undefined && server.exitCode === null) {
      const exited = new Promise((r) => server!.once('exit', r));
      server.kill();
      await exited;
    }
    rmSync(join(appDir, '.next'), { recursive: true, force: true });
    rmSync(nodeModules, { recursive: true, force: true });
    // Files `next build` generates into the fixture on first run — keep the working tree clean.
    for (const generated of ['next-env.d.ts', 'tsconfig.json', 'package.json', 'pnpm-lock.yaml']) {
      rmSync(join(appDir, generated), { force: true });
    }
  });

  it('serves dynamic pages without the prerender "unstable value" log', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`http://127.0.0.1:${PORT}/dyn`);
      expect(res.status).toBe(200);
      expect(await res.text()).toMatch(/<p>\d{4}-\d{2}-\d{2}T/); // the dynamic content (timestamp from `D`) streamed in
    }
    await new Promise((r) => setTimeout(r, 500));
    expect(log).toContain('Ready');
    expect(log).not.toMatch(/Math\.random|unstable value|while prerendering/);
  });
});
