// `withBugseeMiddleware` against a REAL Next server (`next build` + `next start`), for Next 15 and Next 16.
//
// Next runs `middleware.ts` in its edge sandbox. #258: an error thrown there created the issue but the bundle
// upload never completed, because the signed PUT carried an explicit `Content-Length` header, which the sandbox's
// undici rejects ("invalid content-length header"). A fake of `fetch` cannot model that, so this asserts on what
// the mock collector actually RECEIVES: an issue AND its uploaded bundle, for every throw.
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertBundleIntegrity,
  type MockCollector,
  parseBundles,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = join(here, '..');
const repoRoot = join(pkgDir, '..', '..');
const fixturesRoot = join(pkgDir, '.fixtures');

let collector: MockCollector;
beforeAll(async () => {
  rmSync(fixturesRoot, { recursive: true, force: true });
  mkdirSync(fixturesRoot, { recursive: true });
  collector = await startMockCollector();
});
afterAll(async () => {
  await collector?.close();
  if (process.env.BUGSEE_E2E_KEEP === undefined) {
    rmSync(fixturesRoot, { recursive: true, force: true });
  }
});

const link = (target: string, path: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(realpathSync(target), path, 'dir');
};

const run = (cwd: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess =>
  spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });

// Issue #429: on a count mismatch, say WHICH issues arrived (a bare count hid the identity of the extra one).
// The bulky `environment` envelope is dropped so the identifying fields (summary, source, description, trace ids)
// are not cut off.
const describeIssues = (issues: Array<Record<string, unknown>>): string =>
  issues
    .map((issue, i) => {
      const { environment: _environment, ...identity } = issue;
      return `#${i} ${JSON.stringify(identity).slice(0, 2000)}`;
    })
    .join('\n');

const until = async (predicate: () => boolean, timeoutMs: number): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
};

// `proxy` is Next 16's Node-runtime successor of `middleware` (documented in the nextjs README).
describe.each([
  ['next', 'middleware'],
  ['next16', 'middleware'],
  ['next16', 'proxy'],
] as const)('withBugseeMiddleware on a real Next server (%s, %s.js)', (nextDep, convention) => {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  let server: ChildProcess | undefined;
  let log = '';

  beforeAll(async () => {
    const dir = join(fixturesRoot, `${nextDep}-${convention}`);
    mkdirSync(join(dir, 'app'), { recursive: true });
    const modules = join(dir, 'node_modules');
    link(join(pkgDir, 'node_modules', nextDep), join(modules, 'next'));
    link(join(pkgDir, 'node_modules', 'react'), join(modules, 'react'));
    link(join(pkgDir, 'node_modules', 'react-dom'), join(modules, 'react-dom'));
    link(join(pkgDir, '..', 'nextjs'), join(modules, '@bugsee', 'nextjs'));
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: `${nextDep}-${convention}`, version: '1.0.0' }),
    );
    writeFileSync(
      join(dir, 'next.config.mjs'),
      `export default { ${nextDep === 'next' ? 'eslint: { ignoreDuringBuilds: true },' : ''} turbopack: { root: ${JSON.stringify(repoRoot)} } };\n`,
    );
    writeFileSync(
      join(dir, 'app', 'layout.jsx'),
      'export default function Layout({ children }) { return <html><body>{children}</body></html>; }\n',
    );
    writeFileSync(
      join(dir, 'app', 'page.jsx'),
      'export default function Page() { return <p>ok</p>; }\n',
    );
    writeFileSync(
      join(dir, 'instrumentation.js'),
      `import { register as bugsee } from '@bugsee/nextjs';
export function register() {
  return bugsee('e2e-token', { endpoint: ${JSON.stringify(collector.url)}, appVersion: '1.0.0' });
}
`,
    );
    writeFileSync(
      join(dir, `${convention}.js`),
      `import { withBugseeMiddleware } from '@bugsee/nextjs/middleware';
export const ${convention} = withBugseeMiddleware((request) => {
  throw new Error('middleware-boom ' + new URL(request.url).searchParams.get('n'));
});
export const config = { matcher: ['/boom'] };
`,
    );
    const env = { ...process.env, NEXT_TELEMETRY_DISABLED: '1' };
    const bin = join(modules, 'next', 'dist', 'bin', 'next');
    const build = run(dir, [bin, 'build'], env);
    let buildLog = '';
    build.stdout?.on('data', (c: Buffer) => (buildLog += c.toString()));
    build.stderr?.on('data', (c: Buffer) => (buildLog += c.toString()));
    const status = await new Promise<number | null>((r) => build.on('close', r));
    expect(status, `next build failed:\n${buildLog.slice(-3000)}`).toBe(0);
    server = run(dir, [bin, 'start', '-p', String(port)], env);
    server.stdout?.on('data', (c: Buffer) => (log += c.toString()));
    server.stderr?.on('data', (c: Buffer) => (log += c.toString()));
    await until(() => /Ready/.test(log), 60_000);
    expect(log, 'next start never became ready').toMatch(/Ready/);
  });
  afterAll(async () => {
    const child = server;
    if (child === undefined || child.exitCode !== null) return;
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    child.kill('SIGKILL');
    await exited;
  });

  it('uploads the bundle of EVERY error thrown in the middleware, not just the issue', async () => {
    const issuesBefore = collector.issues.length;
    const uploadsBefore = collector.uploads.length;
    for (const n of [1, 2]) {
      const res = await fetch(`http://127.0.0.1:${port}/boom?n=${n}`);
      expect(res.status, 'the customer error still propagates').toBe(500);
    }
    await until(() => collector.uploads.length >= uploadsBefore + 2, 30_000);
    // Assert the FINAL counts: wait until the collector has gone quiet, so a late third issue fails here
    // deterministically rather than slipping past a run that happened to check early (#429).
    await collector.waitUntilQuiet(3_000, 15_000);

    const newIssues = collector.issues.slice(issuesBefore);
    expect(
      newIssues.length,
      `issues that arrived:\n${describeIssues(newIssues)}\nupload issue ids: ${collector.uploads
        .slice(uploadsBefore)
        .map((u) => u.issueId)
        .join(',')}\nserver log:\n${log.slice(-2000)}`,
    ).toBe(2);
    expect(collector.uploads.length - uploadsBefore, log.slice(-2000)).toBe(2);
    const bundles = parseBundles(collector).slice(uploadsBefore);
    for (const bundle of bundles) assertBundleIntegrity(bundle);
  }, 90_000);
});
