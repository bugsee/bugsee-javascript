// Runs under the REAL Bun runtime (`bun test`, the package's `test:e2e`), with Bun's own timers. Round 25 (item 1): round 24 let no
// retry back-off of a report the SDK files itself hold the process, so with no durable queue (capturedDataStore 'memory',
// recover:false) a crash the host survived was LOST when its first attempt failed and the process ended on its own (measured on real
// Bun: 0 uploads, exit in ~50 ms; before round 24 it was delivered after the first back-off). The report's own upload now holds its
// back-offs unless the durable queue has persisted it. Observed through the back-off timer's `hasRef()`; the real-process outcome is
// pinned by the instrumentation e2e (`once-handlers.e2e.ts`, node and bun).
import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import type { HttpTransport } from '@bugsee/core';
import { resetProcessTracker } from '@bugsee/node';
import { launch } from '../src/index';

type Timer = { hasRef(): boolean; unref(): unknown };
const realSetTimeout = globalThis.setTimeout;
const dirs: string[] = [];
afterEach(() => {
  globalThis.setTimeout = realSetTimeout;
  resetProcessTracker();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const emitterProcess = () => {
  const ee = new EventEmitter();
  const exits: unknown[] = [];
  Object.assign(ee, {
    exit: (code?: unknown) => exits.push(code),
    kill: () => {},
    pid: process.pid,
    stderr: { write: () => {} },
    execArgv: [],
  });
  return { ee, exits };
};

// Sessions answer; everything else is a 503: the first attempt fails and the pipeline waits out a back-off (~10 s).
const failing: HttpTransport = async (url) =>
  url.endsWith('/v2/sessions')
    ? {
        status: 200,
        headers: {},
        body: new TextEncoder().encode(JSON.stringify({ access_token: 'access' })),
      }
    : { status: 503, headers: {}, body: new Uint8Array() };

const backoffHeld = async (
  store: 'memory' | 'norecover' | 'disk',
): Promise<boolean | undefined> => {
  const dir = mkdtempSync(join(tmpdir(), 'bugsee-bun-retry-'));
  dirs.push(dir);
  const p = emitterProcess();
  p.ee.once('uncaughtException', () => {}); // the host handles it: no flush, no exit (round 24)
  const client = launch('tok', {
    carrier: {},
    process: p.ee as never,
    ...(store === 'memory' ? { capturedDataStore: 'memory' as const } : { dataDir: dir }),
    ...(store === 'norecover' ? { recover: false } : {}),
    transport: failing,
    captureNetwork: false,
    detectHangs: false,
    profiling: false,
    instrumentIncomingRequests: false,
  });
  const backoffs: Timer[] = [];
  globalThis.setTimeout = ((cb: () => void, ms?: number) => {
    const handle = realSetTimeout(cb, ms);
    if ((ms ?? 0) >= 5_000 && ms !== 30_000) backoffs.push(handle as unknown as Timer);
    return handle;
  }) as typeof setTimeout;
  p.ee.emit('uncaughtException', new Error('host survived'));
  for (let i = 0; i < 500 && backoffs.length === 0; i += 1) {
    await new Promise((resolve) => realSetTimeout(resolve, 10));
  }
  globalThis.setTimeout = realSetTimeout;
  // On disk the attempt does not wait for the durable write: the back-off is held until the write lands, then let go. Sample the
  // settled state, not the first moment (a slow CI disk answered `true` there). Memory-only bundles must stay held throughout.
  for (let i = 0; i < 200 && backoffs[0]?.hasRef() === true; i += 1) {
    await new Promise((resolve) => realSetTimeout(resolve, 10));
  }
  const held = backoffs[0]?.hasRef();
  for (const timer of backoffs) timer.unref(); // the test's own cleanup: never hold the test runner
  expect(p.exits).toEqual([]);
  await client.stop(50);
  return held;
};

test("capturedDataStore 'memory' (no durable queue): the back-off holds the process", async () => {
  expect(await backoffHeld('memory')).toBe(true);
});

test('recover:false (no durable queue, though on disk): the back-off holds the process', async () => {
  expect(await backoffHeld('norecover')).toBe(true);
});

test('the default disk store (durable queue): the back-off does not hold the process', async () => {
  expect(await backoffHeld('disk')).toBe(false);
});
