// Which directory owns the dependency list (#420), end to end: a REAL Vite and a REAL Rspack build of a
// workspace app (`apps/web`, 2 dependencies) under a workspace root (`ws-root`, 1 dependency) with the REAL
// plugin and bugsee-cli, `projectRoot` set to the repository root. The registration keeps the id found from
// `projectRoot`; the dependency list is the one of the app the bundler built, and one notice says so.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rspack } from '@rspack/core';
import { build as viteBuild } from 'vite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bugseeRspackPlugin, bugseeUnplugin } from './plugin';
import { resolveBugseeCli } from './run-cli';

let server: Server;
let endpoint: string;
let root: string;
let repo: string;
let web: string;
const registrations: Array<{
  package_id?: string;
  dependencies_summary?: { direct: number; total: number };
}> = [];
const notices: string[] = [];

const cli = resolveBugseeCli();
const cliProbe = cli.endsWith('.js')
  ? spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', timeout: 15_000 })
  : spawnSync(cli, ['--version'], { encoding: 'utf8', timeout: 15_000 });
const cliRequired = process.env.CI !== undefined || process.env.BUGSEE_REQUIRE_CLI !== undefined;
const describeReal = cliProbe.status === 0 || cliRequired ? describe : describe.skip;

const lock = {
  name: 'ws-root',
  lockfileVersion: 3,
  requires: true,
  packages: {
    '': { name: 'ws-root', dependencies: { rootdep: '1.0.0' }, workspaces: ['apps/*'] },
    'apps/web': {
      name: 'web',
      version: '1.2.3',
      dependencies: { webdep: '1.0.0', webdep2: '2.0.0' },
    },
    'node_modules/web': { resolved: 'apps/web', link: true },
    ...Object.fromEntries(
      [
        ['rootdep', '1.0.0'],
        ['webdep', '1.0.0'],
        ['webdep2', '2.0.0'],
      ].map(([n, v]) => [
        `node_modules/${n}`,
        {
          version: v,
          resolved: `https://registry.npmjs.org/${n}/-/${n}-${v}.tgz`,
          integrity: 'sha512-AAAA',
        },
      ]),
    ),
  },
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'bugsee-deps-root-'));
  repo = realpathSync(root);
  web = join(repo, 'apps', 'web');
  mkdirSync(web, { recursive: true });
  writeFileSync(
    join(repo, 'package.json'),
    JSON.stringify({
      name: 'ws-root',
      private: true,
      workspaces: ['apps/*'],
      dependencies: { rootdep: '1.0.0' },
    }),
  );
  writeFileSync(join(repo, 'package-lock.json'), JSON.stringify(lock));
  writeFileSync(
    join(web, 'package.json'),
    JSON.stringify({
      name: 'web',
      version: '1.2.3',
      dependencies: { webdep: '1.0.0', webdep2: '2.0.0' },
    }),
  );
  writeFileSync(join(web, 'index.js'), "console.log('hello');\n");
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
beforeEach(() => {
  registrations.length = 0;
  notices.length = 0;
});

const options = (over: Record<string, unknown> = {}) => ({
  appToken: 'deps-root-token',
  endpoint,
  vcs: false,
  registerBuild: 'always' as const,
  failOnError: true,
  projectRoot: repo,
  onNotice: (m: string) => notices.push(m),
  ...over,
});

