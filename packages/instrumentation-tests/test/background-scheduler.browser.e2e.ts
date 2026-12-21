// REAL-Chromium measurement for #519: a handled-error report over a large captured window used to be ONE long task (the streaming
// assembler's reads are microtask hops, so nothing between them let the page run). With the browser scheduler, the read yields every
// ~16 ms (`scheduler.yield()`). Both launches run the same page and the same data; the numbers are printed for the PR.
import { fileURLToPath } from 'node:url';
import { startMockCollector } from '@bugsee/e2e-kit';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { bundleEntry, startPageServer } from './support/browser-harness';

const scenarioPath = fileURLToPath(
  new URL('../app/background-scheduler-scenario.ts', import.meta.url),
);

interface Measure {
  maxTaskMs: number;
  longTasks: number;
  longTaskTotalMs: number;
  maxInputDelayMs: number;
  inputEvents: number;
  loafSdk: number;
  elapsedMs: number;
}

describe('background scheduler - Chromium (#519)', () => {
  it('a large report is assembled in slices: a far shorter longest main-thread block than before', async () => {
    const pages = await startPageServer(await bundleEntry(scenarioPath));
    const browser = await chromium.launch({ headless: true });
    const run = async (query: string): Promise<Measure> => {
      const collector = await startMockCollector();
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await page.addInitScript((url) => {
          (window as unknown as { __E2E_COLLECTOR__: string }).__E2E_COLLECTOR__ = url as string;
        }, collector.url);
        await page.goto(`${pages.url}/${query}`);
        await page.addScriptTag({ url: `${pages.url}/scenario.js` });
        await page.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true);
        await page.evaluate(() =>
          (globalThis as never as { __fill: (n: number) => void }).__fill(40_000),
        );
        await page.waitForTimeout(300);
        // Real clicks, from outside the page, for as long as the report is being built.
        const measuring = page.evaluate(() =>
          (globalThis as never as { __measure: () => Promise<unknown> }).__measure(),
        );
        let done = false;
        void measuring.finally(() => {
          done = true;
        });
        while (!done) {
          await page.mouse.click(20, 20).catch(() => undefined);
          await page.waitForTimeout(10);
        }
        return (await measuring) as Measure;
      } finally {
        await context.close();
        await collector.close();
      }
    };
    try {
      const before = await run('?plain');
      const after = await run('?scheduler');
      console.log(`[#519] before (core timers only): ${JSON.stringify(before)}`);
      console.log(`[#519] after  (browser scheduler): ${JSON.stringify(after)}`);
      // The report is assembled in several slices instead of one block: the longest wait a page's input would see drops.
      expect(before.longTasks).toBeGreaterThanOrEqual(1); // the before case really is one long task (guards the premise)
      expect(after.maxTaskMs).toBeLessThan(before.maxTaskMs / 2);
      expect(after.maxInputDelayMs).toBeLessThan(before.maxInputDelayMs / 2); // the clicks the page got meanwhile
      expect(after.longTaskTotalMs).toBeLessThan(before.longTaskTotalMs / 2);
    } finally {
      await browser.close();
      await pages.close();
    }
  }, 180_000);
});
