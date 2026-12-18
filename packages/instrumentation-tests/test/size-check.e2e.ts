// #405 — the size-check gate, end to end: a REAL Vite production build through the REAL @bugsee/vite-plugin, a
// mock collector (a local HTTP server answering `GET /v2/apps/<token>/builds/baseline` the way the appserver
// does), and a fake `bugsee-cli` that records the registration. Only the Rust binary is faked.
//
// Proves each outcome the issue names: the build PASSES, WARNS (prints, still succeeds), FAILS (the bundler build
// rejects with the message), and that "no baseline yet" and "the server is down" never fail it — the latter
// fails only for a user who opted in with `failOnError`.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bugseeVitePlugin } from '@bugsee/vite-plugin';
import { build as viteBuild } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

type Baseline = { artifact_size: number; version?: string; build?: string } | null;

let dir: string;
let collector: Server;
let endpoint: string;
let baseline: Baseline = null;
let respond: 'ok' | 'error' = 'ok';
const lookups: string[] = [];
const saved = { cli: process.env.BUGSEE_CLI_PATH, env: { ...process.env } };

beforeAll(async () => {
  // Settings inherited from the machine must not leak into the default-off and pass cases.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('BUGSEE_SIZE_CHECK_')) {
      delete process.env[key];
    }
  }
  dir = mkdtempSync(join(tmpdir(), 'bugsee-sizecheck-e2e-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@acme/size-e2e' }));
  writeFileSync(
    join(dir, 'entry.ts'),
    `export const filler = ${JSON.stringify('x'.repeat(4000))};\nconsole.log(filler.length);\n`,
  );
  // The fake CLI: records every `upload build` payload, and answers `build size-check` like bugsee-cli 0.10.0 does
  // (the lookup itself still goes to the mock collector below).
  const cli = join(dir, 'fake-bugsee-cli.mjs');
  writeFileSync(
    cli,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
if (argv[0] === 'sourcemaps' && argv[1] === 'inject') {
  // Stamp what the real injector would: a debug-ID on every bundle and its map.
  const id = '3f1d2c4b-8a7e-5d6c-9b0a-1e2f3a4b5c6d';
  for (const name of readdirSync(argv[2])) {
    const file = join(argv[2], name);
    if (name.endsWith('.mjs')) appendFileSync(file, '\\n//# debugId=' + id + '\\n');
    if (name.endsWith('.map')) writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), debugId: id }));
  }
}
if (argv[0] === 'build' && argv[1] === 'size-check') {
  // bugsee-cli 0.10.0 \`build size-check\`, reduced to what these tests pin: GET the baseline from BUGSEE_ENDPOINT with
  // the flags it was given, print the --json verdict, exit 0 / 40 (fail) / 30 (outage, only with --fail-on-error).
  const flag = (name) => { const eq = argv.find((a) => a.startsWith(name + '=')); if (eq) return eq.slice(name.length + 1); const at = argv.indexOf(name); return at === -1 ? undefined : argv[at + 1]; };
  const url = new URL('/v2/apps/' + process.env.BUGSEE_APP_TOKEN + '/builds/baseline', process.env.BUGSEE_ENDPOINT);
  url.searchParams.set('package_id', flag('--package-id'));
  url.searchParams.set('format', flag('--format'));
  if (flag('--build-configuration')) url.searchParams.set('build_configuration', flag('--build-configuration'));
  if (flag('--exclude-uuid')) url.searchParams.set('exclude_uuid', flag('--exclude-uuid'));
  const say = (doc, code) => { console.log(JSON.stringify(doc)); process.exit(code); };
  let build;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error('upload failed: server responded with status ' + response.status + ' — baseline lookup failed (non-2xx or error response)');
    build = (await response.json()).result.build;
  } catch (error) {
    if (argv.includes('--fail-on-error')) { console.error('error: ' + error.message); process.exit(30); }
    say({ verdict: 'skipped', reason: 'baseline_unavailable', message: 'Bugsee size check skipped — baseline unavailable: ' + error.message }, 0);
  }
  if (build === null) say({ verdict: 'skipped', reason: 'no_baseline' }, 0);
  const size = Number(flag('--artifact-size'));
  const base = build.artifact_size;
  const delta = size - base;
  const pct = (delta / base) * 100;
  const bytes = (n) => (Math.abs(n) < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB');
  const gates = [
    ['fail', 'pct', Number(flag('--fail-pct'))], ['fail', 'bytes', Number(flag('--fail-bytes'))],
    ['warn', 'pct', Number(flag('--warning-pct'))], ['warn', 'bytes', Number(flag('--warning-bytes'))],
  ];
  let verdict = 'pass', trigger = null;
  if (delta > 0) {
    for (const [kind, unit, value] of gates) {
      if (value > 0 && (unit === 'pct' ? delta * 100 >= value * base : delta >= value)) {
        verdict = kind; trigger = (kind === 'fail' ? 'fail' : 'warning') + ' threshold ' + (unit === 'pct' ? value + '%' : bytes(value)); break;
      }
    }
  }
  const label = build.version ? 'version ' + build.version + (build.build ? ' (' + build.build + ')' : '') : 'previous build';
  const sign = delta >= 0 ? '+' : '';
  const message = 'Bugsee size check: ' + bytes(base) + ' → ' + bytes(size) + ' (' + sign + (Number.isInteger(pct) ? pct : pct.toFixed(1)) + '%, ' + sign + bytes(delta) + ') vs ' + label + (trigger ? ' — exceeds ' + trigger : '');
  say({ verdict, reason: null, message: verdict === 'warn' ? 'warning: ' + message : message, artifact_size: size, baseline: build, delta_bytes: delta, delta_pct: pct, triggered_by: trigger }, verdict === 'fail' ? 40 : 0);
}
if (argv[0] === 'upload' && argv[1] === 'build') {
  appendFileSync(${JSON.stringify(join(dir, 'registered.log'))}, readFileSync(argv[3], 'utf8') + '\\n');
}
`,
  );
  chmodSync(cli, 0o755);
  process.env.BUGSEE_CLI_PATH = cli;

  // The mock collector. Shape per appserver `builds.service.js#getBaselineBuild` behind the v2 envelope.
  collector = createServer((req, res) => {
    lookups.push(req.url ?? '');
    if (respond === 'error') {
      res.writeHead(503).end('down for maintenance');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: { build: baseline } }));
  });
  await new Promise<void>((done) => collector.listen(0, '127.0.0.1', done));
  endpoint = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((done) => collector.close(done));
  if (saved.cli === undefined) {
    delete process.env.BUGSEE_CLI_PATH;
  } else {
    process.env.BUGSEE_CLI_PATH = saved.cli;
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('BUGSEE_SIZE_CHECK_')) {
      delete process.env[key];
    }
  }
  // Restore what the machine had.
  for (const [key, value] of Object.entries(saved.env)) {
    if (key.startsWith('BUGSEE_SIZE_CHECK_') && value !== undefined) {
      process.env[key] = value;
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

interface Built {
  error?: Error;
  notices: string[];
  /** The registration payloads the fake CLI received, across ALL builds of the test file. */
  registered: {
    uuid?: string;
    artifact_size?: number;
    package_id?: string;
    build_configuration?: string;
  }[];
}

let buildRuns = 0;

async function build(pluginOptions: Record<string, unknown>): Promise<Built> {
  buildRuns += 1;
  const buildRun = buildRuns;
  const notices: string[] = [];
  const outDir = join(dir, `dist-${Math.random().toString(36).slice(2)}`);
  let error: Error | undefined;
  try {
    await viteBuild({
      root: dir,
      logLevel: 'silent',
      configFile: false,
      mode: 'production',
      plugins: [
        bugseeVitePlugin({
          appToken: 'e2e-token',
          appVersion: '2.0.0',
          // Unique per build: the plugin registers one record per lineup per process (a client build claims it), and
          // every call here stands for a separate build run.
          appBuild: `9.${buildRun}`,
          endpoint,
          vcs: false,
          // `always`: vitest runs this under NODE_ENV=test, which Vite reads as a non-production build.
          registerBuild: 'always',
          // The temp project has no lockfile: the dependency list (a separate feature) would add its own notice.
          dependencies: false,
          onError: (e: unknown) => notices.push(`ERR ${String(e)}`),
          onNotice: (message: string) => notices.push(message),
          ...pluginOptions,
        }),
      ],
      build: {
        outDir,
        minify: false,
        sourcemap: true,
        lib: { entry: join(dir, 'entry.ts'), formats: ['es'], fileName: 'out' },
      },
    });
  } catch (caught) {
    error = caught as Error;
  }
  const log = join(dir, 'registered.log');
  const registered = existsSync(log)
    ? readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
  return { ...(error !== undefined ? { error } : {}), notices, registered };
}

/** The real size this build's output measures to: one registration with the gate off. */
async function actualSize(): Promise<number> {
  const probe = await build({});
  const before = probe.registered.length;
  const after = (await build({})).registered;
  expect(after.length).toBe(before + 1);
  return after.at(-1)?.artifact_size as number;
}

describe('size check — real Vite build, mock collector (#405)', () => {
  let size: number;
  beforeAll(async () => {
    size = await actualSize();
    expect(size).toBeGreaterThan(4000);
  });

  const gate = { sizeCheck: { enabled: true, warningPercent: 5, failPercent: 20 } };

  it('is OFF by default: no lookup, however far the size moved', async () => {
    baseline = { artifact_size: 1, version: '0', build: '0' };
    lookups.length = 0;
    const result = await build({});
    expect(result.error).toBeUndefined();
    expect(lookups).toEqual([]);
  });

  it('PASS: within the thresholds the build succeeds silently', async () => {
    baseline = { artifact_size: Math.round(size / 1.02), version: '1.9.0', build: '8' };
    const registeredBefore = (await build({ registerBuild: false })).registered.length;
    lookups.length = 0;
    const result = await build(gate);
    expect(result.error).toBeUndefined();
    expect(result.notices).toEqual([]);
    expect(result.registered.length).toBe(registeredBefore + 1);
    expect(lookups).toHaveLength(1);
    // The lookup names this build's lineup, in the shape the appserver expects.
    const url = new URL(lookups[0] as string, endpoint);
    expect(url.pathname).toBe('/v2/apps/e2e-token/builds/baseline');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      package_id: '@acme/size-e2e',
      format: 'js',
      build_configuration: 'production',
      // The build about to be registered is never its own baseline (a CI re-run of a failed build).
      exclude_uuid: expect.any(String),
    });
    expect(url.searchParams.get('exclude_uuid')).toBe(result.registered.at(-1)?.uuid);
  });

  it('WARN: past a warning threshold it prints, and the build still succeeds and registers', async () => {
    baseline = { artifact_size: Math.round(size / 1.1), version: '1.9.0', build: '8' };
    const registeredBefore = (await build({ registerBuild: false })).registered.length;
    const result = await build(gate);
    expect(result.error).toBeUndefined();
    expect(result.notices).toHaveLength(1);
    expect(result.notices[0]).toMatch(
      /^\[bugsee\] Bugsee size check: [\d.]+ (B|KB) → [\d.]+ (B|KB) \(\+[\d.]+%, \+[\d.]+ (B|KB)\) vs version 1\.9\.0 \(8\) — exceeds warning threshold 5%$/,
    );
    expect(result.registered.length).toBe(registeredBefore + 1);
  });

  it('FAIL: past a fail threshold the bundler build rejects with the message, after registering', async () => {
    baseline = { artifact_size: Math.round(size / 1.5), version: '1.9.0', build: '8' };
    const registeredBefore = (await build({ registerBuild: false })).registered.length;
    const result = await build(gate);
    expect(result.error).toBeInstanceOf(Error);
    expect(result.error?.message).toMatch(
      /Bugsee size check: .* → .* \(\+\d+(\.\d)?%, \+.*\) vs version 1\.9\.0 \(8\) — exceeds fail threshold 20%/,
    );
    expect(result.error?.message).toContain('BugseeSizeCheckError');
    expect(result.registered.length).toBe(registeredBefore + 1);
  });

  it('FAIL by absolute bytes alone', async () => {
    baseline = { artifact_size: size - 100 };
    const result = await build({ sizeCheck: { enabled: true, failBytes: 100 } });
    expect(result.error?.message).toMatch(/exceeds fail threshold 100 B/);
  });

  it('is driven by BUGSEE_SIZE_CHECK_* alone, and an option wins over them', async () => {
    baseline = { artifact_size: Math.round(size / 1.5) };
    process.env.BUGSEE_SIZE_CHECK_ENABLED = 'true';
    process.env.BUGSEE_SIZE_CHECK_FAIL_PCT = '20';
    try {
      expect((await build({})).error?.message).toMatch(/exceeds fail threshold 20%/);
      // The option beats the variable: a 90% gate this growth does not reach.
      expect((await build({ sizeCheck: { failPercent: 90 } })).error).toBeUndefined();
    } finally {
      delete process.env.BUGSEE_SIZE_CHECK_ENABLED;
      delete process.env.BUGSEE_SIZE_CHECK_FAIL_PCT;
    }
  });

  it('a shrunk artifact never triggers', async () => {
    baseline = { artifact_size: size * 3 };
    lookups.length = 0;
    const result = await build({ sizeCheck: { enabled: true, failPercent: 0.1, failBytes: 1 } });
    expect(result.error).toBeUndefined();
    expect(result.notices).toEqual([]);
    expect(lookups).toHaveLength(1); // it DID compare; shrinking just never triggers
  });

  it('NO BASELINE (a first build): it skips without a word and the build succeeds', async () => {
    baseline = null;
    lookups.length = 0;
    const result = await build(gate);
    expect(result.error).toBeUndefined();
    expect(result.notices).toEqual([]);
    expect(lookups).toHaveLength(1);
  });

  it('SERVER ERROR (HTTP 503): it warns that it skipped, and the build succeeds', async () => {
    respond = 'error';
    try {
      baseline = { artifact_size: 1 };
      const result = await build(gate);
      expect(result.error).toBeUndefined();
      expect(result.notices).toEqual([
        '[bugsee] size check skipped: the baseline lookup failed (server responded with status 503)',
      ]);
    } finally {
      respond = 'ok';
    }
  });

  it('SERVER DOWN (connection refused): it warns that it skipped, and the build succeeds', async () => {
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, '127.0.0.1', done));
    const dead = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
    await new Promise((done) => closed.close(done));
    const registeredBefore = (await build({ registerBuild: false })).registered.length;
    const result = await build({ ...gate, endpoint: dead });
    expect(result.error).toBeUndefined();
    expect(result.notices).toHaveLength(1);
    expect(result.notices[0]).toMatch(
      /^\[bugsee\] size check skipped: the baseline lookup failed \(/,
    );
    // The build was still registered: Bugsee being down for the lookup costs nothing else.
    expect(result.registered.length).toBe(registeredBefore + 1);
  });

  it('SERVER DOWN with failOnError (the user opted in): the build fails', async () => {
    respond = 'error';
    try {
      const registeredBefore = (await build({ registerBuild: false })).registered.length;
      const result = await build({ ...gate, failOnError: true });
      expect(result.error?.message).toMatch(/size check baseline lookup failed \(.*503/);
      expect(result.registered.length).toBe(registeredBefore + 1); // registered first, then stopped
    } finally {
      respond = 'ok';
    }
  });

  it('failOnError does not make a first build (no baseline) fail', async () => {
    baseline = null;
    expect((await build({ ...gate, failOnError: true })).error).toBeUndefined();
  });

  it('registerBuild: false registers nothing, so nothing is looked up or checked', async () => {
    baseline = { artifact_size: 1 };
    lookups.length = 0;
    const result = await build({ ...gate, registerBuild: false });
    expect(result.error).toBeUndefined();
    expect(lookups).toEqual([]);
  });
});
