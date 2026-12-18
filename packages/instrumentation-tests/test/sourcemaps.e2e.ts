// SM8 — the source-map plugin e2e. Drives the REAL @bugsee/vite-plugin writeBundle hook against a REAL
// (fake) `bugsee-cli` subprocess and a REAL build-output directory on disk. Proves the whole chain end to
// end — resolve the binary → spawn `sourcemaps inject` → spawn `debug-files upload` → delete client maps —
// exercising the actual child_process spawn + fs the unit tests could only mock. Only the Rust binary is
// faked (a tiny node script that records its argv + token). Also asserts the runtime debug-ID attach.
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveBuildUuid, ownPackageVersion } from '@bugsee/bundler-plugin-core';
import { applyDebugIds, formatStack, parseV8Stack, type StackFrame } from '@bugsee/core';
import { bugseeVitePlugin } from '@bugsee/vite-plugin';
import { afterEach, describe, expect, it } from 'vitest';

/** Extract the callable writeBundle hook from an unplugin-produced Vite plugin. */
function writeBundleHook(plugin: unknown): (output: { dir: string }) => Promise<void> {
  const one = Array.isArray(plugin) ? plugin[0] : plugin;
  const hook = (one as { writeBundle: unknown }).writeBundle;
  // unplugin may expose the hook as a bare function or as { handler }.
  const fn = typeof hook === 'function' ? hook : (hook as { handler: unknown }).handler;
  return fn as (output: { dir: string }) => Promise<void>;
}

