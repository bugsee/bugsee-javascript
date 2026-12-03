// Real SvelteKit 3 + @sveltejs/adapter-cloudflare 9 on REAL workerd (via `wrangler dev`, local mode).
//
// Adapter 9 hands a handler NO `event.platform`, so @bugsee/sveltekit/edge must reach a request-scoped
// `waitUntil` through the built-in `cloudflare:workers` module. Unit tests mock that module; this proves the
// REAL combination builds, boots on workerd and captures: a thrown endpoint is reported inside the edge context
// and its bundle reaches the collector. Scope, honestly: `wrangler dev` keeps a long-lived isolate, so this is NOT
// an I/O-freeze proof of `waitUntil` (that lives in instrumentation-tests/test/sveltekit-edge-waituntil.e2e.ts,
// Miniflare `dispatchFetch`). What it does pin: without a context from the `cloudflare:workers` loader (verified
// by hand with the loader disabled) the incident is not uploaded at all, and the SDK's "no waitUntil" warning
// (which a working import must not emit) is absent from the worker log.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNoContractViolations } from '@bugsee/e2e-kit';
import { strFromU8, unzipSync } from '@bugsee/util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type MockCollector, startMockCollector } from './collector';

const appDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const cfDir = join(appDir, 'cloudflare');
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
async function probeUntilUp(url: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return true;
    } catch {
      // not up yet
    }
    await sleep(300);
  }
  return false;
}

describe('@bugsee/sveltekit/edge — real SvelteKit 3 + adapter-cloudflare 9 (workerd)', () => {
  let collector: MockCollector;
  let worker: ChildProcess;
  let workerLog = '';
  const port = 3740;
  const base = `http://127.0.0.1:${port}`;

  beforeAll(async () => {
    collector = await startMockCollector();
    const env = {
      ...process.env,
      BUGSEE_ENDPOINT: collector.url,
      WRANGLER_SEND_METRICS: 'false',
      CI: 'true',
    };
    const build = spawnSync(bin('vite'), ['build'], { cwd: cfDir, env, encoding: 'utf8' });
    if (build.status !== 0) throw new Error(`vite build failed:\n${build.stdout}\n${build.stderr}`);

    worker = spawn(
      bin('wrangler'),
      [
        'dev',
        '--config',
        '.svelte-kit/cloudflare/worker/wrangler.json',
        '--port',
        String(port),
        '--inspector-port',
        '0',
      ],
      // detached: wrangler spawns workerd as a child, so the whole group is killed (SIGKILL of wrangler alone
      // leaks workerd, which keeps the port).
      { cwd: cfDir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
    );
    const onData = (d: Buffer) => {
      workerLog += d;
    };
    worker.stdout?.on('data', onData);
    worker.stderr?.on('data', onData);
    if (!(await probeUntilUp(`${base}/`, 90_000)))
      throw new Error(`wrangler dev did not come up:\n${workerLog}`);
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

  it('captures a thrown endpoint on real adapter-cloudflare 9 + workerd and uploads its bundle', async () => {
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
    // The real cloudflare:workers import worked, so the SDK's "no waitUntil" warning must not have fired.
    expect(workerLog).not.toContain('[bugsee] sveltekit/edge');
  });

  it('emits nothing that violates the upload contract', () => {
    assertNoContractViolations(collector);
  });
});
