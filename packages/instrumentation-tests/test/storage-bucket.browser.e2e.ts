// REAL-BROWSER e2e (headless Chromium only: Storage Buckets are Chromium 122+). The durable queue lives in the dedicated `bugsee`
// bucket, and a report a previous SDK queued in the origin's DEFAULT IndexedDB is still uploaded after the upgrade.
import { fileURLToPath } from 'node:url';
import { assertNoContractViolations, parseBundles, startMockCollector } from '@bugsee/e2e-kit';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { bundleEntry, runPage, startPageServer, waitForUploads } from './support/browser-harness';

const scenarioPath = fileURLToPath(
  new URL('../app/storage-bucket-browser-scenario.ts', import.meta.url),
);

interface Probe {
  bucketNames: string[];
  bucketQuota?: number;
  bucketDatabases: string[];
  defaultDatabases: string[];
  bucketQueued: number;
  defaultQueued: number;
}
const probe = (page: import('playwright').Page): Promise<Probe> =>
  page.evaluate(() =>
    (window as unknown as { __E2E_PROBE__: () => Promise<Probe> }).__E2E_PROBE__(),
  );

describe('Storage Bucket - real Chromium', () => {
  it('stages a report that cannot be uploaded in the bugsee bucket, not the page’s default IndexedDB', async () => {
    const browser = await chromium.launch({ headless: true });
    const collector = await startMockCollector();
    const pages = await startPageServer(await bundleEntry(scenarioPath));
    try {
      let seen: Probe | undefined;
      const { sdkErrors } = await runPage(
        browser,
        pages.url,
        '/?mode=offline',
        collector.url,
        async (_bridge, page) => {
          seen = await probe(page);
        },
      );
      expect(sdkErrors).toEqual([]);
      expect(seen?.bucketNames).toContain('bugsee');
      expect(seen?.bucketQuota).toBe(1024 * 1024 * 1024); // the bucket's own cap, apart from the app's allowance
      expect(seen?.bucketQueued).toBeGreaterThan(0); // the queued bundle is in the bucket
      expect(seen?.bucketDatabases.length).toBeGreaterThan(0);
      // nothing of the queue or capture buffer in the app's own storage (the device id database is deliberately the page's own)
      expect(
        seen?.defaultDatabases.filter((n) => n.startsWith('bugsee') && n !== 'bugsee-device-id'),
      ).toEqual([]);
    } finally {
      await pages.close();
      await collector.close();
      await browser.close();
    }
  }, 120_000);

  it('uploads a bundle an older SDK queued in the DEFAULT IndexedDB, once, and drains it', async () => {
    const browser = await chromium.launch({ headless: true });
    const collector = await startMockCollector();
    const pages = await startPageServer(await bundleEntry(scenarioPath));
    try {
      let seen: Probe | undefined;
      const { sdkErrors } = await runPage(
        browser,
        pages.url,
        '/?mode=migrate',
        collector.url,
        async (_bridge, page) => {
          await waitForUploads(collector, 1);
          seen = await probe(page);
        },
      );
      const bundles = parseBundles(collector);
      expect(bundles.map((b) => (b.request as { summary?: string }).summary)).toEqual([
        'queued before the upgrade',
      ]);
      assertNoContractViolations(collector);
      expect(sdkErrors).toEqual([]);
      expect(seen?.defaultQueued).toBe(0); // drained from where the old SDK left it
      expect(seen?.bucketNames).toContain('bugsee');
    } finally {
      await pages.close();
      await collector.close();
      await browser.close();
    }
  }, 120_000);
});
