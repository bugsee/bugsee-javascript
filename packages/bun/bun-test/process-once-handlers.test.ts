// Runs under the REAL Bun runtime (`bun test`, the package's `test:e2e`). Round 23: the process policy decided "does the host handle
// this?" INSIDE its own listener; a host listener added with `once` / `prependOnceListener` before launch had run and removed itself by
// then, so the SDK exited 1 on an exception or a rejection the host had handled and re-raised a SIGTERM the host was shutting down on.
// Bun's own EventEmitter is used for the process here (its once-removal, its prepend order, its `newListener`); the REAL-process paths
// are pinned by the instrumentation e2e (`once-handlers.e2e.ts`, node and bun).
import { afterEach, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { createMemoryCaptureStore } from '@bugsee/core';
import { resetProcessTracker } from '@bugsee/node';
import { launch } from '../src/index';

const dirs: string[] = [];
const stops: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
  resetProcessTracker();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const emitterProcess = () => {
  const ee = new EventEmitter();
  const exits: unknown[] = [];
  const kills: unknown[][] = [];
  const written: string[] = [];
  Object.assign(ee, {
    exit: (code?: unknown) => exits.push(code),
    kill: (...args: unknown[]) => kills.push(args),
    pid: process.pid,
    stderr: { write: (text: string) => written.push(text) },
    execArgv: [],
  });
  return { ee, exits, kills, written };
};
const start = (ee: EventEmitter) => {
  const dir = mkdtempSync(join(tmpdir(), 'bugsee-bun-once-'));
  dirs.push(dir);
  const client = launch('tok', {
    carrier: {},
    process: ee as never,
    dataDir: dir,
    endpoint: 'http://127.0.0.1:1',
    captureStore: createMemoryCaptureStore({ maxRecordingTimeMs: Number.POSITIVE_INFINITY }),
    captureNetwork: false,
    detectHangs: false,
    profiling: false,
    instrumentIncomingRequests: false,
    shutdownTimeoutMs: 100,
  });
  stops.push(() => client.stop(200));
  return client;
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

for (const [label, add] of [
  ['once', (ee: EventEmitter, event: string, l: () => void) => ee.once(event, l)],
  [
    'prependOnceListener',
    (ee: EventEmitter, event: string, l: () => void) => ee.prependOnceListener(event, l),
  ],
] as const) {
  test(`an uncaught exception the host handled with ${label}: no exit, no print`, async () => {
    const p = emitterProcess();
    add(p.ee, 'uncaughtException', () => {});
    start(p.ee);
    p.ee.emit('uncaughtException', new Error('host handles it'));
    await settle();
    expect(p.exits).toEqual([]);
    expect(p.written.join('')).toBe('');
  });

  test(`an unhandled rejection the host handled with ${label}: no exit, no print`, async () => {
    const p = emitterProcess();
    add(p.ee, 'unhandledRejection', () => {});
    start(p.ee);
    p.ee.emit('unhandledRejection', new Error('host handles it'), Promise.resolve());
    await settle();
    expect(p.exits).toEqual([]);
    expect(p.written.join('')).toBe('');
  });

  test(`a SIGTERM the host handled with ${label} is not re-raised`, () => {
    const p = emitterProcess();
    add(p.ee, 'SIGTERM', () => {});
    start(p.ee);
    p.ee.emit('SIGTERM', 'SIGTERM');
    expect(p.kills).toEqual([]);
  });
}

// Round 24: after the host's once handler handled the first signal, both Bugsee handlers stood down and the recording sentinel stayed
// as the ONLY listener: it swallowed the next signal (measured on real Bun: exit 0 after "graceful done", uninstrumented 143/130/129).
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  for (const when of ['before', 'after'] as const) {
    test(`${signal} twice, host once handler added ${when} launch: nothing of Bugsee is left for the second`, () => {
      const p = emitterProcess();
      const hostRan: string[] = [];
      if (when === 'before') p.ee.once(signal, () => hostRan.push('host'));
      start(p.ee);
      if (when === 'after') p.ee.once(signal, () => hostRan.push('host'));
      p.ee.emit(signal, signal);
      expect(hostRan).toEqual(['host']);
      expect(p.kills).toEqual([]);
      expect(p.ee.listenerCount(signal)).toBe(0);
      expect(p.ee.emit(signal, signal)).toBe(false); // a real process meets the runtime's default
    });
  }
}

// Round 24 (6a): each emit is recorded anew: the host's once handler handled the first exception, the second is nobody's.
test('a second uncaught exception after the host once handler handled the first still exits 1', async () => {
  const p = emitterProcess();
  p.ee.once('uncaughtException', () => {});
  start(p.ee);
  p.ee.emit('uncaughtException', new Error('handled'));
  await settle();
  expect(p.exits).toEqual([]);
  p.ee.emit('uncaughtException', new Error('nobody handles this one'));
  await settle();
  expect(p.exits).toEqual([1]);
});

// Round 24 (item 2), a RECORDED LIMIT: a prependOnceListener and an exception in the same synchronous turn reach the host's listener
// before the sentinel is back in front: the SDK sees no host handler and keeps the runtime's outcome (exit 1).
test('a prependOnceListener and an exception in the same synchronous turn: exit 1 (recorded limit)', async () => {
  const p = emitterProcess();
  start(p.ee);
  const hostSaw: unknown[] = [];
  p.ee.prependOnceListener('uncaughtException', (e: unknown) => hostSaw.push(e));
  p.ee.emit('uncaughtException', new Error('same turn'));
  expect(hostSaw).toHaveLength(1);
  await settle();
  expect(p.exits).toEqual([1]);
});

test('with NO host handler node’s outcome is kept: exit 1, and SIGTERM re-raised once', async () => {
  const a = emitterProcess();
  const client = start(a.ee);
  a.ee.emit('uncaughtException', new Error('nobody handles it'));
  await settle();
  expect(a.exits).toEqual([1]);
  await client.stop(200);
  stops.length = 0;
  const c = emitterProcess();
  start(c.ee);
  c.ee.emit('SIGTERM', 'SIGTERM');
  expect(c.kills).toEqual([[process.pid, 'SIGTERM']]);
});
