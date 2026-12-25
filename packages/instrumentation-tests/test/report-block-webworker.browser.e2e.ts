// #749: a report assembled in a Web Worker must not hold the worker's loop (a worker has no `setImmediate`, so the default scheduler
// had no yield and the whole assembly was one task). Real Chromium, the real `@bugsee/webworker`, a real dedicated Worker.
// Like `report-block.e2e.ts` (#738): the longest gap between two turns of the worker's loop while a report is built, paced versus an
// in-test baseline (the SDK handed a scheduler without `yield` = the old behaviour), the paced figure is the best of a few runs, the unpaced baseline their median.
import { fileURLToPath } from 'node:url';
import { type MockCollector, startMockCollector } from '@bugsee/e2e-kit';
import { strFromU8, unzipSync } from '@bugsee/util';
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleEntry, startPageServer } from './support/browser-harness';

const RUNS = 3;
const MAX_RATIO = 0.5;
const ABSOLUTE_CAP_MS = 300;
const MIN_DISCRIMINATING_BASELINE_MS = 100;
/** Bounded, so the run never grows open-ended (the edge guard saw an unsplit report step of its own past 400k lines, which no pacing touches). */
const FIXTURE_LINES = [60_000, 120_000];

interface Measured {
  longestBlockMs: number;
  wallMs: number;
  logLines: number;
}

describe('a report built in a Web Worker does not hold its loop (#749)', () => {
  let pages: { url: string; close: () => Promise<void> };
  let browser: Browser;
  let collector: MockCollector;

  beforeAll(async () => {
    const script = await bundleEntry(
      fileURLToPath(new URL('../app/webworker-report-block-scenario.ts', import.meta.url)),
    );
    pages = await startPageServer(script);
    browser = await chromium.launch({ headless: true });
    collector = await startMockCollector();
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
    await pages?.close();
    await collector?.close();
  });

  const measure = async (noYield: boolean, lines: number): Promise<Measured> => {
    collector.uploads.length = 0;
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(`${pages.url}/`);
      const result = await page.evaluate(
        ({ url, collectorUrl, lines: n, noYield: off }) =>
          new Promise<{ longestBlockMs: number; wallMs: number }>((resolve, reject) => {
            const worker = new Worker(`${url}/scenario.js`);
            worker.onmessage = (event) => resolve(event.data);
            worker.onerror = (event) => reject(new Error(String(event.message)));
            worker.postMessage({ collector: collectorUrl, lines: n, noYield: off });
          }),
        { url: pages.url, collectorUrl: collector.url, lines, noYield },
      );
      expect(collector.uploads).toHaveLength(1);
      const files = unzipSync(collector.uploads[0]?.body as Uint8Array);
      const logs = JSON.parse(strFromU8(files['logs.json'] as Uint8Array)) as Array<{
        message?: string;
      }>;
      const logLines = logs.filter((l) =>
        String(l.message ?? '').includes('worker-block line'),
      ).length;
      return { ...result, logLines };
    } finally {
      await context.close();
    }
  };

  it("the longest block stays well under an unpaced report's, with the same content", async (context) => {
    let lines = 0;
    const unpaced: Measured[] = [];
    // A single unpaced sample can miss the block (a stall is a property of the machine at that moment): two decide whether the size
    // discriminates, and both count in the baseline.
    const stalled = (): number => Math.max(...unpaced.map((r) => r.longestBlockMs));
    for (const size of FIXTURE_LINES) {
      lines = size;
      unpaced.length = 0;
      unpaced.push(await measure(true, size));
      unpaced.push(await measure(true, size));
      if (stalled() >= MIN_DISCRIMINATING_BASELINE_MS) break;
    }
    const paced: Measured[] = [];
    paced.push(await measure(false, lines));
    for (let run = 1; run < RUNS; run += 1) {
      unpaced.push(await measure(true, lines));
      paced.push(await measure(false, lines));
    }
    const best = (runs: Measured[]): number => Math.min(...runs.map((r) => r.longestBlockMs));
    // The baseline is the MEDIAN: a first run in a fresh isolate can miss the stall entirely (seen: 2 ms against 140 ms for the others),
    // so the minimum would be a run that did not stall at all.
    const median = (runs: Measured[]): number =>
      runs.map((r) => r.longestBlockMs).sort((a, b) => a - b)[
        Math.floor(runs.length / 2)
      ] as number;
    if (median(unpaced) < MIN_DISCRIMINATING_BASELINE_MS) {
      console.warn(
        `[e2e] an unpaced report blocked only ${median(unpaced).toFixed(0)} ms at ${lines} lines; the #749 guard cannot discriminate here and is SKIPPED`,
      );
      context.skip();
      return;
    }
    const detail = `webworker: paced ${JSON.stringify(paced)} unpaced ${JSON.stringify(unpaced)}`;
    console.info(`[#749] ${detail}`);
    expect(best(paced), detail).toBeLessThan(ABSOLUTE_CAP_MS);
    expect(best(paced), detail).toBeLessThan(median(unpaced) * MAX_RATIO);
    expect(new Set([...paced, ...unpaced].map((r) => r.logLines)).size, detail).toBe(1);
    expect(paced[0]?.logLines, detail).toBeGreaterThan(1000);
  }, 900_000);
});
