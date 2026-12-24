// #738: assembling and sending a report must not hold the event loop. A server's in-flight requests wait for every
// millisecond of a block, and the study behind the issue measured 0.7-0.9 s on a busy Express app with profiling off.
//
// The guard compares the report's longest event-loop block against a baseline measured IN THIS TEST, by the same code on the
// same machine: the `BLOCK_YIELD=off` scenario hands the SDK a scheduler without `yield`, which is the old behaviour (the whole
// assembly in one task). An absolute cap alone would be a lottery on a loaded CI runner; a ratio of two runs made back to back
// is not. Each side is the BEST of a few runs, so a scheduling hiccup in one run (it can only add to a block, never subtract)
// does not decide the verdict. The absolute cap is deliberately generous (several times the ~50 ms the design aims for).
import { strFromU8, unzipSync } from '@bugsee/util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type MockCollector, startMockCollector } from './collector';
import { type RuntimeTarget, runScenarioProcess, runtimeTargets } from './runtimes';

const RUNS = 3;
/** The paced report's longest block must be below this fraction of the unpaced one. */
const MAX_RATIO = 0.5;
/** ...and below this many ms outright (the target is ~50; a loaded runner adds noise, never a 300 ms task). */
const ABSOLUTE_CAP_MS = 300;
/** The unpaced baseline must be at least this long for the comparison to discriminate (with the fix reverted the paced run would equal it). */
const MIN_DISCRIMINATING_BASELINE_MS = 150;
/** The fixture is grown through these sizes (captured console lines) until the unpaced baseline is long enough: bounded, never open-ended. */
const FIXTURE_LINES = [60_000, 120_000, 180_000];

interface Measured {
  longestBlockMs: number;
  wallMs: number;
  logLines: number;
}

const available = runtimeTargets().filter((t) => t.bin !== undefined);

describe('a report does not block the event loop (#738)', () => {
  let collector: MockCollector;

  beforeAll(async () => {
    collector = await startMockCollector();
  });
  afterAll(async () => {
    await collector.close();
  });

  const measure = async (
    target: RuntimeTarget,
    noYield: boolean,
    lines: number,
  ): Promise<Measured> => {
    collector.uploads.length = 0;
    const result = await runScenarioProcess(
      target,
      collector.url,
      'report-block',
      { BLOCK_YIELD: noYield ? 'off' : 'on', REPORT_BLOCK_LINES: String(lines) },
      120_000,
    );
    expect(result.exitCode, `${target.name}\n${result.stderr}`).toBe(0);
    const line = result.stdout.split('\n').find((l) => l.startsWith('REPORT_BLOCK '));
    expect(
      line,
      `${target.name}: no REPORT_BLOCK line\n${result.stdout.slice(-500)}`,
    ).toBeDefined();
    const parsed = JSON.parse((line as string).slice('REPORT_BLOCK '.length)) as Measured;
    expect(collector.uploads).toHaveLength(1);
    const files = unzipSync(collector.uploads[0]?.body as Uint8Array);
    const logs = JSON.parse(strFromU8(files['logs.json'] as Uint8Array)) as Array<{
      message?: string;
    }>;
    const logLines = logs.filter((l) =>
      String(l.message ?? '').includes('report-block line'),
    ).length;
    return { ...parsed, logLines };
  };

  for (const target of available) {
    it(`${target.name}: the longest block stays well under an unpaced report's, with the same content`, async (context) => {
      // Grow the fixture until the unpaced report stalls enough to tell the fix from its absence. A machine so fast that even the
      // largest does not stall SKIPS, loudly: passing there would assert nothing (the cap alone passes with the fix reverted).
      let lines = 0;
      const unpaced: Measured[] = [];
      for (const size of FIXTURE_LINES) {
        lines = size;
        unpaced.length = 0;
        unpaced.push(await measure(target, true, size));
        if ((unpaced[0] as Measured).longestBlockMs >= MIN_DISCRIMINATING_BASELINE_MS) break;
      }
      if ((unpaced[0] as Measured).longestBlockMs < MIN_DISCRIMINATING_BASELINE_MS) {
        console.warn(
          `[e2e] ${target.name}: an unpaced report blocked only ${(unpaced[0] as Measured).longestBlockMs.toFixed(0)} ms at ${lines} lines; the #738 guard cannot discriminate here and is SKIPPED`,
        );
        context.skip();
        return;
      }
      const paced: Measured[] = [];
      paced.push(await measure(target, false, lines));
      for (let run = 1; run < RUNS; run += 1) {
        unpaced.push(await measure(target, true, lines));
        paced.push(await measure(target, false, lines));
      }
      const best = (runs: Measured[]): number => Math.min(...runs.map((r) => r.longestBlockMs));
      const pacedBest = best(paced);
      const unpacedBest = best(unpaced);
      const detail = `${target.name}: paced ${JSON.stringify(paced)} unpaced ${JSON.stringify(unpaced)}`;

      expect(pacedBest, detail).toBeLessThan(ABSOLUTE_CAP_MS);
      expect(pacedBest, detail).toBeLessThan(unpacedBest * MAX_RATIO);
      // Pacing changes WHEN the work runs, never what is reported: both variants ship the same captured lines.
      expect(new Set([...paced, ...unpaced].map((r) => r.logLines)).size, detail).toBe(1);
      expect(paced[0]?.logLines, detail).toBeGreaterThan(1000);
    }, 600_000);
  }
});
