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
type Bridge = BridgeState & { zone?: boolean; zonePatchedAfterLaunch?: boolean };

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
      ({ collector, bundles, sdkErrors, bridge } = await run(browser, '/zone', 19));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    it('the SDK left zone.js`s Promise alone: it is the same constructor and Zone.assertZonePatched() (NgZone) still passes (#634)', () => {
      expect(bridge.zonePatchedAfterLaunch).toBe(true);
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
      ['zr-in-zone', 'angular.error_handler'], // through the ErrorHandler (the adapter's mechanism)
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
          // the marker frame only: zone.js's string rejection is now ALSO located (#634), the native one (outside zone) cannot be
          frames: crash.exception.frames
            .slice(0, 1)
            .map((f) => f.trace.replaceAll(summary, '<value>')),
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

    // Issue #634: under zone.js `Promise` is ZoneAwarePromise, which the hook cannot replace (`Zone.assertZonePatched()` would throw), so the
    // call site of an app-raised stackless rejection is read from zone.js's own record of the unhandled rejection.
    describe('app-raised stackless rejections are located at their call site (#634)', () => {
      interface Frame {
        trace: string;
        origin?: string;
        user?: boolean;
      }
      const framesOf = (matches: (b: ParsedBundle) => boolean): Frame[] => {
        const bundle = bundles.find(matches);
        expect(bundle, 'no such report').toBeDefined();
        return readJson<{ exception: { frames: Frame[] } }>(bundle as ParsedBundle, 'crash.json')
          .exception.frames;
      };
      const mentions = (text: string) => (b: ParsedBundle) =>
        JSON.stringify(b.request).includes(text);

      // The marker frame ("the thrown value, unlocated") stays first for grouping; the located call site follows, tagged `origin: 'call'`.
      const located = (matches: (b: ParsedBundle) => boolean): Frame[] =>
        framesOf(matches).filter((f) => f.origin === 'call');

      it.each([
        ['zr-origin-executor', 'originFromExecutor'],
        ['zr-origin-static', 'originFromStatic'],
        ['zr-origin-resolvers', 'originFromWithResolvers'],
        ['zr-origin-chain', 'originFromChain'],
        ['zr-origin-method', 'originFromMethod'],
        ['zr-origin-throw', 'originFromThrow'],
      ])('%s: located, and the app function %s is on the call site', (reason, fn) => {
        const frames = located(mentions(reason));
        expect(frames.length).toBeGreaterThan(0);
        expect(
          frames
            .slice(0, 2)
            .map((f) => f.trace)
            .join('\n'),
        ).toContain(fn);
      });

      it('reject(null): located at the app function', () => {
        const frames = located((b) =>
          ((b.request as Request).labels ?? []).includes('rejection.reason:null'),
        );
        expect(
          frames
            .slice(0, 2)
            .map((f) => f.trace)
            .join('\n'),
        ).toContain('originFromNull');
      });

      it('an object reason is located too (found by identity)', () => {
        const frames = located(mentions('zrOriginObject'));
        expect(
          frames
            .slice(0, 2)
            .map((f) => f.trace)
            .join('\n'),
        ).toContain('originFromObject');
      });

      // Chromium and WebKit have no frame of the application for it (raised from zone.js's microtask drain); Firefox's async stack has
      // the `then` call. Either way, zone.js's drain loop is never given as the call site.
      it('a `throw` in a then callback is never located at zone.js`s drain', () => {
        const frames = located(mentions('zr-origin-then'));
        expect(frames[0]?.trace ?? '').not.toMatch(/zone\.js/);
      });

      it('inside an NgZone (the ErrorHandler path) it is located as well', () => {
        const frames = located(mentions('zr-origin-in-zone'));
        expect(frames.length).toBeGreaterThan(0);
        expect(frames[0]?.trace).not.toMatch(/zone\.js/);
      });

      it('the located call site starts in the application: zone.js`s resolver frames are cut off', () => {
        for (const reason of [
          'zr-origin-executor',
          'zr-origin-static',
          'zr-origin-resolvers',
          'zr-origin-chain',
          'zr-origin-method',
          'zr-origin-throw',
          'zr-origin-then',
        ]) {
          const traces = framesOf(mentions(reason)).map((f) => f.trace);
          expect(traces.join('\n')).not.toMatch(/resolvePromise|ZoneAwarePromise\.reject/);
          // the located call site starts at the application, never in zone.js's resolver
          const first = located(mentions(reason))[0]?.trace ?? '';
          expect(first).not.toMatch(/zone\.js/);
        }
      });
    });

    it('nothing else was uploaded', () => {
      expect(bundles).toHaveLength(19);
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
