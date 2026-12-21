// REAL Chromium e2e for navigation timing confidence (#511): the real PerformanceNavigationTiming.confidence
// (Chromium 145+) is tagged on the page-load transaction as `nav.confidence` + its randomized trigger rate.
// Playwright's bundled Chromium exposes it; engines without it are covered by the unit-level absent case.
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { bundleEntry, startPageServer } from './support/browser-harness';

const scenarioPath = fileURLToPath(
  new URL('../app/navigation-confidence-scenario.ts', import.meta.url),
);

describe('navigation timing confidence - Chromium', () => {
  it('tags the real confidence value and trigger rate', async () => {
    const pages = await startPageServer(await bundleEntry(scenarioPath));
    try {
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await (await browser.newContext()).newPage();
        await page.goto(pages.url);
        await page.addScriptTag({ url: `${pages.url}/scenario.js` });
        await page.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true);
        const native = await page.evaluate(() => {
          const nav = performance.getEntriesByType('navigation')[0] as unknown as {
            confidence?: { value: string; randomizedTriggerRate: number } | null;
          };
          return nav.confidence ?? null;
        });
        expect(native, 'this Chromium must expose navigation confidence').not.toBeNull();
        const attrs = await page.evaluate(() =>
          (globalThis as never as { __collect: () => Record<string, unknown> }).__collect(),
        );
        expect(attrs['nav.confidence']).toBe(native?.value);
        expect(['high', 'low']).toContain(attrs['nav.confidence']);
        expect(attrs['nav.confidence_randomized_trigger_rate']).toBe(native?.randomizedTriggerRate);
        expect(attrs['nav.confidence_randomized_trigger_rate']).toBeGreaterThanOrEqual(0);
        expect(attrs['nav.confidence_randomized_trigger_rate']).toBeLessThan(1);
      } finally {
        await browser.close();
      }
    } finally {
      await pages.close();
    }
  }, 60_000);
});
