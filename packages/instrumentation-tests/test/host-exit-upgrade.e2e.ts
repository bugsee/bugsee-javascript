// #691: a host `uncaughtException` listener that logs and then ends the process. The SDK filed the exception as a SURVIVING error (a
// host listener exists); when the process dies with a non-zero code before the report was read for upload, it is the crash it was.
// Real node and bun processes on a shared data folder: the seed dies (or lives) with an unreachable endpoint, and a second launch
// recovers what it left, so the delivered report's type is what the process's own death decided.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseBundles, readJson } from './bundle';
import { type MockCollector, startMockCollector } from './collector';
import { type RuntimeTarget, runScenarioProcess, runtimeTargets } from './runtimes';

describe.each(
  runtimeTargets().filter((t): t is RuntimeTarget & { bin: string } => t.bin !== undefined),
)('a host uncaughtException listener that ends the process — $name', (target) => {
  let collector: MockCollector;
  beforeAll(async () => {
    collector = await startMockCollector();
  });
  afterAll(async () => {
    await collector.close();
  });

  const cases = [
    ['exit1', 1, 'crash'],
    ['exit0', 0, 'error'],
    ['survive', 0, 'error'],
  ] as const;

  it.each(cases)(
    '%s: the seed exits %i and the recovered report is a %s (uncaught, handled false)',
    async (mode, code, type) => {
      const dataDir = mkdtempSync(join(tmpdir(), `bugsee-host-exit-${mode}-`));
      try {
        const seed = await runScenarioProcess(
          target,
          collector.url,
          'disk-recovery',
          {
            BUGSEE_E2E_DATADIR: dataDir,
            BUGSEE_E2E_PHASE: 'seed-host-exit',
            BUGSEE_E2E_HOSTEXIT: mode,
          },
          30_000,
        );
        expect(seed.timedOut, `${seed.stdout}\n${seed.stderr}`).toBe(false);
        expect(seed.stdout).toContain('e2e host-exit logged e2e host-exit report');
        expect(seed.exitCode, seed.stderr).toBe(code);
        expect(seed.stdout.includes('e2e host-exit survived')).toBe(mode === 'survive');
        const before = parseBundles(collector).length;
        const recover = await runScenarioProcess(target, collector.url, 'disk-recovery', {
          BUGSEE_E2E_DATADIR: dataDir,
          BUGSEE_E2E_PHASE: 'recover',
        });
        expect(recover.exitCode, recover.stderr).toBe(0);
        const ours = parseBundles(collector)
          .slice(before)
          .filter((b) => JSON.stringify(b.request).includes('e2e host-exit report'));
        expect(ours).toHaveLength(1); // one incident, one report: never both an error and a crash
        const request = ours[0]?.request as {
          type: string;
          source: { type: string; mechanism: string };
        };
        expect(request.type).toBe(type);
        expect(request.source).toEqual({ type, mechanism: 'uncaught' });
        expect(readJson<{ handled: boolean }>(ours[0] as never, 'crash.json').handled).toBe(false);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
    90_000,
  );
});
