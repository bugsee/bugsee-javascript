// PRIVACY: a Next.js SERVER error report must never carry the request QUERY STRING (live pre-release verification, D1).
//
// `onRequestError` hands the adapter `request.path`, which INCLUDES the query (`/api/boom?token=…`). The adapter wrote it verbatim into
// the report description (request.json), while `http.url` was redacted: two fields from one request, one leaked. A unit fake of Next
// cannot show where Next's own path value comes from, so this builds and starts a REAL Next server (webpack), throws from a route
// handler with a canary token in the URL, and greps EVERY file of the bundle the mock collector actually receives.
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertBundleIntegrity,
  assertNoSecrets,
  type MockCollector,
  parseBundles,
  readJson,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type StartedServer, startServer } from './support/start-server';

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = join(here, '..');
const repoRoot = join(pkgDir, '..', '..');
const fixturesRoot = join(pkgDir, '.fixtures-privacy');
const CANARY = 'secret-canary-4f9a';
// Not a denylisted key: `http.url` keeps its value by design, so only request.json (the path-derived fields) is checked for it.
const CANARY_Q = 'secret-canary-q-7c1d';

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

const until = async (predicate: () => boolean, timeoutMs: number): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
};

// Webpack builds only: Next 15 builds with webpack by default, Next 16 needs the flag.
describe.each([
  ['next', []],
  ['next16', ['--webpack']],
] as const)('server error privacy on a real Next server (%s, webpack)', (nextDep, buildFlags) => {
  let server: StartedServer | undefined;
  let building: ChildProcess | undefined;
  let starting: Promise<StartedServer> | undefined;

  beforeAll(async () => {
    const dir = join(fixturesRoot, nextDep);
    mkdirSync(join(dir, 'app', 'api', 'boom'), { recursive: true });
    const modules = join(dir, 'node_modules');
    link(join(pkgDir, 'node_modules', nextDep), join(modules, 'next'));
    link(join(pkgDir, 'node_modules', 'react'), join(modules, 'react'));
    link(join(pkgDir, 'node_modules', 'react-dom'), join(modules, 'react-dom'));
    link(join(pkgDir, '..', 'nextjs'), join(modules, '@bugsee', 'nextjs'));
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: `privacy-${nextDep}`, version: '1.0.0' }),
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
      join(dir, 'app', 'api', 'boom', 'route.js'),
      `export const dynamic = 'force-dynamic';
export function GET() { throw new Error('e2e next privacy boom'); }
`,
    );
    writeFileSync(
      join(dir, 'instrumentation.js'),
      `import { register as bugsee } from '@bugsee/nextjs';
export function register() {
  return bugsee('e2e-token', { endpoint: ${JSON.stringify(collector.url)}, appVersion: '1.0.0' });
}
export { onRequestError } from '@bugsee/nextjs';
`,
    );
    const env = { ...process.env, NEXT_TELEMETRY_DISABLED: '1' };
    const bin = join(modules, 'next', 'dist', 'bin', 'next');
    const build = run(dir, [bin, 'build', ...buildFlags], env);
    building = build;
    let buildLog = '';
    build.stdout?.on('data', (c: Buffer) => (buildLog += c.toString()));
    build.stderr?.on('data', (c: Buffer) => (buildLog += c.toString()));
    // A build deadline BELOW the hook timeout: a hung build is killed (and awaited) here instead of outliving the fixture teardown.
    const deadline = setTimeout(() => build.kill('SIGKILL'), 200_000);
    const status = await new Promise<number | null>((r) => build.on('close', r));
    clearTimeout(deadline);
    expect(status, `next build failed:\n${buildLog.slice(-3000)}`).toBe(0);
    // The pending startup is OWNED (`starting`): a hook timeout mid-startup leaves `server` unassigned, and teardown must still
    // stop the child when it becomes ready afterwards.
    starting = startServer({
      command: process.execPath,
      args: (port) => [bin, 'start', '-p', String(port)],
      cwd: dir,
      env,
      readyPattern: /Ready/,
    });
    server = await starting;
  }, 240_000);
  afterAll(async () => {
    const child = building;
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((r) => child.once('exit', () => r()));
      child.kill('SIGKILL');
      await exited;
    }
    // Settle the pending startup first (a failed one has no child to stop), then stop whatever became ready.
    await starting?.then(
      (ready) => ready.stop(),
      () => undefined,
    );
  });

  it('keeps the request query out of EVERY file of the uploaded bundle, and still names the path', async () => {
    const before = collector.uploads.length;
    const res = await fetch(
      `http://127.0.0.1:${server?.port}/api/boom?token=${CANARY}&q=${CANARY_Q}`,
    );
    expect(res.status, 'the route really threw').toBe(500);
    await until(() => collector.uploads.length > before, 30_000);
    expect(collector.uploads.length - before, server?.output().slice(-2000)).toBeGreaterThan(0);

    const bundles = parseBundles(collector).slice(before);
    for (const bundle of bundles) {
      assertBundleIntegrity(bundle);
      assertNoSecrets(bundle, [CANARY]);
    }
    // not vacuous: the report is the server-error one, with the path attributed WITHOUT its query
    const descriptions = JSON.stringify(bundles.map((b) => b.request));
    expect(descriptions).toContain('next.request-error');
    expect(descriptions).toContain('path: /api/boom');
    // #697: `onRequestError` sees no app recovery path (Next renders its own error UI), and the server survived: unhandled, never a crash.
    const serverError = bundles.find((b) =>
      JSON.stringify(b.request).includes('next.request-error'),
    );
    expect(serverError, 'the server-error bundle').toBeDefined();
    expect((serverError as (typeof bundles)[number]).request).toMatchObject({ type: 'error' }); // an error, not a crash report
    expect(
      readJson<{ handled: boolean }>(serverError as (typeof bundles)[number], 'crash.json').handled,
    ).toBe(false);
    expect(descriptions, 'request.json carries no query value of any key').not.toContain(CANARY_Q);
  }, 90_000);
});
