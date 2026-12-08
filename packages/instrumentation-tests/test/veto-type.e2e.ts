// A `before` that drops ONE report type, with the application's `catch (e) { logException(e); throw e }`, in a REAL process (node and
// bun). Owner rule: only an explicit null from `before` vetoes THAT report (round 15, finding 2). A vetoed logged ERROR must not silence
// the crash the same object turns out to be (it did: nothing reached the collector); a vetoed CRASH upgrade leaves the logged error
// standing. Scenario: `runVetoTypeScenario` in `app/scenario.ts`. The browser engines are covered by `catch-log-rethrow.browser.e2e.ts`.
import { assertNoContractViolations, parseBundles, readJson } from '@bugsee/e2e-kit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type MockCollector, startMockCollector } from './collector';
import { type RuntimeTarget, runScenarioProcess, runtimeTargets } from './runtimes';

const targets = runtimeTargets().filter(
  (t): t is RuntimeTarget & { bin: string } => t.bin !== undefined,
);

interface Request {
  type: string;
  summary: string;
  source?: { mechanism?: string };
}

describe.each(targets)('a type-gated veto in a real process - $name', (target) => {
  let collector: MockCollector;
  beforeEach(async () => {
    collector = await startMockCollector();
  });
  afterEach(async () => {
    await collector.close();
  });

  const run = async (vetoed: 'error' | 'crash') => {
    const result = await runScenarioProcess(
      target,
      collector.url,
      'veto-type',
      { BUGSEE_E2E_VETO: vetoed },
      30_000,
    );
    expect(result.timedOut, `process never exited:\n${result.stderr}`).toBe(false);
    expect(result.stdout).toContain(`e2e veto-type armed ${vetoed}`);
    expect(result.exitCode, result.stderr).toBe(1); // the rethrow is uncaught: the process ends as Node would end it
    const bundles = parseBundles(collector);
    assertNoContractViolations(collector);
    return { result, bundles };
  };

  it('the logged ERROR vetoed: the uncaught crash of the same object is filed, through `before`', async () => {
    const { result, bundles } = await run('error');
    expect(result.stdout).toContain('e2e veto-type before error');
    expect(result.stdout).toContain('e2e veto-type before crash');
    expect(
      bundles.map((b) => {
        const r = b.request as Request;
        return [r.type, r.source?.mechanism, r.summary];
      }),
    ).toEqual([['crash', 'uncaught', 'e2e veto-type error']]);
    expect(readJson<{ handled: boolean }>(bundles[0] as never, 'crash.json').handled).toBe(false);
  }, 60_000);

  it('the CRASH vetoed: the logged error stands (its crash upgrade dropped), ONE report', async () => {
    const { result, bundles } = await run('crash');
    expect(result.stdout).toContain('e2e veto-type before error');
    expect(result.stdout).toContain('e2e veto-type before crash');
    expect(
      bundles.map((b) => {
        const r = b.request as Request;
        return [r.type, r.source?.mechanism, r.summary];
      }),
    ).toEqual([['error', 'programmatic', 'e2e veto-type crash']]);
  }, 60_000);
});
