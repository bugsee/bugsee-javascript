// `Bun.serve({ error })` in a REAL Bun process (#698). The application's own `error` callback is a recovery path the SDK can see:
// the report for a throwing fetch handler is filed AFTER the callback settles: handled when it answered with a Response, unhandled
// when it threw, rejected, or was absent. Exactly ONE report each, including when the callback itself fails. Scenario:
// `runNativeServerErrorScenario` in `app/scenario.ts`. Bun only: no other runtime has a native serve to instrument.
import { assertNoContractViolations, parseBundles, readJson } from '@bugsee/e2e-kit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type MockCollector, startMockCollector } from './collector';
import { type RuntimeTarget, runScenarioProcess, runtimeTargets } from './runtimes';

const targets = runtimeTargets().filter(
  (t): t is RuntimeTarget & { bin: string } => t.bin !== undefined && t.name === 'bun',
);
if (targets.length === 0) {
  console.warn('[e2e] bun unavailable - Bun.serve error-callback recovery NOT verified');
}

describe.each(targets)('Bun.serve({ error }) recovery - $name', (target) => {
  let collector: MockCollector;
  beforeEach(async () => {
    collector = await startMockCollector();
  });
  afterEach(async () => {
    await collector.close();
  });

  const run = async (variant: string) => {
    const result = await runScenarioProcess(
      target,
      collector.url,
      'native-server-error',
      { BUGSEE_E2E_VARIANT: variant },
      30_000,
    );
    expect(result.timedOut, `process never exited:\n${result.stderr}`).toBe(false);
    expect(result.exitCode, result.stderr).toBe(0);
    assertNoContractViolations(collector);
    const all = parseBundles(collector);
    // ANY second report (a rethrown error filed again under another summary) fails, not just one carrying this summary
    expect(all.map((b) => (b.request as { summary?: string }).summary)).toEqual([
      `e2e bun serve error ${variant}`,
    ]);
    const ours = all.filter(
      (b) => (b.request as { summary?: string }).summary === `e2e bun serve error ${variant}`,
    );
    return ours;
  };

  it.each([
    ['returns', true],
    ['returns-async', true],
    ['returns-string', false],
    ['abort', false],
    ['rethrows', false],
    ['rethrows-async', false],
    ['throws', false],
    ['rejects', false],
    ['none', false],
  ] as const)(
    'callback %s: ONE report, handled=%s',
    async (variant, handled) => {
      const ours = await run(variant);
      expect(ours, `reports for ${variant}`).toHaveLength(1);
      const bundle = ours[0] as (typeof ours)[number];
      expect(readJson<{ handled: boolean }>(bundle as never, 'crash.json').handled).toBe(handled);
      // filed inside the request's context although the callback ran outside it
      expect(typeof (bundle.request as { context_id?: string }).context_id).toBe('string');
    },
    60_000,
  );
});
