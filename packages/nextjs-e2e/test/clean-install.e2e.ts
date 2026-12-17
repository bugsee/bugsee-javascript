// #250 — a CLEAN INSTALL of the published @bugsee/nextjs (no OpenTelemetry anywhere) must `next build` under
// Turbopack. The OTel SDK packages are OPTIONAL peers, but Turbopack resolves a literal `import('x')` statically,
// so an unguarded dynamic import of an absent peer fails the build with "Module not found". The monorepo's other
// e2e fixtures cannot see this: they resolve @bugsee/nextjs from the workspace, whose devDependencies install the
// OTel packages. Here the packages are PACKED (pnpm applies `publishConfig`, so `exports` point at `dist`) and
// unpacked into an app that links ONLY what each packed manifest declares as a dependency.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unexpectedErrors } from './support/tolerated-diagnostics';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const repo = join(pkgDir, '..', '..');
const packages = join(repo, 'packages');
let app: string;

/** `@bugsee/*` workspace packages reachable from `name` through `dependencies`, `name` included. */
function workspaceClosure(name: string, seen = new Map<string, string>()): Map<string, string> {
  const dir = join(packages, name.replace('@bugsee/', ''));
  if (seen.has(name)) return seen;
  seen.set(name, dir);
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  for (const [dep, range] of Object.entries({
    ...manifest.dependencies,
    ...manifest.optionalDependencies,
  })) {
    if (range.startsWith('workspace:')) workspaceClosure(dep, seen);
  }
  return seen;
}

/** The environment for the app's own processes: pnpm's NODE_PATH (its virtual store) would mask a missing package. */
const cleanEnv = (): NodeJS.ProcessEnv => {
  const { NODE_PATH: _dropped, ...rest } = process.env;
  return { ...rest, NEXT_TELEMETRY_DISABLED: '1' };
};

/** A port the OS just handed out (listen on 0), so a stray process cannot own it. */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

const link = (target: string, path: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(realpathSync(target), path, 'dir');
};

beforeAll(() => {
  const closure = workspaceClosure('@bugsee/nextjs');
  const filters = [...closure.keys()].flatMap((n) => ['--filter', n]);
  execFileSync('pnpm', ['--dir', repo, ...filters, 'run', '--if-present', 'build'], {
    stdio: 'inherit',
  });
  // Inside the package (git-ignored) rather than the OS tmpdir: Next/Turbopack refuse files outside their root.
  const fixtures = join(pkgDir, '.fixtures');
  mkdirSync(fixtures, { recursive: true });
  app = mkdtempSync(join(fixtures, 'clean-install-'));
  const modules = join(app, 'node_modules');
  for (const [name, dir] of closure) {
    const target = join(modules, name);
    mkdirSync(target, { recursive: true });
    const out = mkdtempSync(join(tmpdir(), 'bugsee-pack-'));
    execFileSync('pnpm', ['pack', '--pack-destination', out], { cwd: dir, stdio: 'ignore' });
    execFileSync('tar', [
      '-xzf',
      join(out, readdirSync(out)[0] as string),
      '-C',
      target,
      '--strip-components=1',
    ]);
    rmSync(out, { recursive: true, force: true });
  }
  // Only DECLARED third-party dependencies, linked from where the monorepo installed them.
  for (const [name] of closure) {
    const packed = JSON.parse(readFileSync(join(modules, name, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    for (const dep of Object.keys({ ...packed.dependencies, ...packed.optionalDependencies })) {
      if (closure.has(dep)) continue;
      const installed = join(closure.get(name) as string, 'node_modules', dep);
      const target = join(modules, dep);
      if (!existsSync(installed) || existsSync(target)) continue;
      link(installed, target);
    }
  }
  link(join(pkgDir, 'node_modules', 'react'), join(modules, 'react'));
  link(join(pkgDir, 'node_modules', 'react-dom'), join(modules, 'react-dom'));
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'clean-app', version: '1.0.0' }));
  mkdirSync(join(app, 'app'), { recursive: true });
  // Plain JavaScript on purpose: a `.ts` file makes Next install TypeScript into the project.
  writeFileSync(
    join(app, 'app', 'layout.jsx'),
    'export default function Layout({ children }) { return <html><body>{children}</body></html>; }\n',
  );
  writeFileSync(
    join(app, 'app', 'page.jsx'),
    'export default function Page() { return <main>ok</main>; }\n',
  );
  writeFileSync(
    join(app, 'instrumentation.js'),
    "import { register as bugsee } from '@bugsee/nextjs';\n" +
      // onError records into a global the /api/errors route reports, so the runtime half can be asserted too.
      'export function register() {\n' +
      '  globalThis.__bugseeErrors = [];\n' +
      "  return bugsee('e2e-app-token', { endpoint: 'http://127.0.0.1:9', onError: (e) => globalThis.__bugseeErrors.push(String(e)) });\n" +
      '}\n' +
      "export { onRequestError } from '@bugsee/nextjs';\n",
  );
  mkdirSync(join(app, 'app', 'api', 'errors'), { recursive: true });
  writeFileSync(
    join(app, 'app', 'api', 'errors', 'route.js'),
    'export const dynamic = "force-dynamic";\n' +
      'export async function GET() {\n' +
      '  await new Promise((r) => setTimeout(r, 1500)); // the provider attach is fire-and-forget at register()\n' +
      '  return Response.json({ errors: globalThis.__bugseeErrors ?? ["register() never ran"] });\n' +
      '}\n',
  );
  writeFileSync(join(app, 'next.config.mjs'), 'export default {};\n');
}, 900_000);

