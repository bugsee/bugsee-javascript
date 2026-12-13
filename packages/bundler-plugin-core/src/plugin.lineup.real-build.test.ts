// #412, end to end: a REAL Vite build of a client output and a server (SSR) output, with the REAL plugin and the
// REAL bugsee-cli, against a collector that counts the `/builds` registrations. A framework on Vite (SvelteKit,
// Astro, React Router, Nuxt) builds both in one process; one release must make ONE build record, whichever
// output finishes first, and a server-only build must still make its own. Vite 8 (environments, `buildApp`) and
// Vite 7 (two `build()` calls, the `build.ssr` flag) are both covered. Source-map upload is asserted unchanged.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBuilder, build as viteBuild } from 'vite';
import { build as vite7Build } from 'vite7';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deriveBuildUuid } from './build-id';
import { flushPendingRegistrations, resetBuildLineupsForTests } from './build-lineup';
import { collectDebugIds } from './debug-ids';
import { bugseeUnplugin } from './plugin';
import { resolveBugseeCli } from './run-cli';

const cli = resolveBugseeCli();
const cliProbe = cli.endsWith('.js')
  ? spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', timeout: 15_000 })
  : spawnSync(cli, ['--version'], { encoding: 'utf8', timeout: 15_000 });
const cliAvailable = cliProbe.status === 0;
// Locally a missing binary skips with a reason; CI (or BUGSEE_REQUIRE_CLI=1) requires it.
const cliRequired = process.env.CI !== undefined || process.env.BUGSEE_REQUIRE_CLI !== undefined;
const describeReal = cliAvailable || cliRequired ? describe : describe.skip;

let server: Server;
let endpoint: string;
let root: string;
const builds: Array<Record<string, unknown>> = [];
let symbolUploads = 0;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'bugsee-lineup-'));
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.endsWith('/builds') === true) {
        builds.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.end(JSON.stringify({ ok: true, result: { build_id: 'b' } }));
        return;
      }
      symbolUploads += 1;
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
  builds.length = 0;
  symbolUploads = 0;
  resetBuildLineupsForTests();
});

