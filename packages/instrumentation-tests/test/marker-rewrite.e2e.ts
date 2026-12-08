// A process SIGKILLed while the node marker store re-stores legacy markers (origin/main named a marker file after whatever id a `before`
// returned: `order:42`, which no report id can take). Each is written under a deterministic fresh key, atomically, then its old file is
// removed: a kill between the two steps leaves both, and a kill inside the write leaves a temp file. Whatever the kills leave, the next
// launch's recovery uploads every incident exactly once (a random fresh key once gave 3000 markers 3001 uploads). Real node and bun
// processes, the REAL store, the REAL `recoverReports`.
// Round 14: the kill BETWEEN the two steps is DETERMINISTIC (the child kills itself in the store's `afterRestore` seam), so the case
// is exercised on every run; a short random-kill smoke keeps the kills inside the atomic write covered (temp files) without
// asserting that a timer landed anywhere in particular. Recovery's exactly-once check runs in both, always.
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  type Bundle,
  createFileChunkBackend,
  createInMemoryChunkStorage,
  createReportingRequest,
  encodeRequestForMarker,
  legacyMarkerKey,
  recoverReports,
} from '@bugsee/core';
import { createNodeReportMarkerStore } from '@bugsee/node-utils';
import type { EnvironmentEnvelope } from '@bugsee/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type RuntimeTarget, runtimeTargets } from './runtimes';

const targets = runtimeTargets().filter(
  (t): t is RuntimeTarget & { bin: string } => t.bin !== undefined,
);
const child = fileURLToPath(new URL('../app/marker-rewrite-child.ts', import.meta.url));

const BATCH = 60;
/** Where the deterministic kills land: the first, a middle and the last re-store of a batch. */
const KILL_AT = [1, 17, BATCH];
/** The random-kill smoke: a few rounds of timer kills (they land anywhere, inside the atomic write too). */
const SMOKE_ROUNDS = 8;

const environment: EnvironmentEnvelope = {
  platform: { type: 'node', version: '20' },
  runtime: { type: 'node', version: '' },
  sdk: { version: '1.0.0', type: 'javascript' },
};

/**
 * The command that runs the child IN ONE PROCESS. Not the `tsx` CLI for node: it runs the script in a second node process, which a
 * SIGKILL of the CLI leaves running, still rewriting the directory while the next child and the recovery read it.
 */
const command = (
  target: RuntimeTarget & { bin: string },
  dir: string,
  killAt?: number,
): [string, string[]] => {
  const extra = [child, dir, ...(killAt === undefined ? [] : [String(killAt)])];
  return target.name === 'node'
    ? [process.execPath, ['--import', createRequire(import.meta.url).resolve('tsx/esm'), ...extra]]
    : [target.bin, [...target.baseArgs, ...extra]];
};

/**
 * Run the child on `dir`: it kills itself between the two steps of its `killAt`-th re-store, or (no `killAt`) is SIGKILLed `delayMs`
 * after it says `go`. Whether it was killed before it finished listing.
 */
function killMidList(
  target: RuntimeTarget & { bin: string },
  dir: string,
  delayMs: number,
  killAt?: number,
) {
  return new Promise<boolean>((resolve, reject) => {
    const [bin, args] = command(target, dir, killAt);
    const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    proc.stdout.on('data', (d) => {
      out += d;
      if (killAt === undefined && out.includes('go\n') && !proc.killed) {
        setTimeout(() => proc.kill('SIGKILL'), delayMs);
      }
    });
    proc.stderr.on('data', (d) => {
      err += d;
    });
    proc.on('error', reject);
    proc.on('exit', (code, signal) => {
      if (signal !== 'SIGKILL' && code !== 0) reject(new Error(`child failed (${code}):\n${err}`));
      else resolve(!out.includes('listed'));
    });
  });
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Top `dir` up to a batch of legacy markers; returns the new `seeded` count. */
function topUp(dir: string, seeded: number): number {
  const legacyLeft = readdirSync(dir).filter((name) => name.startsWith('order:')).length;
  let next = seeded;
  for (let i = legacyLeft; i < BATCH; i++, next++) {
    const id = `order:${next}`;
    const request = createReportingRequest({
      source: { type: 'crash' },
      id,
      summary: `inc ${next}`,
    });
    writeFileSync(
      join(dir, `${id}.marker`),
      JSON.stringify({
        generation: 1,
        request: encodeRequestForMarker(request),
        attributes: {},
        userIdentifier: null,
      }),
    );
  }
  return next;
}

/** How many legacy files are left beside their re-stored copy (a kill between the two steps). */
function bothLeftIn(dir: string): number {
  const names = new Set(readdirSync(dir));
  return [...names].filter(
    (name) =>
      name.startsWith('order:') && names.has(`${legacyMarkerKey(name.slice(0, -7))}.marker`),
  ).length;
}

/** The next launch: recover `dir` with the REAL store and `recoverReports`; every incident uploaded exactly once, nothing left. */
async function expectEachUploadedOnce(dir: string, seeded: number, run: string): Promise<void> {
  const uploads: string[] = [];
  const told: unknown[] = [];
  await recoverReports({
    backend: createFileChunkBackend(createInMemoryChunkStorage(), {
      generation: 999,
      cleanOtherGenerations: false,
    }),
    currentGeneration: 999,
    markers: createNodeReportMarkerStore(dir, (e) => told.push(e)),
    context: () => ({
      appToken: 't',
      environment,
      clock: { wallNow: () => 0, monotonicNow: () => 0 },
      fileName: () => 'b.zip',
    }),
    uploadPipeline: {
      enqueue: async (bundle: Bundle) => {
        uploads.push(String(bundle.request.summary));
        return { ok: true };
      },
    },
    onError: (e) => told.push(e),
  });
  expect(uploads, run).toHaveLength(seeded);
  expect(new Set(uploads).size, run).toBe(seeded);
  expect(told, run).toEqual([]);
  expect(readdirSync(dir), run).toEqual([]); // every marker settled, every old file and temp file gone
}

describe.each(
  targets,
)('legacy markers re-stored by a process SIGKILLed mid-rewrite - $name', (target) => {
  it(`killed BETWEEN the two steps of re-store ${KILL_AT.join(', ')} (the store's seam): the next launch uploads every incident, each once`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-marker-kill-'));
    dirs.push(dir);
    let seeded = 0;
    let bothLeft = 0;
    for (const at of KILL_AT) {
      seeded = topUp(dir, seeded);
      expect(await killMidList(target, dir, 0, at), `kill at ${at}`).toBe(true);
      const left = bothLeftIn(dir);
      expect(left, `kill at ${at}: the copy and its old file`).toBe(1);
      bothLeft += left;
    }
    await expectEachUploadedOnce(
      dir,
      seeded,
      `${seeded} markers, ${bothLeft} left with both files`,
    );
  }, 60_000);

  it(`random kills mid-rewrite (${SMOKE_ROUNDS} rounds, a smoke): the next launch uploads every incident, each once`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bugsee-marker-kill-'));
    dirs.push(dir);
    let seeded = 0;
    let interrupted = 0;
    for (let round = 0; round < SMOKE_ROUNDS; round++) {
      seeded = topUp(dir, seeded);
      if (await killMidList(target, dir, Math.floor(Math.random() * 25))) interrupted++;
    }
    // Where the timers landed is not asserted (the deterministic case above covers between the steps); exactly-once always is.
    await expectEachUploadedOnce(
      dir,
      seeded,
      `${seeded} markers, ${interrupted} kills mid-rewrite`,
    );
  }, 60_000);
});
