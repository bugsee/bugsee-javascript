// REAL Chromium, Firefox and WebKit (#659): a browser JS error whose page stays alive is an UNHANDLED ERROR, not a crash. A window
// `error`, an unhandled rejection and a framework hook with no recovery path (a React boundary with no `fallback`) are all filed as
// type `error` with `crash.json` `handled: false`. "Crash" is reserved for the page dying (`abnormal-termination.browser.e2e.ts`
// pins that: a killed tab still files a crash).
import { fileURLToPath } from 'node:url';
import {
  type MockCollector,
  type ParsedBundle,
  parseBundles,
  readJson,
  startMockCollector,
} from '@bugsee/e2e-kit';
import type { FRAMEWORK_REPORT_MECHANISMS } from '@bugsee/protocol';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleEntry, runPage, startPageServer, waitForUploads } from './support/browser-harness';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

interface Request {
  type: string;
  summary: string;
  source: { type: string; mechanism: string };
}

describe.each(
  ENGINES,
)('unhandled errors on a live page are errors, not crashes - real $name', (engine) => {
  let browser: Browser;
  let collector: MockCollector;
  let bundles: ParsedBundle[];
  let sdkErrors: string[];

  beforeAll(async () => {
    browser = await engine.launch();
    const script = await bundleEntry(
      fileURLToPath(new URL('../app/unhandled-errors-browser-scenario.ts', import.meta.url)),
    );
    collector = await startMockCollector();
    const pages = await startPageServer(script);
    try {
      sdkErrors = (
        await runPage(browser, pages.url, '/', collector.url, async () => {
          await waitForUploads(collector, 3);
          await new Promise((resolve) => setTimeout(resolve, 1000)); // room for a report that must not come
        })
      ).sdkErrors;
    } finally {
      await pages.close();
    }
    bundles = parseBundles(collector);
  }, 120_000);

  afterAll(async () => {
    await collector?.close();
    await browser?.close();
  });

  it.each([
    ['unh-onerror', 'uncaught'],
    ['unh-rejection', 'unhandledrejection'],
    [
      'unh-framework-hook',
      'react.error_boundary' satisfies (typeof FRAMEWORK_REPORT_MECHANISMS)[number],
    ],
  ])('%s: ONE report, type error, handled: false', (summary, mechanism) => {
    expect(sdkErrors).toEqual([]);
    const reports = bundles.filter((b) => (b.request as Request).summary === summary);
    expect(reports).toHaveLength(1);
    const request = (reports[0] as ParsedBundle).request as Request;
    expect(request.type).toBe('error');
    expect(request.source.type).toBe('error');
    expect(request.source.mechanism).toBe(mechanism);
    expect(readJson<{ handled: boolean }>(reports[0] as ParsedBundle, 'crash.json').handled).toBe(
      false,
    );
  });

  it('no report of the page is a crash', () => {
    expect(bundles.map((b) => (b.request as Request).type)).not.toContain('crash');
  });
});