describeReal(
  'the dependency list follows the bundler root, the package id stays on projectRoot',
  () => {
    it('Vite: root = apps/web', async () => {
      await viteBuild({
        root: web,
        logLevel: 'silent',
        configFile: false,
        plugins: [bugseeUnplugin.vite(options())],
        build: {
          outDir: join(web, 'dist'),
          sourcemap: true,
          minify: false,
          lib: { entry: join(web, 'index.js'), formats: ['es'], fileName: 'app' },
        },
      });
      expect(registrations).toHaveLength(1);
      expect(registrations[0]?.package_id).toBe('ws-root');
      expect(registrations[0]?.dependencies_summary).toMatchObject({ direct: 2 });
      expect(notices.filter((n) => n.includes('dependency list is read from'))).toEqual([
        expect.stringContaining('registered as package "ws-root"'),
      ]);
      expect(notices.find((n) => n.includes('dependency list is read from'))).toContain(
        'read from package "web"',
      );
    });

    it('Vite: an explicit packageId names the build and raises no notice', async () => {
      await viteBuild({
        root: web,
        logLevel: 'silent',
        configFile: false,
        plugins: [bugseeUnplugin.vite(options({ packageId: 'chosen' }))],
        build: {
          outDir: join(web, 'dist'),
          sourcemap: true,
          minify: false,
          lib: { entry: join(web, 'index.js'), formats: ['es'], fileName: 'app' },
        },
      });
      expect(registrations[0]?.package_id).toBe('chosen');
      expect(registrations[0]?.dependencies_summary).toMatchObject({ direct: 2 });
      expect(notices.filter((n) => n.includes('dependency list is read from'))).toEqual([]);
    });

    it('Vite: no `root` option, built from apps/web as `cd apps/web && vite build` does', async () => {
      // The same release of the same package registers once per process (the lineup); this build is another one.
      writeFileSync(join(web, 'index-cwd.js'), "console.log('from the working directory');\n");
      const cwd = process.cwd();
      process.chdir(web);
      try {
        await viteBuild({
          logLevel: 'silent',
          configFile: false,
          plugins: [bugseeUnplugin.vite(options({ appVersion: '9.9.9' }))],
          build: {
            outDir: join(web, 'dist-cwd'),
            sourcemap: true,
            minify: false,
            lib: { entry: join(web, 'index-cwd.js'), formats: ['es'], fileName: 'app' },
          },
        });
      } finally {
        process.chdir(cwd);
      }
      expect(registrations[0]?.package_id).toBe('ws-root');
      expect(registrations[0]?.dependencies_summary).toMatchObject({ direct: 2 });
    });

    it('Rspack: context = apps/web', async () => {
      await new Promise<void>((resolveRun, reject) => {
        rspack(
          {
            mode: 'production',
            context: web,
            entry: join(web, 'index.js'),
            devtool: 'source-map',
            output: { path: join(web, 'dist-rspack') },
            plugins: [bugseeRspackPlugin(options())],
          },
          (err, stats) =>
            (err ?? stats?.hasErrors()) ? reject(err ?? stats?.toString()) : resolveRun(),
        );
      });
      expect(registrations).toHaveLength(1);
      expect(registrations[0]?.package_id).toBe('ws-root');
      expect(registrations[0]?.dependencies_summary).toMatchObject({ direct: 2 });
      expect(notices.some((n) => n.includes('read from package "web"'))).toBe(true);
    });

    it('Rspack with the DEFAULT context (the cwd = the workspace root), output under apps/web, projectRoot unset: the app keeps its own list', async () => {
      const cwd = process.cwd();
      process.chdir(repo);
      try {
        await new Promise<void>((resolveRun, reject) => {
          rspack(
            {
              mode: 'production',
              entry: join(web, 'index.js'),
              devtool: 'source-map',
              output: { path: join(web, 'dist-default-context') },
              plugins: [
                bugseeRspackPlugin(options({ projectRoot: undefined, appVersion: '8.8.8' })),
              ],
            },
            (err, stats) =>
              (err ?? stats?.hasErrors()) ? reject(err ?? stats?.toString()) : resolveRun(),
          );
        });
      } finally {
        process.chdir(cwd);
      }
      expect(registrations).toHaveLength(1);
      expect(registrations[0]?.package_id).toBe('web');
      expect(registrations[0]?.dependencies_summary).toMatchObject({ direct: 2 });
      expect(notices.filter((n) => n.includes('dependency list is read from'))).toEqual([]);
    });
  },
);
