// REAL Chromium, Firefox and WebKit: flood control of the errors a framework adapter reports. An adapter (Angular's ErrorHandler, a
// React/Vue/Svelte/Solid boundary, reached here through `reportReactError`, the same `@bugsee/web-adapter` seam) reports an error with
// `logException`, and the SAME thrown object then reaches the SDK's window `error` detector, which makes that one report unhandled
// (`handled: false`; an error, never a crash, #659). Both used to bypass flood control (`logException` is exempt and the upgrade is not charged): 25 throws uploaded 25 reports.
// The adapter's report is a DETECTED report now (`detected: true`): the budget is spent once per incident, a dropped incident stays
// quiet when the window `error` meets it, and the drop is counted and noted. The application's OWN `logException` stays uncapped.
import { fileURLToPath } from 'node:url';
import {
  type MockCollector,
  type ParsedBundle,
  parseBundles,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type BridgeState,
  bundleEntry,
  runPage,
  startPageServer,
  waitForUploads,
} from './support/browser-harness';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

const scenarioPath = fileURLToPath(
  new URL('../app/detected-adapter-flood-scenario.ts', import.meta.url),
);

interface Request {
  type: string;
  summary: string;
  description?: string;
}

async function run(
  browser: Browser,
  query: string,
  uploads: number,
): Promise<{ collector: MockCollector; bundles: ParsedBundle[]; sdkErrors: string[] }> {
  const script = await bundleEntry(scenarioPath);
  const collector = await startMockCollector();
  let pages: Awaited<ReturnType<typeof startPageServer>> | undefined;
  let succeeded = false;
  try {
    pages = await startPageServer(script, {});
    const { sdkErrors } = await runPage(
      browser,
      pages.url,
      `/?case=${query}`,
      collector.url,
      async (_bridge: BridgeState, page) => {
        await waitForUploads(collector, uploads);
        // A late EXTRA report must not slip past the exact counts: settle and flush once more before counting.
        await page.evaluate(() =>
          (window as unknown as { __E2E_SETTLE__: () => Promise<void> }).__E2E_SETTLE__(),
        );
      },
      { scenarioInPage: false },
    );
    succeeded = true;
    return { collector, bundles: parseBundles(collector), sdkErrors };
  } finally {
    await pages?.close();
    if (!succeeded) await collector.close(); // the caller never gets the collector of a failed run
  }
}

const summariesOf = (bundles: ParsedBundle[], summary: string): Request[] =>
  bundles.map((b) => b.request as Request).filter((r) => r.summary === summary);

describe.each(ENGINES)('flood control of adapter-reported errors - real $name', (engine) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await engine.launch();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  describe.each([
    [
      'listener',
      "a window `error` listener hands every error to the adapter (Angular's global listeners)",
    ],
    ['rethrow', 'the handler logs through the adapter and rethrows'],
  ])('%s: %s', (query) => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    let sdkErrors: string[];
    beforeAll(async () => {
      // 5 of the 25 + the different error after the flood.
      ({ collector, bundles, sdkErrors } = await run(browser, query, 6));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    it('uploads 5 of the 25 identical errors (one report per incident, an error), not 25', () => {
      const flood = summariesOf(bundles, 'adapter flood');
      expect(flood).toHaveLength(5);
      expect(flood.every((r) => r.type === 'error')).toBe(true);
      // The ADAPTER filed them (its component stack is on every one), and the window error met the same objects: not the detector alone.
      expect(flood.every((r) => (r.description ?? '').includes('AdapterProbe'))).toBe(true);
      expect(summariesOf(bundles, 'after the flood')).toHaveLength(1);
      expect(bundles).toHaveLength(6);
      expect(collector.issues.length).toBe(6);
    });

    it('the drop is counted: onError once, and the next report carries the Not sent note', () => {
      expect(sdkErrors.filter((e) => /flood control/i.test(e))).toHaveLength(1);
      expect(sdkErrors.filter((e) => !/flood control/i.test(e))).toEqual([]);
      const after = summariesOf(bundles, 'after the flood')[0];
      expect(after?.description ?? '').toMatch(
        /Not sent \(flood control\): 20 detected reports since the previous detected report sent/,
      );
    });
  });

  describe("the application's own logException + rethrow loop", () => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    let sdkErrors: string[];
    beforeAll(async () => {
      ({ collector, bundles, sdkErrors } = await run(browser, 'explicit', 26));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    it("stays uncapped by design: it is the application's data (25 of 25, no flood control)", () => {
      expect(summariesOf(bundles, 'explicit flood')).toHaveLength(25);
      expect(sdkErrors.filter((e) => /flood control/i.test(e))).toEqual([]);
    });
  });
});
