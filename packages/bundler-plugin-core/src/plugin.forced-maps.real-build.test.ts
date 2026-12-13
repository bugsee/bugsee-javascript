// #449 with REAL Vite 8 (Rolldown) and Vite 7 (Rollup) and the REAL bugsee-cli: the upload fails (nothing listens),
// `failOnError` is off, and the maps the plugin turned on must not be in the output. Maps the user enabled stay.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build as viteBuild } from 'vite';
import { build as vite7Build } from 'vite7';
import { afterAll, describe, expect, it } from 'vitest';
import { bugseeUnplugin } from './plugin';
import { resolveBugseeCli } from './run-cli';

const cli = resolveBugseeCli();
const probe = cli.endsWith('.js')
  ? spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', timeout: 15_000 })
  : spawnSync(cli, ['--version'], { encoding: 'utf8', timeout: 15_000 });
const required = process.env.CI !== undefined || process.env.BUGSEE_REQUIRE_CLI !== undefined;
const describeReal = probe.status === 0 || required ? describe : describe.skip;

const root = mkdtempSync(join(tmpdir(), 'bugsee-forced-vite-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const maps = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.map'));

describeReal('real Vite builds with a failing upload', () => {
  for (const [label, build] of [
    ['Vite 8', viteBuild],
    ['Vite 7', vite7Build],
  ] as const) {
    const run = async (slug: string, sourcemap: boolean | undefined) => {
      const dir = join(root, slug);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'index.js'), "console.log('hello');\n");
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: slug, version: '1.0.0' }));
      const notices: string[] = [];
      await build({
        root: dir,
        logLevel: 'silent',
        configFile: false,
        build: {
          outDir: 'dist',
          lib: { entry: join(dir, 'index.js'), formats: ['es'], fileName: 'out' },
          ...(sourcemap !== undefined ? { sourcemap } : {}),
        },
        plugins: [
          bugseeUnplugin.vite({
            appToken: 'tok',
            endpoint: 'http://127.0.0.1:1',
            vcs: false,
            registerBuild: false,
            failOnError: false,
            onError: () => undefined,
            onNotice: (m: string) => notices.push(m),
          }) as never,
        ],
      });
      return { dist: join(dir, 'dist'), notices };
    };

    it(`${label}: removes the maps the plugin turned on and says the build is not symbolicated`, async () => {
      const { dist, notices } = await run(`forced-${label.replace(' ', '')}`, undefined);
      expect(existsSync(dist)).toBe(true);
      expect(maps(dist)).toEqual([]);
      expect(notices.join('\n')).toContain("won't be symbolicated");
    }, 90_000);

    it(`${label}: keeps the maps the user enabled`, async () => {
      const { dist } = await run(`user-${label.replace(' ', '')}`, true);
      expect(maps(dist).length).toBeGreaterThan(0);
    }, 90_000);
  }
});
