// #649 — profile.json `debugIds` of a BUNDLED app run under `--enable-source-maps`, in a REAL node/bun process.
//
// The bundle is built by esbuild (map kept on disk) and stamped the way `bugsee-cli sourcemaps inject` does (the runtime stub and
// the `//# debugId=` tail appended after the whole bundle). Under `--enable-source-maps` the stub's registration is mapped to the
// ORIGINAL source file, so the registration verifier (#185) rejects it and no registration joins; a profile frame is never
// remapped, so it names the generated script, whose own stamp is the only way to join it (node: measured; Bun does not remap the
// registration, so there it joins through the registration and this runs as a parity check of the same observable result). Not the same-path tsx scenario of
// `instrumentation.e2e.ts`: here the stamped file is a separate bundle the app `require`s.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type ParsedBundle, parseBundles, readJson } from '@bugsee/e2e-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMockCollector } from './collector';
import { type RuntimeTarget, runScenarioProcess, runtimeTargets } from './runtimes';

const DEBUG_ID = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
const pkgRoot = fileURLToPath(new URL('..', import.meta.url));

/** The stub `bugsee-cli sourcemaps inject` appends (registers `Error().stack` -> debug-id). */
const STUB = `;!function(){try{var e="undefined"!=typeof window?window:"undefined"!=typeof global?global:"undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:{},n=(new e.Error).stack;n&&(e._bugseeDebugIds=e._bugseeDebugIds||{},e._bugseeDebugIds[n]="${DEBUG_ID}")}catch(e){}}();`;

interface Profile {
  nodes: { callFrame: { functionName: string; url: string } }[];
  debugIds?: Record<string, string>;
}

const targets = runtimeTargets().filter(
  (t): t is RuntimeTarget & { bin: string } => t.bin !== undefined,
);

describe.each(targets)('profile.json debugIds under --enable-source-maps — $name', (target) => {
  let dir: string;
  const roots = { stamped: '', unstamped: '' };

  function build(root: string, stamp: boolean): void {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'dist'));
    writeFileSync(
      join(root, 'src', 'spin.js'),
      'export function spin(ms) {\n  const end = Date.now() + ms;\n  let acc = 0;\n  while (Date.now() < end) acc += Math.sqrt(acc + 1);\n  return acc;\n}\n',
    );
    const bundle = join(root, 'dist', 'app.js');
    execFileSync(
      join(pkgRoot, 'node_modules', '.bin', 'esbuild'),
      [
        join(root, 'src', 'spin.js'),
        '--bundle',
        '--platform=node',
        '--format=cjs',
        '--sourcemap', // the map stays on disk: the runtime maps stacks
        `--outfile=${bundle}`,
        '--log-level=warning',
      ],
      { stdio: 'inherit' },
    );
    if (stamp) {
      const source = readFileSync(bundle, 'utf8').replace(/\n$/, '');
      // the stub and the id comment LAST, after the whole bundle (bugsee-cli inject)
      writeFileSync(bundle, `${source}\n${STUB}\n//# debugId=${DEBUG_ID}\n`);
    }
  }

  async function profileOf(root: string): Promise<{ profile: Profile; bundle: ParsedBundle }> {
    const collector = await startMockCollector();
    try {
      const result = await runScenarioProcess(
        target,
        collector.url,
        'profile-stamp',
        {
          BUGSEE_E2E_BUNDLE: join(root, 'dist', 'app.js'),
          BUGSEE_E2E_APP_ROOT: root,
          NODE_OPTIONS: '--enable-source-maps',
        },
        90_000,
      );
      expect(result.exitCode, result.stderr).toBe(0);
      const bundle = parseBundles(collector).find((b) => b.files['profile.json'] !== undefined);
      expect(
        bundle,
        'no profile.json: ' +
          JSON.stringify(parseBundles(collector).map((b) => Object.keys(b.files))) +
          result.stderr +
          result.stdout,
      ).toBeDefined();
      return {
        bundle: bundle as ParsedBundle,
        profile: readJson<Profile>(bundle as ParsedBundle, 'profile.json'),
      };
    } finally {
      await collector.close();
    }
  }

  beforeAll(() => {
    // realpath: macOS tmpdir is a symlink, and the frame url is the real path
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'bugsee-profile-stamp-')));
    roots.stamped = join(dir, 'stamped');
    roots.unstamped = join(dir, 'unstamped');
    build(roots.stamped, true);
    build(roots.unstamped, false);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('a stamped script the profile references gets a debugIds entry keyed by its frame url', async () => {
    const { profile } = await profileOf(roots.stamped);
    const bundleUrls = [
      ...new Set(
        profile.nodes.map((n) => n.callFrame.url).filter((url) => url.endsWith('dist/app.js')),
      ),
    ];
    expect(bundleUrls, 'the profile references the bundle').toEqual(['./dist/app.js']);
    expect(profile.debugIds?.['./dist/app.js']).toBe(DEBUG_ID);
    // every key IS a url some frame carries (the join is exact equality)
    const urls = new Set(profile.nodes.map((n) => n.callFrame.url));
    for (const key of Object.keys(profile.debugIds ?? {})) expect(urls.has(key)).toBe(true);
  }, 120_000);

  it('an unstamped bundle gets no entry (nothing is invented)', async () => {
    const { profile } = await profileOf(roots.unstamped);
    expect(profile.nodes.some((n) => n.callFrame.url.endsWith('dist/app.js'))).toBe(true);
    expect(profile.debugIds?.['./dist/app.js']).toBeUndefined();
  }, 120_000);
});
