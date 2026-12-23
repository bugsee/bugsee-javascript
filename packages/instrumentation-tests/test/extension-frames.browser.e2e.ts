// REAL Chromium: errors raised entirely by browser-extension scripts are not reported as the application's (#625), an app error that
// merely passes through an extension frame still is, an explicit logException is never dropped, and `ignoreScriptUrls` drops only a
// report whose EVERY frame matches. Synthetic extension stacks (no real extension is loaded).
import { fileURLToPath } from 'node:url';
import { parseBundles, startMockCollector } from '@bugsee/e2e-kit';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { bundleEntry, runPage, startPageServer, waitForUploads } from './support/browser-harness';

const scenarioPath = fileURLToPath(new URL('../app/extension-frames-scenario.ts', import.meta.url));

describe('extension frames and ignoreScriptUrls - real Chromium', () => {
  it('drops only the reports with no application frame, and says so once', async () => {
    // Bundled BEFORE anything is allocated; each resource is released by its own `finally`, so a later setup failure frees the earlier ones.
    const script = await bundleEntry(scenarioPath);
    const browser = await chromium.launch({ headless: true });
    try {
      const collector = await startMockCollector();
      try {
        const pages = await startPageServer(script, {});
        try {
          const { sdkErrors } = await runPage(browser, pages.url, '/', collector.url, async () => {
            await waitForUploads(collector, 3);
            await new Promise((resolve) => setTimeout(resolve, 500)); // a late fourth would be a dropped one sent
          });
          const summaries = parseBundles(collector)
            .map((bundle) => (bundle.request as { summary: string }).summary)
            .sort();
          expect(summaries).toHaveLength(3);
          expect(summaries.filter((s) => s.includes('-dropped'))).toEqual([]);
          for (const kept of [
            'ext-passthrough-reported',
            'ext-explicit-reported',
            'widget-under-app-reported',
          ]) {
            expect(
              summaries.some((s) => s.includes(kept)),
              kept,
            ).toBe(true);
          }
          // told, not silent: at the 1st and the 10th extension-only drop (both detected paths count; the widget drop is another rule)
          const notices = sdkErrors.filter((e) => e.includes('browser-extension scripts'));
          expect(notices).toHaveLength(2);
          expect(notices[0]).toContain('Dropped 1 detected');
          expect(notices[1]).toContain('Dropped 10 detected');
        } finally {
          await pages.close();
        }
      } finally {
        await collector.close();
      }
    } finally {
      await browser.close();
    }
  }, 120_000);
});