describe('@bugsee source-maps — plugin drives bugsee-cli (e2e, fake binary)', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    delete process.env.BUGSEE_CLI_PATH;
  });

  it('at writeBundle: spawns vcs-metadata → inject → upload with the right argv/token, then deletes the client .map', async () => {
    dir = mkdtempSync(join(tmpdir(), 'bugsee-sm-e2e-'));
    const outDir = join(dir, 'dist');
    mkdirSync(outDir);
    writeFileSync(join(outDir, 'app.js'), 'console.log(1)\n//# sourceMappingURL=app.js.map');
    writeFileSync(join(outDir, 'app.js.map'), '{"version":3,"sources":[],"debugId":"e2e-id"}');

    // A fake `bugsee-cli`: records each invocation's argv + token to a log, exits 0.
    const logPath = join(dir, 'cli.log');
    const cliPath = join(dir, 'fake-bugsee-cli.mjs');
    writeFileSync(
      cliPath,
      `#!/usr/bin/env node\nimport { appendFileSync } from 'node:fs';\n` +
        `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv: process.argv.slice(2), token: process.env.BUGSEE_APP_TOKEN, endpoint: process.env.BUGSEE_ENDPOINT }) + '\\n');\n`,
    );
    chmodSync(cliPath, 0o755);
    process.env.BUGSEE_CLI_PATH = cliPath;

    const plugin = bugseeVitePlugin({
      appToken: 'e2e-tok',
      appVersion: '1.2.3',
      appBuild: '99',
      endpoint: 'https://api.e2e.test',
    });
    await writeBundleHook(plugin)({ dir: outDir });

    const lines = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { argv: string[]; token?: string; endpoint?: string });

    // 1) probe the commit, 2) inject, 3) upload — in that order.
    //
    // The probe is FIRST and that is not incidental: the metadata it resolves is the build's identity,
    // and it has to exist before the upload that will eventually carry it. It shells out to the same
    // `bugsee-cli vcs-metadata` the Android Gradle plugin uses rather than reimplementing git detection
    // in JavaScript — a fourth implementation is the one that drifts.
    expect(lines[0]?.argv).toEqual(['vcs-metadata', '--working-dir', process.cwd()]);

    expect(lines[1]?.argv).toEqual(['sourcemaps', 'inject', outDir]);

    // The upload argv carries no VCS metadata: it is collected and echoed on the result, but there is
    // no field for it in the upload protocol yet. This assertion is
    // what will fail, deliberately, on the day one is added — and it is also the assertion that
    // catches a flag appearing or disappearing, which is why it lists the argv in full.
    expect(lines[2]?.argv).toEqual([
      'debug-files',
      'upload',
      outDir,
      '--type',
      'sourcemaps',
      '--version',
      '1.2.3',
      '--build',
      '99',
      '--allow-empty',
    ]);
    // token + endpoint forwarded via env (never on argv).
    expect(lines[2]?.token).toBe('e2e-tok');
    expect(lines[2]?.endpoint).toBe('https://api.e2e.test');
    // The probe is NOT given the app token. It is a local git query and needs no credentials, so
    // handing them to it would expose them to one more subprocess for nothing.
    expect(lines[0]?.token).toBeUndefined();
    expect(lines.flatMap((l) => l.argv)).not.toContain('e2e-tok');

    // client .map deleted (privacy default); the .js kept.
    expect(existsSync(join(outDir, 'app.js.map'))).toBe(false);
    expect(existsSync(join(outDir, 'app.js'))).toBe(true);

    // Exactly three: this build is not a release one (no `configResolved`, and vitest runs under
    // NODE_ENV=test), so it must NOT register a build — a fourth call here would mean every dev build
    // in the wild creates a build record.
    expect(lines).toHaveLength(3);
  });

  it('registers a RELEASE build after the upload, from the bundles the upload stamped', async () => {
    dir = mkdtempSync(join(tmpdir(), 'bugsee-reg-e2e-'));
    // The package that built this output — the nearest package.json ABOVE it. Written here so the
    // lookup is answered inside the test's own directory, not by whatever sits above the temp dir.
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@acme/e2e-web' }));
    const outDir = join(dir, 'dist');
    mkdirSync(outDir);
    // As `sourcemaps inject` leaves a bundle: the runtime stub, then the id comment, LAST. The fake
    // binary below does not stamp anything, so the stamp is written as the real one would have.
    const debugId = '3f1d2c4b-8a7e-5d6c-9b0a-1e2f3a4b5c6d';
    const bundle = `console.log(1)\n;!function(){}();\n//# debugId=${debugId}\n//# sourceMappingURL=app.js.map`;
    writeFileSync(join(outDir, 'app.js'), bundle);
    writeFileSync(join(outDir, 'app.js.map'), `{"version":3,"sources":[],"debugId":"${debugId}"}`);

    // Records argv + token, and — for `upload build` — the payload file's CONTENT, captured while the
    // file still exists (the plugin removes it once the CLI returns).
    const logPath = join(dir, 'cli.log');
    const cliPath = join(dir, 'fake-bugsee-cli.mjs');
    writeFileSync(
      cliPath,
      `#!/usr/bin/env node\nimport { appendFileSync, readFileSync } from 'node:fs';\n` +
        `const argv = process.argv.slice(2);\n` +
        `const at = argv.indexOf('--payload-json');\n` +
        `const payload = at === -1 ? undefined : JSON.parse(readFileSync(argv[at + 1], 'utf8'));\n` +
        `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv, token: process.env.BUGSEE_APP_TOKEN, endpoint: process.env.BUGSEE_ENDPOINT, payload }) + '\\n');\n` +
        // `bugsee-cli build-env machine-label` prints the machine the registration is labelled with.
        `if (argv[0] === 'build-env') console.log('e2e-runner');\n`,
    );
    chmodSync(cliPath, 0o755);
    process.env.BUGSEE_CLI_PATH = cliPath;

    const plugin = bugseeVitePlugin({
      appToken: 'e2e-tok',
      appVersion: '2.0.0',
      appBuild: '7',
      endpoint: 'https://api.e2e.test',
      vcs: false,
    });
    // The DEFAULT setting (`registerBuild: 'release'`), made release by the bundler itself — exactly
    // as `vite build` resolves its config before writing anything.
    const one = (Array.isArray(plugin) ? plugin[0] : plugin) as unknown as {
      configResolved: (c: { isProduction: boolean; mode: string }) => void;
    };
    one.configResolved({ isProduction: true, mode: 'production' });
    await writeBundleHook(plugin)({ dir: outDir });

    const lines = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map(
        (l) =>
          JSON.parse(l) as { argv: string[]; token?: string; endpoint?: string; payload?: unknown },
      );

    // inject → upload → machine label → register. Registration LAST: it runs after the maps were deleted, which
    // it can because it reads the ids from the bundles.
    expect(lines.map((l) => l.argv.slice(0, 2))).toEqual([
      ['sourcemaps', 'inject'],
      ['debug-files', 'upload'],
      ['build-env', 'machine-label'],
      ['upload', 'build'],
    ]);
    const register = lines[3] as (typeof lines)[number];
    // Register-only: no artefact, and nothing but the payload file on argv.
    expect(register.argv.slice(2, 3)).toEqual(['--payload-json']);
    expect(register.argv[4]).toBe('--json');
    expect(register.argv).toHaveLength(5);
    expect(register.token).toBe('e2e-tok');
    expect(register.endpoint).toBe('https://api.e2e.test');

    expect(register.payload).toEqual({
      uuid: deriveBuildUuid([debugId], {
        packageId: '@acme/e2e-web',
        version: '2.0.0',
        build: '7',
        configuration: 'production',
      }),
      format: 'js',
      package_id: '@acme/e2e-web',
      version: '2.0.0',
      build: '7',
      build_configuration: 'production',
      // The raw bytes of what the build shipped: the bundle, and NOT its source map.
      artifact_size: Buffer.byteLength(bundle),
      // Provenance: the CLI's machine label, this plugin, the bundler's own signal (this test drives `configResolved`
      // by hand, so no bundler version is known and none is invented), and the Node the build ran on.
      build_metadata: {
        machine: 'e2e-runner',
        plugin_version: ownPackageVersion(),
        build_sdk_version: `node ${process.versions.node}`,
      },
    });
    // The token is in the child's environment, never in the file written to disk.
    expect(JSON.stringify(register.payload)).not.toContain('e2e-tok');
    // ...and that file is gone.
    expect(existsSync(register.argv[3] as string)).toBe(false);
    // The maps were still deleted first — registration did not hold them back.
    expect(existsSync(join(outDir, 'app.js.map'))).toBe(false);
  });

  type DepsFile = { dependencies: { name: string; group: string }[] };

  it('a release build sends the dependency list from the lockfile next to it (npm, a real lockfile)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'bugsee-deps-e2e-'));
    // A REAL package-lock.json (npm 11) and its manifest, as the package that built this output would have.
    const fixture = join(
      dirname(fileURLToPath(import.meta.url)),
      '../../bundler-plugin-core/test/fixtures/lockfiles/npm11-single',
    );
    copyFileSync(join(fixture, 'package.json'), join(dir, 'package.json'));
    copyFileSync(join(fixture, 'package-lock.json'), join(dir, 'package-lock.json'));
    const outDir = join(dir, 'dist');
    mkdirSync(outDir);
    const debugId = '3f1d2c4b-8a7e-5d6c-9b0a-1e2f3a4b5c6d';
    writeFileSync(join(outDir, 'app.js'), `console.log(1)\n//# debugId=${debugId}\n`);

    // Captures the `--deps` file while the CLI would still be able to read it (it is removed afterwards).
    const logPath = join(dir, 'cli.log');
    const cliPath = join(dir, 'fake-bugsee-cli.mjs');
    writeFileSync(
      cliPath,
      `#!/usr/bin/env node\nimport { appendFileSync, readFileSync } from 'node:fs';\n` +
        `const argv = process.argv.slice(2);\n` +
        `const read = (f) => { const at = argv.indexOf(f); return at === -1 ? undefined : JSON.parse(readFileSync(argv[at + 1], 'utf8')); };\n` +
        `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv, payload: read('--payload-json'), deps: read('--deps') }) + '\\n');\n`,
    );
    chmodSync(cliPath, 0o755);
    process.env.BUGSEE_CLI_PATH = cliPath;

    const plugin = bugseeVitePlugin({
      appToken: 'e2e-tok',
      appVersion: '2.0.0',
      appBuild: '7',
      endpoint: 'https://api.e2e.test',
      vcs: false,
    });
    const one = (Array.isArray(plugin) ? plugin[0] : plugin) as unknown as {
      configResolved: (c: { isProduction: boolean; mode: string }) => void;
    };
    one.configResolved({ isProduction: true, mode: 'production' });
    await writeBundleHook(plugin)({ dir: outDir });

    const register = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map(
        (l) =>
          JSON.parse(l) as { argv: string[]; payload: Record<string, unknown>; deps: DepsFile },
      )
      .find((l) => l.argv[0] === 'upload' && l.argv[1] === 'build');
    expect(register?.argv).toContain('--deps');
    const names = (register?.deps.dependencies ?? []).map((d) => d.name);
    // The scope stays inside `name` (the worker queries OSV with it verbatim); `group` is empty for npm.
    expect(names).toContain('@sindresorhus/is');
    expect(names).toContain('debug');
    expect(register?.deps.dependencies.every((d) => d.group === '')).toBe(true);
    expect(register?.deps).toMatchObject({
      schema_version: 1,
      collection_config: { scope: 'runtime' },
    });
    expect(register?.payload.dependencies_summary).toMatchObject({
      total: register?.deps.dependencies.length,
    });
  });

  it('sends the build timings: the summary in the payload, the sidecar through --timings (#402)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'bugsee-timings-e2e-'));
    const outDir = join(dir, 'dist');
    mkdirSync(outDir);
    const debugId = '3f1d2c4b-8a7e-5d6c-9b0a-1e2f3a4b5c6d';
    writeFileSync(
      join(outDir, 'app.js'),
      `console.log(1)\n;!function(){}();\n//# debugId=${debugId}\n//# sourceMappingURL=app.js.map`,
    );
    writeFileSync(join(outDir, 'app.js.map'), `{"version":3,"sources":[],"debugId":"${debugId}"}`);
    // The fake binary captures the payload AND the timings sidecar while they still exist on disk.
    const logPath = join(dir, 'cli.log');
    const cliPath = join(dir, 'fake-bugsee-cli.mjs');
    writeFileSync(
      cliPath,
      `#!/usr/bin/env node\nimport { appendFileSync, readFileSync } from 'node:fs';\n` +
        `const argv = process.argv.slice(2);\n` +
        `const read = (flag) => { const at = argv.indexOf(flag); return at === -1 ? undefined : JSON.parse(readFileSync(argv[at + 1], 'utf8')); };\n` +
        `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv, payload: read('--payload-json'), timings: read('--timings') }) + '\\n');\n`,
    );
    chmodSync(cliPath, 0o755);
    process.env.BUGSEE_CLI_PATH = cliPath;

    const plugin = bugseeVitePlugin({
      appToken: 'e2e-tok',
      appVersion: '2.0.0',
      appBuild: '7',
      vcs: false,
    });
    const hooks = (Array.isArray(plugin) ? plugin[0] : plugin) as unknown as {
      configResolved: (c: { isProduction: boolean; mode: string }) => void;
      buildStart: () => void;
      buildEnd: () => void;
    };
    hooks.configResolved({ isProduction: true, mode: 'production' });
    hooks.buildStart();
    await new Promise((r) => setTimeout(r, 20));
    hooks.buildEnd();
    await writeBundleHook(plugin)({ dir: outDir });

    const lines = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map(
        (l) =>
          JSON.parse(l) as {
            argv: string[];
            payload?: { build_metadata?: { timings?: Record<string, number> } };
            timings?: {
              schema_version: number;
              build_started_at_ms: number;
              wall_clock_ms: number;
              tasks: Array<{ path: string; category: string; start_ms: number; end_ms: number }>;
            };
          },
      );
    const register = lines.find((l) => l.argv[0] === 'upload') as (typeof lines)[number];
    expect(register.argv).toContain('--timings');
    const sidecar = register.timings;
    expect(sidecar?.schema_version).toBe(1);
    // The graph the Rollup hooks observed, then the plugin's own inject/upload phase (complete by registration).
    expect(sidecar?.tasks.map((t) => [t.path, t.category])).toEqual([
      ['build:transform', 'transform'],
      ['bugsee:sourcemaps', 'bugsee'],
    ]);
    const [transform, own] = sidecar?.tasks as NonNullable<typeof sidecar>['tasks'];
    expect(transform?.start_ms).toBe(0);
    expect(transform?.end_ms).toBeGreaterThanOrEqual(15);
    expect(own?.start_ms).toBeGreaterThanOrEqual(transform?.end_ms as number);
    expect(sidecar?.wall_clock_ms).toBe(own?.end_ms);
    const summary = register.payload?.build_metadata?.timings;
    expect(summary?.transform_ms).toBe((transform?.end_ms as number) - 0);
    // the upload is in the sidecar only
    expect(summary?.bugsee_ms).toBeUndefined();
    // the summary's total stops where the upload starts; the sidecar's wall clock runs to its end
    expect(summary?.total_ms).toBe(transform?.end_ms);
  });

  it.each([
    ['fail', 40, true],
    ['warn', 0, false],
  ] as const)('the size check runs through `bugsee-cli build size-check` and a %s verdict maps to its exit code (#438)', async (verdict, exitCode, buildFails) => {
    dir = mkdtempSync(join(tmpdir(), 'bugsee-size-e2e-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@acme/e2e-web' }));
    const outDir = join(dir, 'dist');
    mkdirSync(outDir);
    const debugId = '3f1d2c4b-8a7e-5d6c-9b0a-1e2f3a4b5c6d';
    const bundle = `console.log(1)\n//# debugId=${debugId}\n`;
    writeFileSync(join(outDir, 'app.js'), bundle);

    // The fake answers `build size-check` as bugsee-cli 0.10.0 does: JSON verdict on stdout, the human line
    // on stderr, exit 40 for a fail. Every other call just succeeds.
    const logPath = join(dir, 'cli.log');
    const cliPath = join(dir, 'fake-bugsee-cli.mjs');
    const doc = {
      verdict,
      reason: null,
      message: `Bugsee size check: 1.0 KB → 2.0 KB (+100%, +1.0 KB) vs version 1 (1) — exceeds ${verdict} threshold 10%`,
      delta_bytes: 1024,
      delta_pct: 100,
      triggered_by: `${verdict} threshold 10%`,
    };
    writeFileSync(
      cliPath,
      `#!/usr/bin/env node\nimport { appendFileSync } from 'node:fs';\n` +
        `const argv = process.argv.slice(2);\n` +
        `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv, token: process.env.BUGSEE_APP_TOKEN }) + '\\n');\n` +
        `if (argv[0] === 'build') { console.log(${JSON.stringify(JSON.stringify(doc))}); console.error('size line'); process.exit(${exitCode}); }\n`,
    );
    chmodSync(cliPath, 0o755);
    process.env.BUGSEE_CLI_PATH = cliPath;

    const plugin = bugseeVitePlugin({
      appToken: 'e2e-tok',
      appVersion: '3.0.0',
      // One registration per lineup per process: each case needs its own.
      appBuild: `size-${verdict}`,
      endpoint: 'https://api.e2e.test',
      vcs: false,
      sizeCheck: { enabled: true, warningPercent: 10, failPercent: 10 },
    });
    const one = (Array.isArray(plugin) ? plugin[0] : plugin) as unknown as {
      configResolved: (c: { isProduction: boolean; mode: string }) => void;
    };
    one.configResolved({ isProduction: true, mode: 'production' });
    const run = writeBundleHook(plugin)({ dir: outDir });
    if (buildFails) {
      await expect(run).rejects.toThrow(/exceeds fail threshold 10%/);
    } else {
      await run;
    }

    const lines = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { argv: string[]; token?: string });
    const sizeLines = lines.filter((l) => l.argv[0] === 'build');
    expect(sizeLines).toHaveLength(1);
    const args = (sizeLines[0] as (typeof lines)[number]).argv;
    const at = (flag: string) => args[args.indexOf(flag) + 1];
    expect(args.slice(0, 2)).toEqual(['build', 'size-check']);
    expect(args).toContain('--package-id=@acme/e2e-web');
    expect(at('--format')).toBe('js');
    expect(at('--artifact-size')).toBe(String(Buffer.byteLength(bundle)));
    expect(at('--warning-pct')).toBe('10');
    expect(at('--fail-pct')).toBe('10');
    expect(at('--exclude-uuid')).toBe(
      deriveBuildUuid([debugId], {
        packageId: '@acme/e2e-web',
        version: '3.0.0',
        build: `size-${verdict}`,
        configuration: 'production',
      }),
    );
    expect(args).toContain('--json');
    // The token reaches the CLI by environment only.
    expect(sizeLines[0]?.token).toBe('e2e-tok');
    expect(args.join(' ')).not.toContain('e2e-tok');
    // The build is registered whatever the verdict was.
    expect(lines.some((l) => l.argv[0] === 'upload' && l.argv[1] === 'build')).toBe(true);
  });

  it('runtime: a report stack carries the debugId a bundle registered via _bugseeDebugIds', () => {
    const g = globalThis as { _bugseeDebugIds?: Record<string, string> };
    const prev = g._bugseeDebugIds;
    g._bugseeDebugIds = { 'Error\n    at reg (https://cdn/app.js:1:1)': 'e2e-debug-id' };
    try {
      const frames: StackFrame[] = parseV8Stack('Error\n    at handler (https://cdn/app.js:42:9)');
      applyDebugIds(frames, { parseStack: parseV8Stack });
      expect(formatStack(frames)).toContain('debugId=e2e-debug-id');
    } finally {
      if (prev === undefined) delete g._bugseeDebugIds;
      else g._bugseeDebugIds = prev;
    }
  });
});
