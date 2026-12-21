// REAL-BROWSER e2e of the Chrome soft-navigation cross-check (#510). A pushState router renders new content on a
// real click; the SDK's own detector opens the `navigation` transaction, and where the engine emits
// `soft-navigation` entries (Chromium; Playwright 1.65's Chromium 159 does) that transaction is enriched with the
// browser's start time. Elsewhere the feature must self-skip: the transaction exists, with no `nav.soft_*` attributes.
import { type MockCollector, startMockCollector } from '@bugsee/e2e-kit';
import { type Browser, chromium, firefox, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleEntry, startPageServer } from './support/browser-harness';

const scenarioPath = new URL('../app/soft-navigation-scenario.ts', import.meta.url).pathname;

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

interface Txn {
  name?: string;
  operation?: string;
  attributes?: Record<string, unknown>;
}

describe.each(ENGINES)('soft-navigation cross-check - $name (#510)', ({ name, launch }) => {
  let browser: Browser;
  let collector: MockCollector;
  let pages: { url: string; close: () => Promise<void> };
  let page: Page;

  const navigations = (): Txn[] =>
    (collector.transactions as Txn[]).filter((t) => t.operation === 'navigation');
  const waitForNavigation = async (path: string): Promise<Txn> => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const found = navigations().find((t) => t.name === path);
      if (found !== undefined) return found;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`no navigation transaction for ${path}`);
  };

  beforeAll(async () => {
    const script = await bundleEntry(scenarioPath);
    collector = await startMockCollector();
    pages = await startPageServer(script);
    browser = await launch();
    page = await (await browser.newContext()).newPage();
    await page.goto(pages.url);
    await page.evaluate((c) => {
      (window as unknown as { __E2E_COLLECTOR__: string }).__E2E_COLLECTOR__ = c;
    }, collector.url);
    await page.addScriptTag({ url: `${pages.url}/scenario.js` });
    await page.waitForFunction(
      () => (window as unknown as { __ready?: boolean }).__ready === true,
      undefined,
      { timeout: 45_000 },
    );
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    await pages?.close();
    await collector?.close();
  });

  it('enriches the detector-opened navigation (Chromium) or leaves it untouched (elsewhere)', async () => {
    const supported = await page.evaluate(
      () => PerformanceObserver.supportedEntryTypes?.includes('soft-navigation') === true,
    );
    // The bundled Chromium emits soft-navigation entries; if it ever stops, this fails loudly rather than skipping.
    expect(supported).toBe(name === 'Chromium');
    await page.click('#go-a');
    const txn = await waitForNavigation('/route-a');
    expect(txn.attributes?.['nav.source']).toBe('url'); // the detector is still the one that opened it
    const soft = Object.keys(txn.attributes ?? {}).filter((k) => k.startsWith('nav.soft_'));
    expect(
      await page.evaluate(() => (window as unknown as { __sdkErrors: string[] }).__sdkErrors),
    ).toEqual([]);
    // no URL leaves through the enrichment (the transaction name is the path only; secrets stay out)
    expect(JSON.stringify(txn)).not.toContain('secret1');
    if (!supported) {
      expect(soft).toEqual([]);
      return;
    }
    // The entry is delivered right after the paint; the transaction idles for 1 s before it is uploaded, so the
    // enrichment is on the wire (it is asserted to be, not merely tolerated).
    expect(txn.attributes?.['nav.soft_start_ms']).toEqual(expect.any(Number));
    expect(txn.attributes?.['nav.soft_lead_ms']).toEqual(expect.any(Number));
    expect(txn.attributes?.['nav.soft_type']).toBe('push');
    expect(txn.attributes?.['nav.soft_paint_ms']).toEqual(expect.any(Number));
    expect(txn.attributes?.['nav.soft_missed_total']).toBeUndefined(); // the detector saw it too
    const now = await page.evaluate(() => performance.now());
    const start = Number(txn.attributes?.['nav.soft_start_ms']);
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(now);
    expect(Number(txn.attributes?.['nav.soft_lead_ms'])).toBeGreaterThanOrEqual(0);
    expect(Number(txn.attributes?.['nav.soft_lead_ms'])).toBeLessThan(now);
    expect(Number(txn.attributes?.['nav.soft_paint_ms'])).toBeGreaterThanOrEqual(0);
    expect(Number(txn.attributes?.['nav.soft_paint_ms'])).toBeLessThan(now);
  }, 60_000);
});
