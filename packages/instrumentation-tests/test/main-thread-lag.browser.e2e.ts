// REAL-BROWSER e2e of the main-thread lag trace (#628) in Chromium and WebKit: an idle page must read ~0 (timer coalescing
// slack, ~20 ms on iOS Safari, used to read as constant lag; the scenario simulates a constant 20 ms slack), and a forced block must still read as a large lag (a block reads its drift: roughly its length minus the sampling period, here ~190 ms for 300 ms).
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
      const browser = await engine.launch();
      try {
        const page = await (await browser.newContext()).newPage();
        await page.goto(pages.url);
        await page.addScriptTag({ url: `${pages.url}/scenario.js` });
        await page.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true);
        const lags = () =>
          page.evaluate(() => (globalThis as never as { __lags: () => number[] }).__lags());
        await page.waitForFunction(
          () => (globalThis as never as { __lags: () => number[] }).__lags().length >= 25,
          undefined,
          { timeout: 20_000 },
        );
        // Skip the first reading (it has no calibration history); the rest of an idle page must sit near 0.
        const idle = (await lags()).slice(1);
        expect(Math.max(...idle)).toBeLessThan(15);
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
        expect(peak).toBeGreaterThan(150);
        expect(peak).toBeLessThan(450);
      } finally {
        await browser.close();
        await pages.close();
      }
    }, 60_000);
  });
}
