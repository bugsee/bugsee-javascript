// REAL-BROWSER e2e (headless Chromium, Firefox, WebKit): a dead tab of an older SDK left, in the origin's IndexedDB, a bundle staged in
// the durable queue under the id its `before` returned (`order:42`) AND that incident's report marker under the same key, which no
// report id can take. The next launch re-keys the marker (the old key kept as `supersedes`) and replays the staged bundle: the incident
// reaches the collector ONCE, the staged copy, not a second time rebuilt from the marker.
import { fileURLToPath } from 'node:url';
import { assertNoContractViolations, parseBundles, startMockCollector } from '@bugsee/e2e-kit';
import { chromium, firefox, webkit } from 'playwright';
import { describe, expect, it } from 'vitest';
import { bundleEntry, runPage, startPageServer, waitForUploads } from './support/browser-harness';

const scenarioPath = fileURLToPath(
  new URL('../app/legacy-marker-browser-scenario.ts', import.meta.url),
);

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

describe.each(ENGINES)('legacy marker beside a staged bundle - real $name', (engine) => {
  it('the dead tab’s incident is uploaded once, and the SDK reports no error', async () => {
    const browser = await engine.launch();
    const collector = await startMockCollector();
    const pages = await startPageServer(await bundleEntry(scenarioPath));
    try {
      const { sdkErrors } = await runPage(
        browser,
        pages.url,
        '/',
        collector.url,
        async (_bridge, page) => {
          await waitForUploads(collector, 1);
          // Settle and flush once more, so a second upload (the marker rebuilt as well) is in the collector before we count.
          await page.evaluate(() =>
            (window as unknown as { __E2E_SETTLE__: () => Promise<void> }).__E2E_SETTLE__(),
          );
        },
      );
      const bundles = parseBundles(collector);
      expect(bundles.map((b) => (b.request as { summary?: string }).summary)).toEqual([
        'order 42 (staged by the dead tab)',
      ]);
      assertNoContractViolations(collector);
      expect(sdkErrors).toEqual([]);
    } finally {
      await pages.close();
      await collector.close();
      await browser.close();
    }
  }, 120_000);
});
