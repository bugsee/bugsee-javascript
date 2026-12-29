// Real SvelteKit 3 + @sveltejs/adapter-cloudflare 9 and 10 on REAL workerd (local mode): adapter 9 via
// `wrangler dev`, adapter 10 (no wrangler config, `cloudflare.config.ts`) via `vite preview`.
//
// Both adapters hand a handler NO `event.platform`, so @bugsee/sveltekit/edge must reach a request-scoped
// `waitUntil` through the built-in `cloudflare:workers` module. Unit tests mock that module; this is a smoke that
// the REAL combination builds, boots on workerd and works end to end: a thrown endpoint is reported by
// `handleErrorWithBugsee` (mechanism `http-error`) and its bundle reaches the collector. Scope, honestly: it does
// NOT prove `waitUntil` (both servers keep a long-lived isolate, and the fixture sets no AsyncLocalStorage, so
// per-request context attributes are not asserted either); the `waitUntil` freeze proof is
// instrumentation-tests/test/sveltekit-edge-waituntil.e2e.ts (Miniflare `dispatchFetch`). The worker log is
// only checked for the absence of the SDK's own "no waitUntil" warning, a best-effort signal.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNoContractViolations } from '@bugsee/e2e-kit';
import { strFromU8, unzipSync } from '@bugsee/util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type MockCollector, startMockCollector } from './collector';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = (name: string) => join(appDir, 'node_modules', '.bin', name);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(200);
  }
  return predicate();
}
// An OS-assigned free port. A fixed port let ANY listener on it (a concurrent gate in another worktree, a
// leaked workerd from an aborted run) answer the readiness probe while OUR server died with "Address
// already in use": the throw then hit a foreign worker whose bundles go to a different collector, i.e.
// "no bundle reached the collector".
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}
// `state` makes readiness mean "OUR worker is up": a server that exited (e.g. lost a port race) fails fast
// instead of letting a foreign listener satisfy the probe.
async function probeUntilUp(
  url: string,
  timeoutMs: number,
  state: () => 'pending' | 'ready' | 'dead',
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (state() === 'dead') return false;
    try {
      if (state() === 'ready' && (await fetch(url, { signal: AbortSignal.timeout(5_000) })).ok)
        return true;
    } catch {
      // not up yet
    }
    await sleep(300);
  }
  return false;
}

const adapters = [
  {
    adapter: 9,
    dir: 'cloudflare9',
    command: 'wrangler',
    args: (port: string) => [
      'dev',
      '--config',
      '.svelte-kit/cloudflare/worker/wrangler.json',
      '--port',
      port,
      '--ip',
      '127.0.0.1', // the address freePort checked and `base` targets
      '--inspector-port',
      '0',
    ],
    ready: (port: string) => new RegExp(`Ready on http://[^\\s]*:${port}\\b`),
  },
  {
    adapter: 10,
    dir: 'cloudflare',
    command: 'vite',
    args: (port: string) => ['preview', '--port', port, '--strictPort', '--host', '127.0.0.1'],
    ready: (port: string) => new RegExp(`http://127\\.0\\.0\\.1:${port}\\b`),
  },
];

describe.each(
  adapters,
)('@bugsee/sveltekit/edge — real SvelteKit 3 + adapter-cloudflare $adapter (workerd)', (target) => {
  const cfDir = join(appDir, target.dir);
  let collector: MockCollector;
  let worker: ChildProcess;
  let workerLog = '';
  let base = '';

  beforeAll(async () => {
    collector = await startMockCollector();
    const env = {
      ...process.env,
      BUGSEE_ENDPOINT: collector.url,
      WRANGLER_SEND_METRICS: 'false',
      CI: 'true',
      FORCE_COLOR: '0', // the readiness line is matched as plain text
      NO_COLOR: '1',
      WRANGLER_LOG: 'log', // the readiness line is logged at info level; a caller's error/none would hide it
    };
    const build = spawnSync(bin('vite'), ['build'], { cwd: cfDir, env, encoding: 'utf8' });
    if (build.status !== 0) throw new Error(`vite build failed:\n${build.stdout}\n${build.stderr}`);

    // Picked AFTER the (slow, synchronous) build so the free-to-bind window is as short as possible.
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    worker = spawn(
      bin(target.command),
      target.args(String(port)),
      // detached: the server spawns workerd as a child, so the whole group is killed (SIGKILL of the server alone
      // leaks workerd, which keeps the port).
      { cwd: cfDir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
    );
    const onData = (d: Buffer) => {
      workerLog += d;
    };
    let exited: string | undefined;
    worker.once('close', (code, signal) => {
      exited = `exit code ${code}, signal ${signal}`;
    });
    worker.once('error', (e) => {
      exited = `spawn error: ${String(e)}`;
    });
    // Ready = OUR server announced OUR port AND is still alive; a foreign listener cannot satisfy that.
    const ready = () => target.ready(String(port)).test(workerLog);
    worker.stdout?.on('data', onData);
    worker.stderr?.on('data', onData);
    if (
      !(await probeUntilUp(`${base}/`, 90_000, () =>
        exited !== undefined ? 'dead' : ready() ? 'ready' : 'pending',
      ))
    )
      throw new Error(
        `${target.command} did not come up (${exited ?? 'timed out'}):\n${workerLog}`,
      );
  });

  afterAll(async () => {
    if (worker?.pid !== undefined) {
      try {
        process.kill(-worker.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    await collector?.close();
  });

  it('captures a thrown endpoint on real adapter-cloudflare + workerd and uploads its bundle', async () => {
    const res = await fetch(`${base}/api/boom`);
    expect(res.status).toBe(500);

    const got = await waitFor(() => collector.uploads.length > 0, 30_000);
    expect(got, `no bundle reached the collector\n${workerLog}`).toBe(true);

    const bundles = collector.uploads.map((u) => {
      const files = unzipSync(u.body) as Record<string, Uint8Array>;
      return { files, request: JSON.parse(strFromU8(files['request.json'] as Uint8Array)) };
    });
    const errorBundle = bundles.find(
      (b) => (b.request as { source?: { mechanism?: string } }).source?.mechanism === 'http-error',
    );
    expect(errorBundle, 'a bundle reported with mechanism http-error').toBeDefined();
    const text = Object.values((errorBundle as (typeof bundles)[number]).files)
      .map((f) => strFromU8(f))
      .join('\n');
    expect(text).toContain('e2e sveltekit cf boom');
    // #697: the worker app wires `handleErrorWithBugsee()` with no handler of its own, and the server survived: an unhandled error, never a crash.
    const crash = JSON.parse(
      strFromU8((errorBundle as (typeof bundles)[number]).files['crash.json'] as Uint8Array),
    ) as { handled: boolean };
    expect(crash.handled).toBe(false);
    expect((errorBundle as { request: { type?: string } }).request.type).toBe('error'); // an error, not a crash report
    // The real cloudflare:workers import worked, so the SDK's "no waitUntil" warning must not have fired.
    expect(workerLog).not.toContain('[bugsee] sveltekit/edge');
  });

  it('emits nothing that violates the upload contract', () => {
    assertNoContractViolations(collector);
  });
});
