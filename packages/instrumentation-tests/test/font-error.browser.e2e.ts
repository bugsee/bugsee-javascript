// REAL-BROWSER e2e for failed web fonts (#505): an @font-face whose file is an HTTP 404 produces one failed `font` network
// entry (token redacted), and the collector records no upload-contract violation.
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

const scenarioPath = fileURLToPath(new URL('../app/font-error-scenario.ts', import.meta.url));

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

describe.each(ENGINES)('failed web fonts - real $name', (engine) => {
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
    bundles.flatMap((b) =>
      b.files['network.json'] ? readJson<NetworkEntry[]>(b, 'network.json') : [],
    );

  it('reports no internal SDK errors and no upload-contract violation', () => {
    expect(sdkErrors).toEqual([]);
    assertNoContractViolations(collector);
  });

  // Playwright's WebKit never dispatches `loadingerror` for this 404 (verified: the issue's own "Safari 10 (partial)"), so
  // there is nothing to report there; the in-page timeout in the scenario lets the run finish.
  const supported = engine.name !== 'WebKit';
  it.skipIf(!supported)(
    'files one failed `font` network entry for the 404 @font-face, with its descriptors and a redacted URL',
    () => {
      const failed = entries().filter((e) => e.customError === 'font load failed');
      expect(failed).toHaveLength(1);
      expect(failed[0]?.mechanism).toBe('fetch');
      expect((failed[0] as { custom?: { error?: string } }).custom?.error).toBe(
        'FontFace "E2EBroken" style=normal weight=700',
      );
      // Chromium exposes the failed font in resource timing (the address is then the real one); Firefox does not,
      // and then the entry carries the family placeholder, never a guessed address.
      expect(failed[0]?.url).toMatch(/^(font-face:E2EBroken|.*\/__404__\/e2e\.woff2)/);
      if (engine.name === 'Chromium') {
        expect(failed[0]?.url).toContain('/__404__/e2e.woff2');
        expect(failed[0]?.status).toBe(404);
      }
      expect(JSON.stringify(entries())).not.toContain('e2e-secret-91');
    },
  );

  it.skipIf(!supported)(
    'pairs the failure with its `before` and files no report of its own',
    () => {
      const all = entries();
      const error = all.find((e) => e.customError === 'font load failed');
      expect(all.some((e) => e.type === 'before' && e.id === error?.id)).toBe(true);
      expect(bundles).toHaveLength(1);
    },
  );
});
