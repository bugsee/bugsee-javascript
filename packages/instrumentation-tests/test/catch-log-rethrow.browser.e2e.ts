// REAL Chromium, Firefox and WebKit: one thrown object that the application logs AND lets escape (`catch (e) { logException(e); throw e }`,
// a requestAnimationFrame callback, its own window `error` listener, React 18 production without a boundary, zone.js) is ONE report,
// the crash (round 15, finding 5). WebKit fires the window `error` event after the queued microtasks, so the logged report used to be
// in assembly already and the crash was filed beside it: two reports, two issues (the worker signs `handled`). The browser now holds a
// logged report for one task (`holdLoggedReport`), so the crash of the same task upgrades it. Also: a report logged and never
// rethrown is still sent, an awaited logException resolves promptly, and an eval frame's origin URL is scrubbed.
import { fileURLToPath } from 'node:url';
import {
  type MockCollector,
  type ParsedBundle,
  parseBundles,
  readJson,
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
  zoneJsSource,
} from './support/browser-harness';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

const scenarioPath = fileURLToPath(
  new URL('../app/catch-log-rethrow-scenario.ts', import.meta.url),
);

interface Request {
  type: string;
  summary: string;
}
interface Crash {
  handled: boolean;
  exception: { frames: Array<{ trace: string }> };
}
type Bridge = BridgeState & { awaitedMs?: number; awaitedUnflushed?: boolean; zone?: boolean };

async function run(
  browser: Browser,
  path: string,
  uploads: number,
  server: Parameters<typeof startPageServer>[1],
  scenarioInPage: boolean,
): Promise<{
  collector: MockCollector;
  bundles: ParsedBundle[];
  sdkErrors: string[];
  bridge: Bridge;
}> {
  const script = await bundleEntry(scenarioPath);
  const collector = await startMockCollector();
  const pages = await startPageServer(script, server);
  try {
    let settled: Bridge | undefined;
    const { sdkErrors, bridge } = await runPage(
      browser,
      pages.url,
      path,
      collector.url,
      async (_bridge, page) => {
        await waitForUploads(collector, uploads);
        // A late SECOND report must not slip past the exact counts: settle and flush once more before counting.
        await page.evaluate(() =>
          (window as unknown as { __E2E_SETTLE__: () => Promise<void> }).__E2E_SETTLE__(),
        );
        settled = (await page.evaluate(
          () => (window as unknown as { __E2E__: Bridge }).__E2E__,
        )) as Bridge;
      },
      { scenarioInPage },
    );
    return {
      collector,
      bundles: parseBundles(collector),
      sdkErrors,
      bridge: settled ?? (bridge as Bridge),
    };
  } finally {
    await pages.close();
  }
}

/** The reports filed for one case, by its summary. */
const reportsOf = (bundles: ParsedBundle[], summary: string) =>
  bundles
    .map((bundle) => ({
      request: bundle.request as Request,
      crash: readJson<Crash>(bundle, 'crash.json'),
    }))
    .filter(({ request }) => request.summary.includes(summary));

const ESCAPING = [
  'clr-timeout',
  'clr-raf',
  'clr-listener',
  'clr-app-onerror',
  'clr-react-no-boundary',
];
const ZONE = ['clr-zone-propagate', 'clr-zone-catch-log-rethrow'];