afterAll(() => {
  // BUGSEE_E2E_KEEP=1 leaves the built app behind for inspection.
  if (app && process.env.BUGSEE_E2E_KEEP === undefined)
    rmSync(app, { recursive: true, force: true });
});

/** Start `next start` for the built app, GET `path` until it answers with JSON, stop the server, return the body. */
async function probeStartedApp<T>(
  nextBin: string,
  env: NodeJS.ProcessEnv,
  path: string,
): Promise<T> {
  const port = await freePort();
  const server = spawn(process.execPath, [nextBin, 'start', '-p', String(port)], {
    cwd: app,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  let exited = false;
  server.stdout?.on('data', (d) => {
    serverLog += String(d);
  });
  server.stderr?.on('data', (d) => {
    serverLog += String(d);
  });
  server.on('exit', () => {
    exited = true;
  });
  try {
    let body: T | undefined;
    for (let i = 0; i < 100 && body === undefined && !exited; i++) {
      try {
        body = (await (await fetch(`http://127.0.0.1:${port}${path}`)).json()) as T;
      } catch {
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    expect(exited, `next start exited early:\n${serverLog}`).toBe(false);
    expect(body, `no answer from ${path}:\n${serverLog}`).toBeDefined();
    return body as T;
  } finally {
    if (!exited) {
      const closed = new Promise<void>((resolve) => server.once('exit', () => resolve()));
      server.kill();
      await closed;
    }
  }
}

interface ProviderProbe {
  /** `constructor.name` of the registered provider: diagnostic only, never asserted on (see the probe route). */
  name?: string;
  canShutdown?: boolean;
  recording?: boolean;
  /** Why the probe tracer threw, if it did. */
  error?: string;
}

/** A real SDK provider is registered, not the API's no-op: it can shut down and its tracers record spans. */
function expectRealProvider(probe: ProviderProbe): void {
  const seen = `probe saw ${JSON.stringify(probe)}`;
  expect(probe.canShutdown, `a provider with shutdown(); ${seen}`).toBe(true);
  expect(probe.recording, `a tracer whose spans record; ${seen}`).toBe(true);
}

const builds = [
  { name: 'next 16 (Turbopack by default)', next: 'next16', args: [] },
  { name: 'next 15 --turbopack', next: 'next', args: ['--turbopack'] },
  { name: 'next 15 (webpack)', next: 'next', args: [] },
] as const;

describe('a clean install of @bugsee/nextjs (no OpenTelemetry installed)', () => {
  it('has no OpenTelemetry SDK package installed for the app', () => {
    // (@opentelemetry/api alone can still be reached through Next's own dependency tree; the SDK packages are what failed.)
    for (const name of ['sdk-trace', 'sdk-trace-base']) {
      expect(existsSync(join(app, 'node_modules', '@opentelemetry', name))).toBe(false);
    }
    expect(existsSync(join(app, 'node_modules', '@bugsee', 'nextjs', 'node_modules'))).toBe(false);
    // Nor through an ANCESTOR directory (the app lives inside the repo): real module resolution must fail too.
    // NODE_PATH is dropped: pnpm adds its virtual store to it, which no installed app would have.
    for (const name of ['sdk-trace', 'sdk-trace-base']) {
      const res = spawnSync(process.execPath, ['-e', `require.resolve('@opentelemetry/${name}')`], {
        cwd: app,
        env: cleanEnv(),
        encoding: 'utf8',
      });
      expect(res.status, `${name} must not resolve from the app`).toBe(1); // node ran and threw (not a spawn failure)
    }
  });

  it.each(builds)('builds and starts under $name', async ({ next, args }) => {
    // The Next copy under test IS the app's `next` (a packed package may have linked another one as a dependency).
    rmSync(join(app, 'node_modules', 'next'), { recursive: true, force: true });
    link(join(pkgDir, 'node_modules', next), join(app, 'node_modules', 'next'));
    rmSync(join(app, '.next'), { recursive: true, force: true });
    const nextBin = join(app, 'node_modules', 'next', 'dist', 'bin', 'next');
    const res = spawnSync(process.execPath, [nextBin, 'build', ...args], {
      cwd: app,
      encoding: 'utf8',
      env: cleanEnv(),
    });
    const log = `${res.stdout}\n${res.stderr}`;
    expect(res.status, `next build failed:\n${log.split('\n').slice(-60).join('\n')}`).toBe(0);
    expect(log).not.toContain("Can't resolve '@opentelemetry");

    // The runtime half: the absent peers must be a SILENT 'unavailable' (not an error report) in the started app.
    const errors = await probeStartedApp<{ errors: string[] }>(nextBin, cleanEnv(), '/api/errors');
    expect(unexpectedErrors(errors.errors)).toEqual([]);
  });
});

// The positive path: with the peers INSTALLED the ignored imports are native runtime `import()`s resolved from the
// emitted chunk, so anything that breaks that resolution silently turns the zero-config provider off. Build and START
// the app per bundler and ask the running server which tracer provider is registered globally.
describe('with the OpenTelemetry peers installed', () => {
  // The provider is identified by BEHAVIOUR, never by `constructor.name` (#395): the name is whatever the bundler's
  // minifier left (`BasicTracerProvider` under webpack, `ap` under Turbopack), Bugsee's Proxy prefixes it with
  // `bound `, and an anonymous class would read as ''. A real SDK provider is the one that can `shutdown()` and
  // hands out tracers whose spans record; the API's Noop/Proxy providers do neither. The probe polls until that
  // holds (registration is fire-and-forget) instead of stopping at the first provider that merely is not Noop/Proxy.
  const probeRoute =
    "import { trace } from '@opentelemetry/api';\n" +
    'export const dynamic = "force-dynamic";\n' +
    'const describe = (provider) => {\n' +
    '  const real = provider.getDelegate ? provider.getDelegate() : provider;\n' +
    '  const ctor = real && real.constructor;\n' +
    '  let recording = false;\n' +
    '  let error;\n' +
    '  try {\n' +
    '    const span = real.getTracer("probe").startSpan("probe");\n' +
    '    recording = span.isRecording() === true;\n' +
    '    span.end();\n' +
    '  } catch (e) { error = String(e); }\n' +
    '  return { name: ctor && ctor.name, canShutdown: typeof real.shutdown === "function", recording, error };\n' +
    '};\n' +
    'export async function GET() {\n' +
    '  let seen = describe(trace.getTracerProvider());\n' +
    '  for (let i = 0; i < 100 && !(seen.canShutdown && seen.recording); i++) {\n' +
    '    await new Promise((r) => setTimeout(r, 100));\n' +
    '    seen = describe(trace.getTracerProvider());\n' +
    '  }\n' +
    '  return Response.json(seen);\n' +
    '}\n';

  const bundlers = [
    { name: 'next 16 (Turbopack)', next: 'next16', args: [] },
    { name: 'next 15 (webpack)', next: 'next', args: [] },
  ] as const;

  // The peers are linked into the shared app: unlink them so test order / filtering cannot leak them into the
  // clean-install assertions.
  afterAll(() => {
    rmSync(join(app, 'app', 'api', 'probe'), { recursive: true, force: true });
    for (const name of ['api', 'sdk-trace-base', 'sdk-trace']) {
      rmSync(join(app, 'node_modules', '@opentelemetry', name), { recursive: true, force: true });
    }
  });

  it.each(bundlers)('registers the Bugsee provider in a started $name app', async ({
    next,
    args,
  }) => {
    for (const name of ['api', 'sdk-trace-base', 'sdk-trace']) {
      const target = join(app, 'node_modules', '@opentelemetry', name);
      rmSync(target, { recursive: true, force: true });
      const source = join(pkgDir, '..', 'nextjs', 'node_modules', '@opentelemetry', name);
      if (existsSync(source)) link(source, target);
    }
    rmSync(join(app, 'node_modules', 'next'), { recursive: true, force: true });
    link(join(pkgDir, 'node_modules', next), join(app, 'node_modules', 'next'));
    rmSync(join(app, '.next'), { recursive: true, force: true });
    mkdirSync(join(app, 'app', 'api', 'probe'), { recursive: true });
    writeFileSync(join(app, 'app', 'api', 'probe', 'route.js'), probeRoute);
    const nextBin = join(app, 'node_modules', 'next', 'dist', 'bin', 'next');
    const env = cleanEnv();
    const built = spawnSync(process.execPath, [nextBin, 'build', ...args], {
      cwd: app,
      encoding: 'utf8',
      env,
    });
    expect(
      built.status,
      `next build failed:\n${`${built.stdout}\n${built.stderr}`.split('\n').slice(-60).join('\n')}`,
    ).toBe(0);

    const body = await probeStartedApp<ProviderProbe>(nextBin, env, '/api/probe');
    expectRealProvider(body);
  });
  // webpack is deliberately NOT told to ignore the peers: an INSTALLED peer stays in its module graph, so it is
  // bundled into the server chunks and a standalone / serverless deployment needs nothing from node_modules for it.
  // (Running a copied standalone folder would not prove this: Next copies traced symlinks into the store as symlinks,
  // and a dereferencing copy would silently re-add whatever tracing missed. The bundle contents are the evidence.)
  it('bundles an installed peer into the webpack server chunks (standalone-safe)', () => {
    for (const name of ['api', 'sdk-trace-base', 'sdk-trace']) {
      const target = join(app, 'node_modules', '@opentelemetry', name);
      rmSync(target, { recursive: true, force: true });
      const source = join(pkgDir, '..', 'nextjs', 'node_modules', '@opentelemetry', name);
      if (existsSync(source)) link(source, target);
    }
    rmSync(join(app, 'node_modules', 'next'), { recursive: true, force: true });
    link(join(pkgDir, 'node_modules', 'next'), join(app, 'node_modules', 'next'));
    rmSync(join(app, '.next'), { recursive: true, force: true });
    mkdirSync(join(app, 'app', 'api', 'probe'), { recursive: true });
    writeFileSync(join(app, 'app', 'api', 'probe', 'route.js'), probeRoute);
    writeFileSync(join(app, 'next.config.mjs'), "export default { output: 'standalone' };\n");
    const nextBin = join(app, 'node_modules', 'next', 'dist', 'bin', 'next');
    const env = cleanEnv();
    const built = spawnSync(process.execPath, [nextBin, 'build'], {
      cwd: app,
      encoding: 'utf8',
      env,
    });
    writeFileSync(join(app, 'next.config.mjs'), 'export default {};\n');
    expect(
      built.status,
      `next build failed:\n${`${built.stdout}\n${built.stderr}`.split('\n').slice(-60).join('\n')}`,
    ).toBe(0);

    const chunks = join(app, '.next', 'server');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? walk(join(dir, e.name))
          : e.name.endsWith('.js')
            ? [join(dir, e.name)]
            : [],
      );
    const bundled = walk(chunks).some((file) =>
      readFileSync(file, 'utf8').includes('ParentBasedSampler'),
    );
    expect(bundled, 'sdk-trace-base (its ParentBasedSampler) is bundled into .next/server').toBe(
      true,
    );
  });
});
