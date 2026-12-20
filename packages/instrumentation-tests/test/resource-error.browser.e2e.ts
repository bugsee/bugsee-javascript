// REAL-BROWSER e2e for failed resource loads (#492): a page whose <img> and <script> both get an HTTP 404 produces one failed
// `network` entry each (the repeated <img> is throttled), the query-string token is redacted, a successful load files nothing, no crash report
// is filed, and the collector (which validates every network entry against the upload contract) records no violation.
import { fileURLToPath } from 'node:url';
import {
  assertNoContractViolations,
  type MockCollector,
  type ParsedBundle,
  parseBundles,
  readJson,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleEntry, runPage, startPageServer, waitForUploads } from './support/browser-harness';

const scenarioPath = fileURLToPath(new URL('../app/resource-error-scenario.ts', import.meta.url));

interface NetworkEntry {
  id: string;
  mechanism: string;
  url: string;
  method: string;
  type: string;
  status?: number;
  customError?: string;
}

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

describe.each(ENGINES)('failed resource loads - real $name', (engine) => {
  let browser: Browser;
  let collector: MockCollector;
  let bundles: ParsedBundle[];
  let sdkErrors: string[];

  beforeAll(async () => {
    const script = await bundleEntry(scenarioPath);
    browser = await engine.launch();
    collector = await startMockCollector();
    const pages = await startPageServer(script);
    try {
      const run = await runPage(browser, pages.url, '/', collector.url, () =>
        waitForUploads(collector, 1),
      );
      sdkErrors = run.sdkErrors;
    } finally {
      await pages.close();
    }
    bundles = parseBundles(collector);
  }, 120_000);

  afterAll(async () => {
    await collector?.close();
    await browser?.close();
  });

  const entries = (): NetworkEntry[] =>
    bundles
      .flatMap((b) => (b.files['network.json'] ? readJson<NetworkEntry[]>(b, 'network.json') : []))
      .filter((e) => e.url.includes('/__404__/'));

  it('reports no internal SDK errors and no upload-contract violation', () => {
    expect(sdkErrors).toEqual([]);
    assertNoContractViolations(collector);
  });

  it('files one failed entry per 404 URL (the repeated <img> is throttled): two <img>, one <script>', () => {
    const failed = entries().filter((e) => e.type === 'error');
    expect(failed.map((e) => e.customError).sort()).toEqual([
      'img load failed',
      'img load failed',
      'script load failed',
    ]);
    // One image was requested before launch() resolved: it is reported either way.
    expect(failed.filter((e) => e.url.endsWith('/__404__/early.png'))).toHaveLength(1);
    expect(failed.every((e) => e.mechanism === 'fetch' && e.method === 'GET')).toBe(true);
    expect(failed.find((e) => e.customError === 'script load failed')?.url).toMatch(
      /\/__404__\/broken\.js$/,
    );
  });

  it('pairs each failure with its `before`, and redacts the token in the query string', () => {
    const all = entries();
    expect(all.filter((e) => e.type === 'before')).toHaveLength(3);
    for (const error of all.filter((e) => e.type === 'error')) {
      expect(all.some((e) => e.type === 'before' && e.id === error.id)).toBe(true);
    }
    expect(JSON.stringify(all)).not.toContain('e2e-secret-91');
  });

  it('carries the 404 status where the engine exposes responseStatus (Chromium, Firefox); omits it on WebKit', () => {
    const failed = entries().filter((e) => e.type === 'error');
    expect(failed).toHaveLength(3);
    for (const entry of failed) {
      if (engine.name === 'WebKit') expect(entry.status).toBeUndefined();
      else expect(entry.status).toBe(404);
    }
  });

  it('a successful load files nothing, and the failures file no report of their own (only the logged one)', () => {
    const all = bundles.flatMap((b) =>
      b.files['network.json'] ? readJson<NetworkEntry[]>(b, 'network.json') : [],
    );
    expect(all.some((e) => e.url.startsWith('data:'))).toBe(false);
    // An `<img src="">` also fires `error`, but is no load: exactly the three 404s are failed loads (never the page's own URL).
    expect(all.filter((e) => e.customError?.endsWith('load failed'))).toHaveLength(3);
    expect(bundles).toHaveLength(1);
    expect((bundles[0]?.request as { summary: string }).summary).toContain(
      'E2E after the resource failures',
    );
  });
});
