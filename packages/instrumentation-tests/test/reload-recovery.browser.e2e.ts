// REAL-BROWSER e2e (headless Chromium, Firefox, WebKit), round 16 R1: an error in the same task as `location.reload()`. Its report
// marker was written through IndexedDB only, and the transaction never committed before the page left: on Chromium the incident was
// lost, 8 of 8 (an uncaught, unhandled error, a logged error). The marker is now journaled synchronously (browser-utils `marker-journal.ts`), so
// the next load recovers it. WebKit can upload it TWICE: the live upload reaches the collector after the page left, so its retire never
// runs and the next load recovers it again (an open item: only an idempotent upload closes it). Asserted here: never lost, never more
// than two.
import { fileURLToPath } from 'node:url';
import { parseBundles, readJson, startMockCollector } from '@bugsee/e2e-kit';
import { chromium, firefox, webkit } from 'playwright';
import { describe, expect, it } from 'vitest';
import { bundleEntry, runPage, startPageServer } from './support/browser-harness';

const scenarioPath = fileURLToPath(
  new URL('../app/reload-recovery-browser-scenario.ts', import.meta.url),
);

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }), atMost: 1 },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }), atMost: 2 },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }), atMost: 2 },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

describe.each(ENGINES)('an error in the task that reloads the page - real $name', (engine) => {
  it.each([
    ['crash', 'error', false],
    ['log', 'error', true],
  ] as const)(
    '?mode=%s: the incident reaches the collector',
    async (mode, type, handled) => {
      const browser = await engine.launch();
      const collector = await startMockCollector();
      const pages = await startPageServer(await bundleEntry(scenarioPath), {
        pages: { '/': ['/scenario.js'] },
      });
      try {
        await runPage(browser, pages.url, `/?mode=${mode}`, collector.url, undefined, {
          scenarioInPage: true,
        });
        const bundles = parseBundles(collector);
        expect(bundles.length).toBeGreaterThanOrEqual(1);
        expect(bundles.length).toBeLessThanOrEqual(engine.atMost);
        for (const bundle of bundles) {
          expect((bundle.request as { type?: string }).type).toBe(type);
          expect(readJson<{ handled: boolean }>(bundle, 'crash.json').handled).toBe(handled);
        }
      } finally {
        await pages.close();
        await collector.close();
        await browser.close();
      }
    },
    120_000,
  );
});