describe.each(ENGINES)('logged AND escaping: one report - real $name', (engine) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await engine.launch();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  describe('a plain page', () => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    let sdkErrors: string[];
    let bridge: Bridge;
    beforeAll(async () => {
      // the five escaping cases, the handled-only one and the awaited one
      ({ collector, bundles, sdkErrors, bridge } = await run(browser, '/?case=main', 7, {}, false));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    it('no SDK errors, and exactly the expected reports (nothing extra)', () => {
      expect(sdkErrors).toEqual([]);
      expect(bundles.map((b) => (b.request as Request).summary).sort()).toEqual(
        [...ESCAPING, 'clr-handled-only', 'clr-awaited'].sort(),
      );
    });

    it.each(ESCAPING)('%s: ONE report, the crash (handled: false)', (summary) => {
      const reports = reportsOf(bundles, summary);
      expect(reports.map(({ request, crash }) => [request.type, crash.handled])).toEqual([
        ['crash', false],
      ]);
    });

    it('a report logged and never rethrown is sent as the handled error', () => {
      expect(
        reportsOf(bundles, 'clr-handled-only').map(({ request, crash }) => [
          request.type,
          crash.handled,
        ]),
      ).toEqual([['error', true]]);
    });

    // Not a clock bound (5 s flaked on WebKit at load ~90: 5.7 s): the one-task length of the hold is pinned by `next-task.test.ts`
    // and the client's hold tests. What only a real page shows: the hold releases ITSELF, without a flush or a page hide.
    it('an awaited logException resolves on its own, before anything flushes the client', () => {
      expect(bridge.awaitedMs).toBeTypeOf('number');
      expect(bridge.awaitedUnflushed).toBe(true);
    });
  });

  describe('a zone.js (Angular) page', () => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    let sdkErrors: string[];
    let bridge: Bridge;
    beforeAll(async () => {
      ({ collector, bundles, sdkErrors, bridge } = await run(
        browser,
        '/zone?case=main',
        9,
        {
          assets: { '/zone.js': zoneJsSource() },
          pages: { '/zone': ['/zone.js', '/scenario.js'] },
        },
        true,
      ));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    it('zone.js is loaded and no SDK errors', () => {
      expect(bridge.zone).toBe(true);
      expect(sdkErrors).toEqual([]);
    });

    it.each([...ESCAPING, ...ZONE])('%s: ONE report, the crash (handled: false)', (summary) => {
      const reports = reportsOf(bundles, summary);
      expect(reports.map(({ request, crash }) => [request.type, crash.handled])).toEqual([
        ['crash', false],
      ]);
    });
  });

  describe('a `before` that drops ONE report type (only an explicit null vetoes THAT report)', () => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    let sdkErrors: string[];
    beforeAll(async () => {
      ({ collector, bundles, sdkErrors } = await run(browser, '/?case=veto', 2, {}, false));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    it('no SDK errors, and exactly one report per case', () => {
      expect(sdkErrors).toEqual([]);
      expect(bundles.map((b) => (b.request as Request).summary).sort()).toEqual([
        'clr-veto-crash',
        'clr-veto-error',
      ]);
    });

    it('the logged ERROR vetoed: its rethrow is filed as the crash', () => {
      expect(
        reportsOf(bundles, 'clr-veto-error').map(({ request, crash }) => [
          request.type,
          crash.handled,
        ]),
      ).toEqual([['crash', false]]);
    });

    it('the CRASH vetoed: a later rejection of the same object is filed as the error', () => {
      expect(reportsOf(bundles, 'clr-veto-crash').map(({ request }) => request.type)).toEqual([
        'error',
      ]);
    });
  });

  describe('frames of code run through eval / new Function', () => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    let sdkErrors: string[];
    beforeAll(async () => {
      ({ collector, bundles, sdkErrors } = await run(
        browser,
        '/eval?case=eval',
        2,
        { pages: { '/eval': ['/scenario.js?token=SECRETTOKEN'] } },
        true,
      ));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    it('both are reported, and no frame, source or description carries the script URL token', () => {
      expect(sdkErrors).toEqual([]);
      for (const summary of ['clr-eval', 'clr-function']) {
        expect(reportsOf(bundles, summary)).toHaveLength(1);
      }
      for (const bundle of bundles) {
        expect(JSON.stringify(readJson(bundle, 'crash.json'))).not.toContain('SECRETTOKEN');
        expect(JSON.stringify(bundle.request)).not.toContain('SECRETTOKEN');
      }
    });

    it.runIf(engine.name === 'Chromium')(
      'Chromium names the eval origin (`eval at`), its script URL sanitised',
      () => {
        const traces = reportsOf(bundles, 'clr-eval').flatMap(({ crash }) =>
          crash.exception.frames.map((f) => f.trace),
        );
        const evalFrame = traces.find((trace) => trace.includes('eval at'));
        expect(evalFrame, JSON.stringify(traces)).toBeDefined();
        expect(evalFrame).toMatch(/eval at \S+ \(http:\/\/127\.0\.0\.1:\d+\/scenario\.js\?token=/);
      },
    );
  });
});