let seq = 0;
function makeApp(): { dir: string; client: string; server: string } {
  const dir = join(root, `app-${seq++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'lineup-app', version: '1.2.3' }),
  );
  writeFileSync(join(dir, 'client.js'), "console.log('client');\n");
  writeFileSync(join(dir, 'server.js'), "console.log('server');\n");
  return { dir, client: join(dir, 'dist', 'client'), server: join(dir, 'dist', 'server') };
}

const plugin = () =>
  bugseeUnplugin.vite({
    appToken: 'lineup-token',
    appVersion: '1.0.0',
    endpoint,
    vcs: false,
    registerBuild: 'always',
    failOnError: true,
  }) as never;

const config = (app: { dir: string }, outDir: string, entry: string, ssr: boolean) =>
  ({
    root: app.dir,
    configFile: false,
    logLevel: 'silent',
    mode: 'production',
    plugins: [plugin()],
    build: {
      outDir,
      emptyOutDir: true,
      minify: false,
      sourcemap: true,
      ...(ssr
        ? { ssr: join(app.dir, entry) }
        : { lib: { entry: join(app.dir, entry), formats: ['es'] } }),
    },
  }) as never;

describeReal('one build record per release across a client and a server output (#412)', () => {
  it('Vite 8 environments (one config, `buildApp`): registers once, uploads both outputs', async () => {
    const app = makeApp();
    const builder = await createBuilder({
      root: app.dir,
      configFile: false,
      logLevel: 'silent',
      mode: 'production',
      plugins: [plugin()],
      build: { minify: false, sourcemap: true },
      environments: {
        client: {
          build: {
            outDir: app.client,
            lib: { entry: join(app.dir, 'client.js'), formats: ['es'] },
          },
        },
        ssr: { build: { outDir: app.server, ssr: join(app.dir, 'server.js') } },
      },
      builder: {},
    } as never);
    await builder.buildApp();
    // The CLIENT output registered by itself, with nothing held: not the server output flushed at the end.
    expect(builds).toHaveLength(1);
    await flushPendingRegistrations();
    expect(builds).toHaveLength(1);
    expect(builds[0]).toMatchObject({ format: 'js', package_id: 'lineup-app', version: '1.0.0' });
    expect(symbolUploads).toBeGreaterThanOrEqual(2);
  });

  it('Vite 8, a framework builder (custom buildApp) that builds only the server: registers by the end of buildApp, with no process end', async () => {
    const app = makeApp();
    const builder = await createBuilder({
      root: app.dir,
      configFile: false,
      logLevel: 'silent',
      mode: 'production',
      plugins: [plugin()],
      build: { minify: false, sourcemap: true },
      environments: { ssr: { build: { outDir: app.server, ssr: join(app.dir, 'server.js') } } },
      // what SvelteKit / Astro / React Router do: their own builder runs the builds (Astro and React Router CLIs then process.exit(0))
      builder: {
        buildApp: async (b: {
          build: (e: unknown) => Promise<unknown>;
          environments: Record<string, unknown>;
        }) => {
          await b.build(b.environments.ssr);
        },
      },
    } as never);
    await builder.buildApp();
    expect(builds).toHaveLength(1); // no flushPendingRegistrations(): that is what process end would do
  });

  for (const order of ['before', 'after'] as const) {
    it(`Vite 8, a plugin listed ${order} ours builds the client in its own post buildApp hook: one record, the client's`, async () => {
      // What SvelteKit's service worker and @cloudflare/vite-plugin do: the framework builder builds only the
      // server; a later post hook builds a client-consumer environment. Our flush must not run before it.
      const app = makeApp();
      const lateClient = {
        name: 'late-client',
        buildApp: {
          order: 'post' as const,
          async handler(b: {
            build: (e: unknown) => Promise<unknown>;
            environments: Record<string, unknown>;
          }) {
            await b.build(b.environments.client);
          },
        },
      };
      const ours = plugin();
      const builder = await createBuilder({
        root: app.dir,
        configFile: false,
        logLevel: 'silent',
        mode: 'production',
        plugins: order === 'before' ? [ours, lateClient] : [lateClient, ours],
        build: { minify: false, sourcemap: true },
        environments: {
          client: {
            build: {
              outDir: app.client,
              lib: { entry: join(app.dir, 'client.js'), formats: ['es'] },
            },
          },
          ssr: { build: { outDir: app.server, ssr: join(app.dir, 'server.js') } },
        },
        builder: {
          buildApp: async (b: {
            build: (e: unknown) => Promise<unknown>;
            environments: Record<string, unknown>;
          }) => {
            await b.build(b.environments.ssr);
          },
        },
      } as never);
      await builder.buildApp();
      await flushPendingRegistrations();
      expect(builds).toHaveLength(1);
      // the CLIENT output's record: its uuid is derived from the client directory's debug-ids
      const record = builds[0] as Record<string, string | undefined>;
      const ids = await collectDebugIds(app.client);
      expect(ids.length).toBeGreaterThan(0);
      expect(record.uuid).toBe(
        deriveBuildUuid(ids, {
          packageId: record.package_id,
          version: record.version as string,
          build: record.build as string,
          configuration: record.build_configuration ?? '',
        }),
      );
    });
  }

  for (const [label, build] of [
    ['Vite 8', viteBuild],
    ['Vite 7', vite7Build],
  ] as const) {
    for (const order of [
      ['server', 'client'],
      ['client', 'server'],
    ] as const) {
      it(`${label}, separate builds (${order.join(' then ')}): registers once, uploads both`, async () => {
        const app = makeApp();
        for (const part of order) {
          await build(
            part === 'server'
              ? config(app, app.server, 'server.js', true)
              : config(app, app.client, 'client.js', false),
          );
        }
        expect(builds).toHaveLength(1); // before any flush: the client output registered itself
        await flushPendingRegistrations();
        expect(builds).toHaveLength(1);
        expect(symbolUploads).toBeGreaterThanOrEqual(2);
      });
    }

    it(`${label}, a server-only build (\`vite build --ssr\`) still registers its one build`, async () => {
      const app = makeApp();
      await build(config(app, app.server, 'server.js', true));
      expect(builds).toHaveLength(0); // held until the process runs out of work
      await flushPendingRegistrations();
      expect(builds).toHaveLength(1);
    });

    it(`${label}, a plain client build registers at once, as before`, async () => {
      const app = makeApp();
      await build(config(app, app.client, 'client.js', false));
      expect(builds).toHaveLength(1);
    });
  }
});
