// REAL-BROWSER e2e of the main-thread lag trace (#628) in Chromium and WebKit: an idle page must read ~0 (timer coalescing
// slack, ~20 ms on iOS Safari, used to read as constant lag; the scenario simulates a constant 20 ms slack), and a forced block must still read as a large lag (a block reads its drift, here about 180-300 ms for 300 ms depending on where in the sampling period it lands).
import { fileURLToPath } from 'node:url';
import { type Browser, chromium, webkit } from 'playwright';
import { describe, expect, it } from 'vitest';
import { bundleEntry, startPageServer } from './support/browser-harness';

const scenarioPath = fileURLToPath(new URL('../app/main-thread-lag-scenario.ts', import.meta.url));

const ENGINES: { name: string; launch: () => Promise<Browser> }[] = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

for (const engine of ENGINES) {
  describe(`main-thread lag calibration - ${engine.name}`, () => {
    it('an idle page reads about 0 and a forced 300 ms block reads as a large lag', async () => {
      const pages = await startPageServer(await bundleEntry(scenarioPath));
      let browser: Browser | undefined;
      try {
        browser = await engine.launch();
        const page = await (await browser.newContext()).newPage();
        await page.goto(pages.url);
        await page.addScriptTag({ url: `${pages.url}/scenario.js` });
        await page.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true);
        const lags = () =>
          page.evaluate(() => (globalThis as never as { __lags: () => number[] }).__lags());
        await page.waitForFunction(
          () => (globalThis as never as { __lags: () => number[] }).__lags().length >= 35,
          undefined,
          { timeout: 20_000 },
        );
        // The first 5 readings are the raw warm-up (no floor is trusted yet). After that an idle page must sit near 0. A median and
        // a p90 rather than a max: two late timers (the p90 of ~30 readings tolerates two) on a loaded shared runner are jitter, not a calibration failure, while a missing
        // calibration moves EVERY reading to ~20 ms, so both statistics still catch it.
        const idle = (await lags()).slice(5).sort((a, b) => a - b);
        expect(idle.length).toBeGreaterThanOrEqual(25);
        expect(idle[Math.floor(idle.length / 2)]).toBeLessThan(10);
        expect(idle[Math.floor(idle.length * 0.9)]).toBeLessThan(15);
        await page.evaluate(() => (globalThis as never as { __clear: () => void }).__clear());
        await page.evaluate(() =>
          setTimeout(
            () => (globalThis as never as { __block: (ms: number) => void }).__block(300),
            0,
          ),
        );
        await page.waitForFunction(
          () => (globalThis as never as { __lags: () => number[] }).__lags().some((v) => v > 100),
          undefined,
          { timeout: 15_000 },
        );
        const peak = Math.max(...(await lags()));
        // Lower bound only: that is the bug class (a calibration that eats a real block). The reading is about 180 plus the block's
        // offset into the sampling period (180-300 of 300 here); an upper bound would only measure runner load, not the SDK.
        expect(peak).toBeGreaterThan(150);
      } finally {
        await browser?.close();
        await pages.close();
      }
    }, 60_000);
  });
}
