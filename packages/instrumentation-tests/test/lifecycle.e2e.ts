// Process-lifecycle e2e. Both claims here are about what a REAL process does,
// which is the only place they are observable: whether it exits at all, and with which code. Unit tests
// cover the SDK's logic; a supervisor only ever sees these two facts.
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
    const traces = collector.uploads
      .map((upload) => {
        try {
          const files = unzipSync(upload.body);
          const crash = files['crash.json'];
          return crash === undefined ? '' : strFromU8(crash);
        } catch {
          return '';
        }
      })
      .join('\n');
    expect(traces).toContain('failsToChargeCard');
    expect(traces).toContain('failsToSyncUsers');
    expect(traces).toContain('"origin":"call"');
  }, 40_000);
});
