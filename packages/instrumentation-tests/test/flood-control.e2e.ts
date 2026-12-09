// Flood control of detected reports in a REAL process (node and bun): what reaches the collector, the exit code a supervisor sees,
// and the drop count on the report that ends the process. Scenarios in `app/scenario.ts` (`runFloodScenario`).
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertNoContractViolations,
  type ParsedBundle,
  parseBundles,
  readJson,
} from '@bugsee/e2e-kit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type MockCollector, startMockCollector } from './collector';
import { type RuntimeTarget, runScenarioProcess, runtimeTargets } from './runtimes';
import { judgeBeforeCases } from './support/before-cases-oracle';

const targets = runtimeTargets().filter(
  (t): t is RuntimeTarget & { bin: string } => t.bin !== undefined,
);

interface Request {
  summary?: string;
  description?: string;
}
interface Crash {
  exception: {
    name?: string;
    reason?: string;
    frames?: Array<{ trace?: string; user?: boolean; hidden?: boolean }>;
  };
}

const requestOf = (bundle: ParsedBundle): Request => bundle.request as Request;
const reasonOf = (bundle: ParsedBundle): string | undefined =>
  readJson<Crash>(bundle, 'crash.json').exception.reason;
/** What the backend groups a crash by: its exception name, reason and grouping location (the first shown user frame, else the first). */
const signatureOf = (bundle: ParsedBundle): string => {
  const { name, reason, frames = [] } = readJson<Crash>(bundle, 'crash.json').exception;
  const shown = frames.filter((f) => f.hidden !== true);
  return JSON.stringify([name, reason, (shown.find((f) => f.user) ?? shown[0])?.trace]);
};
// The resolved onError message (a runtime may print the error over several lines, with its source: `beyond \d+` is never the source).
const floodErrors = (stderr: string): number =>
  [...stderr.matchAll(/Bugsee flood control: dropping [a-z ]+ beyond \d+ per \d+ ms/g)].length;

