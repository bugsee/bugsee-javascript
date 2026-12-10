// REAL Chromium, Firefox and WebKit with REAL zone.js: an unhandled promise rejection raised outside the Angular zone (the root zone)
// is reported by the Angular adapter's zone observer, ONCE; one inside an NgZone-like zone (reaches the ErrorHandler), a NATIVE
// promise (window event) and zone.js's wrapping mode (zone dispatches the window event itself) are each ONE report too: the observer
// never doubles a path that already reaches the SDK. Issue #358: before the observer zone.js swallowed the first two kinds (0 uploads).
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

const scenarioPath = fileURLToPath(new URL('../app/zone-rejection-scenario.ts', import.meta.url));

interface Request {
  type: string;
  summary: string;
  source?: { mechanism?: string };
  labels?: string[];
  description?: string;
}
type Bridge = BridgeState & { zone?: boolean };

async function run(browser: Browser, path: string, uploads: number) {
  const script = await bundleEntry(scenarioPath);
  const collector = await startMockCollector();
  const pages = await startPageServer(script, {
    assets: {
      '/zone.js': zoneJsSource(),
      // zone.js's WRAPPING mode: set BEFORE zone.js loads
      '/wrap.js': 'window.__zone_symbol__DISABLE_WRAPPING_UNCAUGHT_PROMISE_REJECTION = false;',
    },
    pages: {
      '/zone': ['/zone.js', '/scenario.js'],
      '/zone-wrap': ['/wrap.js', '/zone.js', '/scenario.js'],
    },
  });
  try {
    let settled: Bridge | undefined;
    const { sdkErrors, bridge } = await runPage(
      browser,
      pages.url,
      path,
      collector.url,
      async (_bridge, page) => {
        await waitForUploads(collector, uploads);
        await page.evaluate(() =>
          (window as unknown as { __E2E_SETTLE__: () => Promise<void> }).__E2E_SETTLE__(),
        );
        settled = (await page.evaluate(
          () => (window as unknown as { __E2E__: Bridge }).__E2E__,
        )) as Bridge;
      },
      { scenarioInPage: true },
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

const requestsOf = (bundles: ParsedBundle[], summary: string) =>
  bundles
    .map((b) => b.request as Request)
    // 'zr-native' must not match 'zr-native-string'
    .filter((r) => r.summary.includes(summary) && !r.summary.includes(`${summary}-`));

// The description's FIRST line is the shared "Rejected with ..." line; `@bugsee/browser` appends the page context below it.
describe.each(ENGINES)('zone.js unhandled rejections - real $name', (engine) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await engine.launch();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  describe('zone.js default (raw rejection)', () => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    let sdkErrors: string[];
    let bridge: Bridge;
    beforeAll(async () => {
      ({ collector, bundles, sdkErrors, bridge } = await run(browser, '/zone', 9));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    it('zone.js is loaded and the SDK reported no errors', () => {
      expect(bridge.zone).toBe(true);
      expect(sdkErrors).toEqual([]);
    });

    it.each([
      ['zr-root', 'unhandledrejection'],
      ['zr-string-reason', 'unhandledrejection'],
      ['zr-native', 'unhandledrejection'], // the window event
      ['zr-native-string', 'unhandledrejection'],
      ['zr-event', 'unhandledrejection'],
      ['zr-stackless', 'unhandledrejection'],
      ['zr-errorevent', 'unhandledrejection'],
      ['zr-native-event', 'unhandledrejection'],
      ['zr-in-zone', 'uncaught'], // through the ErrorHandler (the adapter's mechanism)
    ])('%s: exactly ONE report (%s)', (summary, mechanism) => {
      const reports = requestsOf(bundles, summary);
      expect(reports.map((r) => r.source?.mechanism)).toEqual([mechanism]);
    });

    it('a primitive reason is shaped like @bugsee/browser`s own (the native one): the same frames, never zone.js`s polyfill, and the same label', () => {
      const of = (summary: string) => {
        const bundle = bundles.find((b) => (b.request as Request).summary.includes(summary));
        expect(bundle).toBeDefined();
        const crash = readJson<{ exception: { frames: Array<{ trace: string }> } }>(
          bundle as ParsedBundle,
          'crash.json',
        );
        return {
          frames: crash.exception.frames.map((f) => f.trace.replaceAll(summary, '<value>')),
          labels: (bundle?.request as Request).labels,
          description: ((bundle?.request as Request).description ?? '')
            .split('\n')[0]
            ?.replaceAll(summary, '<value>'),
        };
      };
      const zone = of('zr-string-reason');
      expect(zone).toEqual(of('zr-native-string'));
      expect(zone.labels).toContain('rejection.reason:string');
      expect(zone.frames.join('\n')).not.toMatch(/zone/i);
    });

    it('a plain Event reason is described and shaped like @bugsee/browser`s own (the native one): title, frames, label', () => {
      const of = (summary: string) => {
        const bundle = bundles.find((b) => (b.request as Request).summary.includes(summary));
        expect(bundle).toBeDefined();
        const crash = readJson<{ exception: { frames: Array<{ trace: string }> } }>(
          bundle as ParsedBundle,
          'crash.json',
        );
        return {
          title: (bundle?.request as Request).summary.replaceAll(summary, '<value>'),
          frames: crash.exception.frames.map((f) => f.trace.replaceAll(summary, '<value>')),
          labels: (bundle?.request as Request).labels,
          description: ((bundle?.request as Request).description ?? '')
            .split('\n')[0]
            ?.replaceAll(summary, '<value>'),
        };
      };
      const zone = of('zr-event');
      expect(zone).toEqual(of('zr-native-event'));
      expect(zone.title).toMatch(/Event/);
      expect(zone.description).toContain('a value of type object');
      expect(zone.labels).toContain('rejection.reason:event');
    });

    it('an ErrorEvent carrying a thrown error is reported as THAT error: its own stack, no structural label', () => {
      const bundle = bundles.find((b) => (b.request as Request).summary.includes('zr-errorevent'));
      const crash = readJson<{ exception: { frames: Array<{ trace: string }> } }>(
        bundle as ParsedBundle,
        'crash.json',
      );
      expect(crash.exception.frames.length).toBeGreaterThan(0);
      expect((bundle?.request as Request).summary).not.toContain('zr-errorevent-msg');
      expect((bundle?.request as Request).labels ?? []).not.toContain('rejection.reason:event');
    });

    it('a stackless Error carries none of zone.js`s own frames (its drain loop is not the fault)', () => {
      const bundle = bundles.find((b) => (b.request as Request).summary.includes('zr-stackless'));
      expect(bundle).toBeDefined();
      const crash = readJson<{ exception: { frames: Array<{ trace: string }> } }>(
        bundle as ParsedBundle,
        'crash.json',
      );
      expect(crash.exception.frames.map((f) => f.trace).join('\n')).not.toMatch(/zone/i);
    });

    it('nothing else was uploaded', () => {
      expect(bundles).toHaveLength(9);
    });
  });

  describe('zone.js wrapping mode (zone dispatches the window event itself)', () => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    let sdkErrors: string[];
    beforeAll(async () => {
      ({ collector, bundles, sdkErrors } = await run(browser, '/zone-wrap?wrap=1', 2));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    // zone.js 0.16.3's own dispatch throws in every engine here; Chromium and WebKit still deliver the window event one task later, Firefox
    // never does. So the observer always reports: an Error is the same object on both paths (reported once by core); a primitive may be
    // reported twice on Chromium and WebKit, and never lost on Firefox.
    it('an Error is reported ONCE, a primitive at least once (never lost)', () => {
      expect(sdkErrors).toEqual([]);
      expect(
        requestsOf(bundles, 'zr-wrapped').filter((r) => !r.summary.includes('-string')),
      ).toHaveLength(1);
      const primitive = requestsOf(bundles, 'zr-wrapped-string');
      expect(primitive.length).toBeGreaterThanOrEqual(1);
      expect(primitive.length).toBeLessThanOrEqual(2);
      expect(new Set(primitive.map((r) => r.source?.mechanism))).toEqual(
        new Set(['unhandledrejection']),
      );
    });
  });
});
