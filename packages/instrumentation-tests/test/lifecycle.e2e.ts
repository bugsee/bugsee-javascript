// Process-lifecycle e2e. Both claims here are about what a REAL process does,
// which is the only place they are observable: whether it exits at all, and with which code. Unit tests
// cover the SDK's logic; a supervisor only ever sees these two facts.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, unzipSync } from '@bugsee/util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type MockCollector, startMockCollector } from './collector';
import { type RuntimeTarget, runScenarioProcess, runtimeTargets } from './runtimes';

const targets = runtimeTargets().filter(
  (t): t is RuntimeTarget & { bin: string } => t.bin !== undefined,
);

describe.each(targets)('process lifecycle — $name', (target) => {
  let collector: MockCollector;

  beforeAll(async () => {
    collector = await startMockCollector();
  });
  afterAll(async () => {
    await collector.close();
  });

  it('a default launch() does not stop the program from exiting', async () => {
    // The hang watchdog is on by default. Its worker is unref'd at spawn, but attaching the `message`
    // listener re-refs the MessagePort — so every CLI, migration, CI job and cron task that called launch()
    // hung forever. Measured before the fix: still alive at 5 s with an active "MessagePort" handle.
    const result = await runScenarioProcess(target, collector.url, 'exit-clean', {}, 15_000);
    expect(result.timedOut, `process never exited:\n${result.stderr}`).toBe(false);
    expect(result.exitCode, result.stderr).toBe(0);
    // …and the scenario actually RAN. Asserting only the exit code lets a silently no-op'd launch() pass.
    expect(result.stdout).toContain('e2e exit-clean launched');
    expect(result.stdout).toContain('e2e exit-clean work done');
  }, 30_000);

  it('stop() against an unreachable endpoint lets the process exit promptly, and keeps the bundle staged', async () => {
    // Measured before the fix: stop(2000) answered false at 2 s and the process then lived on for ~67 s (node) /
    // ~75 s (bun) — the upload pipeline's retry back-off timers (~10/20/40 s) outlived stop(). The bound below is
    // far from both ends: the fixed process exits within a few seconds of stop, the broken one not before ~10 s
    // past it even on its FIRST back-off, and ~70 s overall.
    const dataDir = mkdtempSync(join(tmpdir(), 'bugsee-stop-unreachable-'));
    try {
      const result = await runScenarioProcess(
        target,
        collector.url,
        'stop-unreachable',
        { BUGSEE_E2E_DATADIR: dataDir },
        30_000,
      );
      expect(result.timedOut, `process outlived stop():\n${result.stdout}\n${result.stderr}`).toBe(
        false,
      );
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain('e2e stop-unreachable launched');
      // stop()'s contract is unchanged: false = the upload could not be delivered within the deadline.
      const stopped = /e2e stop-unreachable stopped drained=(\w+) ms=(\d+)/.exec(result.stdout);
      expect(stopped?.[1]).toBe('false');
      expect(Number(stopped?.[2])).toBeGreaterThanOrEqual(1900);
      // No data loss: the undelivered bundle is still staged in the durable queue for the next launch.
      const staged = readdirSync(dataDir, { recursive: true, encoding: 'utf8' }).filter((p) =>
        /pending[\\/][^\\/]+\.bundle$/.test(p),
      );
      expect(staged).toHaveLength(1);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 45_000);

  it('an unhandled rejection still crashes the process with exit 1', async () => {
    // Registering ANY unhandledRejection listener disables Node's default disposition. A passive reporting
    // listener therefore flipped a crashing service to exit 0, and supervisors/CI read success. The exit
    // code IS the contract here.
    const result = await runScenarioProcess(target, collector.url, 'reject', {}, 20_000);
    expect(result.timedOut, `process never exited:\n${result.stderr}`).toBe(false);
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.stderr).toContain('e2e unhandled rejection');
    expect(result.stdout).toContain('e2e reject armed');
    // …and the SDK actually CAPTURED it. Exit code + stderr alone cannot distinguish `preserve` from
    // `none`: bare Node produces both on its own, so setting the default to 'none' left every assertion
    // green while nothing was reported.
    const reported = collector.uploads.length > 0 || collector.sessions.length > 0;
    expect(reported, 'the SDK reported nothing — exit code alone cannot prove capture').toBe(true);
  }, 30_000);

  it('a string rejection nobody handles is reported at the application function that rejected it', async () => {
    // `Promise.reject('x')` and an executor `reject('x')` carry no stack, so the report used to be "String at Unknown location".
    // The rejection hook records the call site; this proves it end to end in a REAL process on each runtime.
    const result = await runScenarioProcess(target, collector.url, 'reject-string', {}, 25_000);
    expect(result.timedOut, `process never exited:\n${result.stderr}`).toBe(false);
    expect(result.stdout).toContain('e2e reject-string armed');
    const crashes = collector.uploads.flatMap((upload) => {
      try {
        const crash = unzipSync(upload.body)['crash.json'];
        return crash === undefined
          ? []
          : [
              JSON.parse(strFromU8(crash)) as {
                exception: { reason?: string; frames: { trace: string; origin?: string }[] };
              },
            ];
      } catch {
        return [];
      }
    });
    // Each report on its own: the call site is the FIRST frame, it is marked as one, and it names the function that rejected.
    for (const [reason, fn] of [
      ['e2e string rejection', 'failsToChargeCard'],
      ['e2e executor rejection', 'failsToSyncUsers'],
    ] as const) {
      const crash = crashes.find((c) => c.exception.reason === reason);
      expect(crash, `no crash.json for "${reason}"`).toBeDefined();
      expect(crash?.exception.frames[0]?.origin).toBe('call');
      expect(crash?.exception.frames.some((f) => f.trace.includes(fn))).toBe(true);
    }
  }, 40_000);
});