describe.each(targets)('flood control in a real process - $name', (target) => {
  let collector: MockCollector;
  beforeEach(async () => {
    collector = await startMockCollector();
  });
  afterEach(async () => {
    await collector.close();
  });

  it('120 distinct non-fatal rejections send 100 (the hourly cap); the uncaught throw that ends the process is sent, exits 1, and says what was dropped', async () => {
    const result = await runScenarioProcess(target, collector.url, 'flood-fatal', {}, 60_000);
    expect(result.timedOut, `process never exited:\n${result.stderr}`).toBe(false);
    expect(result.stdout).toContain('e2e flood-warn armed');
    expect(result.stdout).toContain('e2e flood dispatched 120');
    expect(result.exitCode, result.stderr).toBe(1);
    const bundles = parseBundles(collector);
    const rejections = bundles.filter((b) => /^e2e flood rejection \d+$/.test(reasonOf(b) ?? ''));
    const fatal = bundles.filter((b) => reasonOf(b) === 'e2e fatal after the flood');
    expect(rejections).toHaveLength(100);
    expect(fatal).toHaveLength(1);
    expect(bundles).toHaveLength(101);
    expect(floodErrors(result.stderr), result.stderr).toBe(1); // the cap, told once
    expect(requestOf(fatal[0] as ParsedBundle).description ?? '').toContain(
      'Not sent (flood control): 20 detected reports since the previous detected report sent.',
    );
  }, 90_000);

  it("with the DEFAULT policy ('preserve') the first rejection still ends the process: exit 1, that one report", async () => {
    const result = await runScenarioProcess(target, collector.url, 'flood-preserve', {}, 60_000);
    expect(result.timedOut, `process never exited:\n${result.stderr}`).toBe(false);
    expect(result.stdout).toContain('e2e flood-preserve armed');
    expect(result.exitCode, result.stderr).toBe(1);
    const bundles = parseBundles(collector);
    expect(bundles.map(reasonOf)).toEqual(['e2e flood rejection 0']);
    // All 120 rejections reach the SDK in the tick before the exit. Only the first is exempt (it ends the process); the other 119 are
    // limited like any rejection, so past the hourly cap of 100 they are dropped, and that is told at most once.
    expect(floodErrors(result.stderr), result.stderr).toBeLessThanOrEqual(1);
  }, 90_000);

  // The rejection hook once recorded a call site for only the first 200 rejections a minute: the rest were located by a marker frame,
  // so one bug signed two ways and flood control let through a burst of each.
  it('300 identical stackless rejections from one site: ONE signature, at most its burst of 5 reports', async () => {
    const result = await runScenarioProcess(target, collector.url, 'origin-flood', {}, 60_000);
    expect(result.timedOut, `process never exited:\n${result.stderr}`).toBe(false);
    expect(result.stdout).toContain('e2e origin-flood dispatched 300');
    expect(result.exitCode, result.stderr).toBe(0);
    assertNoContractViolations(collector);
    const flood = parseBundles(collector).filter((b) => reasonOf(b) === 'e2e stackless flood');
    const signatures = new Set(flood.map(signatureOf));
    expect([...signatures], JSON.stringify([...signatures])).toHaveLength(1);
    expect([...signatures][0]).toContain('rejectsStacklessFromOneSite');
    expect(flood.length).toBeGreaterThanOrEqual(1);
    expect(flood.length).toBeLessThanOrEqual(5);
  }, 90_000);

  // `ReportHandler.before` FAILS OPEN (owner decision 2026-12-06, Android-canonical): only an explicit null vetoes.
  // Round 13: a scrubbing `before` that returns something broken never sends what it scrubbed (`judgeBeforeCases`, the leak oracle).
  it('a `before` that throws, is async, returns undefined / {} / an array, deletes the report, or scrubs and breaks a field: each sent once, told once, nothing scrubbed sent; null still vetoes', async () => {
    const result = await runScenarioProcess(target, collector.url, 'before-fail-open', {}, 60_000);
    expect(result.timedOut, `process never exited:\n${result.stderr}`).toBe(false);
    expect(result.stdout).toContain('e2e before-fail-open armed');
    expect(result.exitCode, result.stderr).toBe(0);
    assertNoContractViolations(collector);
    // Each `[bugsee onError]` line is one call (a runtime may print the error over several lines).
    judgeBeforeCases(parseBundles(collector), result.stderr.split('[bugsee onError]').slice(1));
  }, 90_000);

  describe('an interval that throws every millisecond: only the FIRST fatal report is exempt', () => {
    let dataDir: string;
    beforeEach(() => {
      dataDir = mkdtempSync(join(tmpdir(), 'bugsee-storm-'));
    });
    afterEach(() => {
      rmSync(dataDir, { recursive: true, force: true });
    });

    it('sends the fatal report and at most a per-signature burst after it, then exits 1', async () => {
      const result = await runScenarioProcess(
        target,
        collector.url,
        'fatal-storm',
        { BUGSEE_E2E_DATADIR: dataDir },
        60_000,
      );
      expect(result.timedOut, `process never exited:\n${result.stderr}`).toBe(false);
      expect(result.stdout).toContain('e2e fatal-storm armed');
      expect(result.exitCode, result.stderr).toBe(1);
      const storm = parseBundles(collector).filter((b) => reasonOf(b) === 'e2e storm');
      // 1 exempt + the per-signature budget (5); without the latch every throw in the 3 s flush window was exempt (hundreds).
      expect(storm.length).toBeGreaterThanOrEqual(1);
      expect(storm.length).toBeLessThanOrEqual(6);
      // The repeats, told at most once (bun's timers stop re-arming a throwing interval sooner, so it may never reach the budget).
      expect(floodErrors(result.stderr), result.stderr).toBeLessThanOrEqual(1);
    }, 90_000);

    it('offline: the incident markers left on disk are bounded the same way', async () => {
      const result = await runScenarioProcess(
        target,
        collector.url,
        'fatal-storm',
        { BUGSEE_E2E_DATADIR: dataDir, BUGSEE_E2E_PHASE: 'offline' },
        60_000,
      );
      expect(result.timedOut, `process never exited:\n${result.stderr}`).toBe(false);
      expect(result.exitCode, result.stderr).toBe(1);
      // An admitted report leaves an incident marker until its bundle is durably staged in pending/ (then the marker is retired):
      // either way, one per admitted report. Without the latch every throw in the flush window was admitted.
      const incidents = instanceFiles(dataDir, 'incidents');
      const pending = instanceFiles(dataDir, 'pending');
      const listing = [...incidents, ...pending].join('\n');
      expect(incidents.length + pending.length, listing).toBeGreaterThanOrEqual(1);
      expect(incidents.length, listing).toBeLessThanOrEqual(6);
      expect(pending.length, listing).toBeLessThanOrEqual(6);
      expect(collector.uploads).toHaveLength(0);
    }, 90_000);
  });
});

/** Every file under `<dataDir>/<instance>/<sub>/` (`incidents`: the recovery markers; `pending`: the staged bundles). */
function instanceFiles(dataDir: string, sub: 'incidents' | 'pending'): string[] {
  return readdirSync(dataDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .flatMap((d) => {
      const dir = join(dataDir, d.name, sub);
      return existsSync(dir)
        ? readdirSync(dir, { recursive: true, withFileTypes: true })
            .filter((f) => f.isFile())
            .map((f) => join(f.parentPath, f.name))
        : [];
    });
}
