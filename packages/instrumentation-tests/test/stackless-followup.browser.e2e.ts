// REAL-BROWSER e2e for the stackless follow-up (headless Chromium, Firefox, WebKit), asserted on the bundles that reached the collector:
//  - a value with no `cause`, or a primitive one, never borrows the call site of an earlier `reject(undefined)` / `reject('timeout')`;
//  - a Firefox-XPCOM-like NS_ERROR value is named and located by its own fields, with a query-free, load-stable trace;
//  - flood control: the same uncaught error in a tight loop and across timers sends only the budgeted reports, and the drop is counted.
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
import { BEFORE_CASE_UPLOADS, judgeBeforeCases } from './support/before-cases-oracle';
import {
  type BridgeState,
  bundleEntry,
  runPage,
  startPageServer,
  waitForUploads,
  zoneJsSource,
} from './support/browser-harness';

const scenarioPath = fileURLToPath(
  new URL('../app/stackless-followup-scenario.ts', import.meta.url),
);

interface Request {
  summary: string;
  description?: string;
}
interface Frame {
  trace: string;
  user?: boolean;
  data?: { source?: string; member?: string; line?: number };
}
interface Crash {
  exception: { name: string; reason?: string; frames: Frame[] };
}

// `E2E_ENGINE=Firefox` runs one engine (repeated runs when hunting a flake); unset, all three.
const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

/** The page a case runs on: the path, what the server serves for it, and whether its HTML loads the scenario itself. */
interface PageShape {
  path: string;
  server: Parameters<typeof startPageServer>[1];
  scenarioInPage?: boolean;
}
const PLAIN_PAGE: PageShape = { path: '/', server: { assets: {}, pages: {} } };

async function run(
  browser: Browser,
  which:
    | 'origins'
    | 'flood'
    | 'executor'
    | 'network'
    | 'statics'
    | 'history'
    | 'rrweb'
    | 'origin-flood'
    | 'audio-close-flood'
    | 'audio-decode-flood'
    | 'before',
  uploads: number,
  query = '',
  shape: PageShape = PLAIN_PAGE,
): Promise<{
  collector: MockCollector;
  bundles: ParsedBundle[];
  sdkErrors: string[];
  bridge: BridgeState;
}> {
  const script = await bundleEntry(scenarioPath);
  const collector = await startMockCollector();
  const pages = await startPageServer(script, shape.server);
  try {
    let settled: BridgeState | undefined;
    const { sdkErrors, bridge } = await runPage(
      browser,
      pages.url,
      `${shape.path}?case=${which}${query}`,
      collector.url,
      async (_bridge, page) => {
        await waitForUploads(collector, uploads);
        // A late extra report must not slip past the exact counts below: settle and flush the page once more, which resolves only
        // after every report built by then has finished its upload, so anything beyond `uploads` is in the collector before we count.
        await page.evaluate(() =>
          (window as unknown as { __E2E_SETTLE__: () => Promise<void> }).__E2E_SETTLE__(),
        );
        settled = (await page.evaluate(
          () => (window as unknown as { __E2E__: BridgeState }).__E2E__,
        )) as BridgeState;
      },
      { scenarioInPage: shape.scenarioInPage === true },
    );
    // The bridge as it is now (after the settle), not as it was when the case finished.
    return { collector, bundles: parseBundles(collector), sdkErrors, bridge: settled ?? bridge };
  } finally {
    await pages.close();
  }
}

const reportOf = (bundle: ParsedBundle): { request: Request; crash: Crash } => ({
  request: bundle.request as Request,
  crash: readJson<Crash>(bundle, 'crash.json'),
});

describe.each(ENGINES)('stackless follow-up - real $name', (engine) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await engine.launch();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  describe('origin lookup and an NS_ERROR-like value', () => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    let sdkErrors: string[];
    beforeAll(async () => {
      ({ collector, bundles, sdkErrors } = await run(browser, 'origins', 8));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    const find = (text: string): { request: Request; crash: Crash } => {
      const found = bundles.find((b) => JSON.stringify(b.request).includes(text));
      expect(
        found,
        `no report mentions ${text}; summaries: ${JSON.stringify(bundles.map((b) => (b.request as Request).summary))}`,
      ).toBeDefined();
      return reportOf(found as ParsedBundle);
    };

    it('reports no internal SDK errors or contract violations, and exactly the eight reports', () => {
      expect(sdkErrors).toEqual([]);
      assertNoContractViolations(collector);
      expect(bundles).toHaveLength(8);
    });

    it('the reject(undefined) itself is located at its call', () => {
      const undefinedReport = bundles
        .map(reportOf)
        .find(({ request }) => request.summary === 'undefined');
      expect(undefinedReport, 'no `undefined` rejection report').toBeDefined();
      expect(
        undefinedReport?.crash.exception.frames.some((f) =>
          f.trace.includes('rejectsUndefinedFirst'),
        ),
      ).toBe(true);
    });

    it('a thrown object with no cause does NOT borrow the reject(undefined) call site', () => {
      const { crash } = find('E2E_NO_CAUSE');
      expect(crash.exception.frames.length).toBeGreaterThan(0);
      expect(crash.exception.frames.every((f) => !f.trace.includes('rejectsUndefinedFirst'))).toBe(
        true,
      );
    });

    it("the reject('timeout') itself is located at its call", () => {
      const timeout = bundles.map(reportOf).find(({ request }) => request.summary === 'timeout');
      expect(timeout, "no 'timeout' rejection report").toBeDefined();
      expect(
        timeout?.crash.exception.frames.some((f) => f.trace.includes('rejectsTimeoutText')),
      ).toBe(true);
    });

    it("values whose cause is the TEXT 'timeout' do NOT borrow the reject('timeout') call site", () => {
      for (const text of ['E2E text cause', 'E2E stripped text cause']) {
        const { crash } = find(text);
        expect(crash.exception.frames.length).toBeGreaterThan(0);
        expect(
          crash.exception.frames.every((f) => !f.trace.includes('rejectsTimeoutText')),
          `${text}: ${JSON.stringify(crash.exception.frames)}`,
        ).toBe(true);
      }
    });

    it('a stack-stripped Error with no cause does NOT borrow it either', () => {
      const { crash } = find('E2E stripped stack');
      expect(crash.exception.frames.length).toBeGreaterThan(0);
      expect(crash.exception.frames.every((f) => !f.trace.includes('rejectsUndefinedFirst'))).toBe(
        true,
      );
    });

    it('an NS_ERROR-like value is named by its NS_ERROR name and located by its own filename/lineNumber, query-free, the same both times', () => {
      const ns = bundles
        .map(reportOf)
        .filter(({ crash }) => crash.exception.name === 'NS_ERROR_NOT_INITIALIZED');
      expect(ns).toHaveLength(2); // uncaught (window error) + unhandled rejection
      for (const { request, crash } of ns) {
        expect(request.summary).toBe('E2E component not initialized');
        expect(crash.exception.reason).toBe('E2E component not initialized');
        expect(crash.exception.frames[0]?.trace).toMatch(
          /^at <anonymous> \(https?:\/\/[^)?]+\/vendor\/widget\.js:12:7\)$/,
        );
        expect(crash.exception.frames[0]?.data?.source).toMatch(/\/vendor\/widget\.js\?build=/);
        expect(JSON.stringify(request)).not.toContain('JS frame');
      }
      // Two instances with DIFFERENT query strings: one grouping location.
      expect(ns[0]?.crash.exception.frames[0]?.trace).toBe(ns[1]?.crash.exception.frames[0]?.trace);
      expect(ns[0]?.crash.exception.frames[0]?.data?.source).not.toBe(
        ns[1]?.crash.exception.frames[0]?.data?.source,
      );
    });
  });

  describe("the SDK's own frames are never the application's", () => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    beforeAll(async () => {
      ({ collector, bundles } = await run(browser, 'executor', 2));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    // The hook's functions, as the (unminified) bundle names them: V8 says `Object.construct`, SpiderMonkey and JSC `construct`.
    const SDK_FUNCTION = /(?:^|\.)(?:instrumented|construct)$/;
    // The engine's own frames: V8's `new Promise (<anonymous>)`, JSC's `Promise ([native code])` (which JSC puts FIRST).
    const ENGINE_NATIVE = /\((?:\[native code\]|<anonymous>)\)$/;
    // Measured: every engine shows the hook's `construct` trap; V8 and JSC show native Promise frames too, SpiderMonkey none.
    const SHOWS_NATIVE = engine.name !== 'Firefox';

    const check = (summary: RegExp, appFunction: string) => {
      const report = bundles.map(reportOf).find(({ request }) => summary.test(request.summary));
      const summaries = JSON.stringify(bundles.map((b) => (b.request as Request).summary));
      expect(report, `no report matching ${summary}; got ${summaries}`).toBeDefined();
      const frames = report?.crash.exception.frames ?? [];
      const shown = JSON.stringify(frames);
      const sdk = frames.filter((f) => SDK_FUNCTION.test(f.data?.member ?? ''));
      expect(sdk.length, shown).toBeGreaterThan(0); // never vacuous: the hook's frames ARE on this stack
      expect(
        sdk.every((f) => f.user === false),
        shown,
      ).toBe(true);
      const native = frames.filter((f) => ENGINE_NATIVE.test(f.trace));
      if (SHOWS_NATIVE) expect(native.length, shown).toBeGreaterThan(0);
      expect(
        native.every((f) => f.user === false),
        shown,
      ).toBe(true);
      const firstUser = frames.find((f) => f.user === true);
      expect(firstUser?.data?.member, shown).toContain(appFunction);
    };

    it("an error thrown inside an application executor: the first user frame is the application's", () => {
      check(/thrown in an executor/, 'appExecutor');
    });

    it("a TypeError the engine raises calling a non-callable executor: the first user frame is the application's, not the hook's", () => {
      check(/class|constructor/i, 'appPassesAClass');
    });
  });

  describe("the SDK network wrappers are never the application's frame", () => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    beforeAll(async () => {
      ({ collector, bundles } = await run(browser, 'network', 5));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    // Each failure is raised where an SDK wrapper calls the platform, and the wrapper is bundled into the application's own file
    // (scenario.js). Measured: Chromium and Firefox show the wrapper's frame on every one; WebKit omits it on `XMLHttpRequest.open`, and
    // its fetch rejection ("Load failed") carries no stack at all (fetch has no async-origin wrapper: the network interceptor owns it).
    const IN_THE_BUNDLE = /scenario\.js:\d+:\d+\)?$/;
    // Engines share messages across these failures ("The string did not match the expected pattern."), so each report is found by
    // the application function it was raised in: a frame of that name anywhere on its stack.
    const check = (appFunction: string, wrapperShown: boolean) => {
      const report = bundles
        .map(reportOf)
        .find(({ crash }) =>
          crash.exception.frames.some((f) => f.data?.member?.includes(appFunction)),
        );
      const summaries = JSON.stringify(bundles.map((b) => (b.request as Request).summary));
      expect(report, `no report raised in ${appFunction}; got ${summaries}`).toBeDefined();
      const frames = report?.crash.exception.frames ?? [];
      const shown = JSON.stringify(frames);
      const firstUser = frames.findIndex((f) => f.user === true);
      // Never vacuous: the wrapper's frame IS on the stack, in the application's own file, above the application's call.
      const wrapper = frames.slice(0, firstUser).filter((f) => IN_THE_BUNDLE.test(f.trace));
      if (wrapperShown) expect(wrapper.length, shown).toBeGreaterThan(0);
      expect(
        wrapper.every((f) => f.user === false),
        shown,
      ).toBe(true);
      expect(frames[firstUser]?.data?.member, shown).toContain(appFunction);
    };

    it('reports every failure (five)', () => {
      expect(bundles).toHaveLength(5);
    });

    it('an unhandled fetch to a closed port: the first user frame is the call site', () => {
      if (engine.name === 'WebKit') {
        // No stack: located by its marker, never by a frame of ours.
        const report = bundles
          .map(reportOf)
          .find(({ request }) => /Load failed/.test(request.summary));
        expect(report).toBeDefined();
        const frames = report?.crash.exception.frames ?? [];
        expect(
          frames.some((f) => IN_THE_BUNDLE.test(f.trace)),
          JSON.stringify(frames),
        ).toBe(false);
        return;
      }
      check('appFetchesAClosedPort', true);
    });

    it('XMLHttpRequest.open with an invalid method', () => {
      check('appOpensAnInvalidXhr', engine.name !== 'WebKit');
    });

    it('new WebSocket with an invalid scheme', () => {
      check('appConnectsToAnInvalidWebSocket', true);
    });

    it('WebSocket.send before the socket is open', () => {
      check('appSendsBeforeTheSocketIsOpen', true);
    });

    it('new EventSource with an invalid URL', () => {
      check('appSubscribesToAnInvalidEventSource', true);
    });
  });

  describe("the rejection hook's forwarded statics and reject are never the application's frame", () => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    beforeAll(async () => {
      ({ collector, bundles } = await run(browser, 'statics', 3));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    // The hook is bundled into the application's own file (scenario.js). Measured: Chromium and Firefox show the forwarding wrapper's
    // frame under `all` / `race`; WebKit omits it (only `all ([native code])` sits above the application's call). Every engine shows
    // the hook's `reject` wrapper (`reject` / `rejectWithOrigin`) when the engine calls it unbound.
    const IN_THE_BUNDLE = /scenario\.js:\d+:\d+\)?$/;
    const HOOK_REJECT = /^(?:reject|rejectWithOrigin)$/;
    const framesRaisedIn = (appFunction: string): Frame[] => {
      const report = bundles
        .map(reportOf)
        .find(({ crash }) =>
          crash.exception.frames.some((f) => f.data?.member?.includes(appFunction)),
        );
      const summaries = JSON.stringify(bundles.map((b) => (b.request as Request).summary));
      expect(report, `no report raised in ${appFunction}; got ${summaries}`).toBeDefined();
      return report?.crash.exception.frames ?? [];
    };

    it('reports every refusal (three)', () => {
      expect(bundles).toHaveLength(3);
    });

    it.each([
      'appCallsPromiseAll',
      'appCallsPromiseRace',
    ])('%s: the first user frame is the call site, never the forwarding wrapper', (appFunction) => {
      const frames = framesRaisedIn(appFunction);
      const shown = JSON.stringify(frames);
      const firstUser = frames.findIndex((f) => f.user === true);
      const wrapper = frames.slice(0, firstUser).filter((f) => IN_THE_BUNDLE.test(f.trace));
      if (engine.name !== 'WebKit') expect(wrapper.length, shown).toBeGreaterThan(0); // never vacuous
      expect(frames[firstUser]?.data?.member, shown).toBe(appFunction);
    });

    it("p.catch(Promise.reject): the hook's reject wrapper the engine called is never the user's frame", () => {
      const report = bundles
        .map(reportOf)
        .find(({ crash }) =>
          crash.exception.frames.some(
            (f) => IN_THE_BUNDLE.test(f.trace) && HOOK_REJECT.test(f.data?.member ?? ''),
          ),
        );
      expect(
        report,
        JSON.stringify(bundles.map((b) => (b.request as Request).summary)),
      ).toBeDefined();
      const frames = report?.crash.exception.frames ?? [];
      const hook = frames.filter(
        (f) => IN_THE_BUNDLE.test(f.trace) && HOOK_REJECT.test(f.data?.member ?? ''),
      );
      expect(hook.length, JSON.stringify(frames)).toBeGreaterThan(0);
      expect(
        hook.every((f) => f.user === false),
        JSON.stringify(frames),
      ).toBe(true);
      // Firefox keeps the async parent (`promise callback*appCatchesWithAnUnboundReject`): then it is the first user frame.
      if (engine.name === 'Firefox') {
        expect(frames.find((f) => f.user === true)?.data?.member, JSON.stringify(frames)).toContain(
          'appCatchesWithAnUnboundReject',
        );
      }
    });
  });

  describe("the SDK's History wrapper is never the application's frame", () => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    beforeAll(async () => {
      ({ collector, bundles } = await run(browser, 'history', 2));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    // The page hides the Navigation API, so the SDK wraps the History methods: the wrapper, bundled into scenario.js, sits between the
    // native method and the application's call.
    it.each([
      ['appPushesAnUncloneableState', /DataCloneError|clone/i],
      ['appReplacesWithAnotherOrigin', /SecurityError|origin|insecure/i],
    ])('%s: the first user frame is the call site', (appFunction, reason) => {
      const report = bundles
        .map(reportOf)
        .find(({ crash }) =>
          crash.exception.frames.some((f) => f.data?.member?.includes(appFunction)),
        );
      const summaries = JSON.stringify(bundles.map((b) => (b.request as Request).summary));
      expect(report, `no report raised in ${appFunction}; got ${summaries}`).toBeDefined();
      const frames = report?.crash.exception.frames ?? [];
      const shown = JSON.stringify(frames);
      expect(`${report?.crash.exception.name} ${report?.request.summary}`, shown).toMatch(reason);
      const firstUser = frames.findIndex((f) => f.user === true);
      // Never vacuous: the wrapper's frame IS on the stack, in the application's own file, above the application's call.
      expect(
        frames.slice(0, firstUser).some((f) => /scenario\.js:\d+:\d+\)?$/.test(f.trace)),
        shown,
      ).toBe(true);
      expect(frames[firstUser]?.data?.member, shown).toContain(appFunction);
    });
  });

  // Every rrweb page links a stylesheet (the application's `replaceSync` refusal is on it) and has no inline style.
  const CSS = { '/e2e.css': 'body { margin: 0 }' };
  const HEAD_PAGE: PageShape = {
    path: '/head',
    scenarioInPage: true,
    server: {
      assets: { ...CSS, '/slow.js': '' },
      delays: { '/slow.js': 1500 },
      pages: { '/head': ['/scenario.js', '/slow.js'] },
      stylesheets: { '/head': ['/e2e.css'] },
    },
  };
  const RRWEB_PAGES: Array<{ label: string; shape: PageShape; query?: string }> = [
    {
      label: 'a plain page',
      shape: { path: '/rrweb', server: { assets: CSS, stylesheets: { '/rrweb': ['/e2e.css'] } } },
    },
    {
      // Angular's page shape: zone.js replaces the global Promise, while DOM methods still return NATIVE promises.
      label: 'a zone.js page',
      shape: {
        path: '/zone',
        server: {
          assets: { ...CSS, '/zone.js': zoneJsSource() },
          pages: { '/zone': ['/zone.js'] },
          stylesheets: { '/zone': ['/e2e.css'] },
        },
      },
    },
    {
      label: "a page under a strict style-src CSP ('self', no inline style)",
      shape: {
        path: '/csp',
        server: {
          assets: CSS,
          stylesheets: { '/csp': ['/e2e.css'] },
          headers: { '/csp': { 'content-security-policy': "style-src 'self'" } },
        },
      },
    },
    {
      // The SDK launched from the page's head while it is still parsing (a slow script after it): rrweb patches only at `load`.
      label: 'a page that launches while still loading',
      shape: HEAD_PAGE,
    },
    {
      // The recorder restarts before `load`: rrweb's new `load` listener is added after the probe's deferred one.
      label: 'a page still loading, with a blackout begun and ended before load',
      shape: HEAD_PAGE,
      query: '&blackout=restart',
    },
    {
      // No recording at `load` at all: the probe must wait for the next one.
      label: 'a page still loading, with a blackout across load',
      shape: HEAD_PAGE,
      query: '&blackout=across',
    },
  ];

  describe.each(
    RRWEB_PAGES,
  )("the replay recorder's patches are never the application's frame, on $label", ({
    shape,
    query,
  }) => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    let bridge: BridgeState & {
      rejections?: string[];
      cspViolations?: string[];
      readyStateAtLaunch?: string;
      readyStateAtBlackout?: string;
    };
    beforeAll(async () => {
      ({ collector, bundles, bridge } = await run(browser, 'rrweb', 7, query ?? '', shape));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    // rrweb is bundled into the application's own file (scenario.js). Measured: Chromium and Firefox show the patch's frame on every
    // one (`Object.apply`, the CSSOM Proxy trap; `HTMLDivElement.attachShadow`, the attachShadow wrapper); WebKit shows the
    // attachShadow wrapper but its Proxy traps as `<anonymous> ([native code])`.
    const IN_THE_BUNDLE = /scenario\.js:\d+:\d+\)?$/;

    it("reports every refusal (seven) and nothing of the SDK's own probes: no unhandled rejection, no CSP violation", () => {
      const summaries = JSON.stringify(bundles.map((b) => (b.request as Request).summary));
      expect(bundles, summaries).toHaveLength(7);
      expect(bridge.rejections).toEqual([]);
      expect(bridge.cspViolations).toEqual([]);
      if (shape.scenarioInPage === true) expect(bridge.readyStateAtLaunch).toBe('loading'); // never vacuous
      if (query !== undefined) expect(bridge.readyStateAtBlackout).toBe('loading');
    });

    it.each([
      ['appAttachesAShadowTwice', 'NotSupportedError', true],
      ['appInsertsABadRule', 'SyntaxError', false],
      ['appDeletesAMissingRule', 'IndexSizeError', false],
      ['appReplacesADocumentSheet', 'NotAllowedError', false],
      ['appWritesAComputedStyle', 'NoModificationAllowedError', false],
      ['appSetsAFileInputValue', 'InvalidStateError', true],
      ['appClearsAdoptedSheets', 'TypeError', true],
    ])('%s (%s): the first user frame is the call site, never the patch', (appFunction, name, webKitShowsPatch) => {
      const report = bundles
        .map(reportOf)
        .find(({ crash }) =>
          crash.exception.frames.some((f) => f.data?.member?.includes(appFunction)),
        );
      const summaries = JSON.stringify(bundles.map((b) => (b.request as Request).summary));
      expect(report, `no report raised in ${appFunction}; got ${summaries}`).toBeDefined();
      const frames = report?.crash.exception.frames ?? [];
      const shown = JSON.stringify(frames);
      expect(report?.crash.exception.name, shown).toBe(name);
      const firstUser = frames.findIndex((f) => f.user === true);
      const patch = frames.slice(0, firstUser).filter((f) => IN_THE_BUNDLE.test(f.trace));
      // Never vacuous: the patch's frame IS on the stack, in the application's own file, above the application's call.
      if (engine.name !== 'WebKit' || webKitShowsPatch)
        expect(patch.length, shown).toBeGreaterThan(0);
      expect(frames[firstUser]?.data?.member, shown).toBe(appFunction);
    });
  });

  // `late`: two of the flood's timer throws dispatched late (after the 600 ms the scenario once waited), as a loaded machine does.
  describe.each([
    { label: 'flood control', query: '' },
    { label: 'flood control, with events dispatched late', query: '&late=2' },
  ])('$label', ({ query }) => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    let sdkErrors: string[];
    // 5 of the tight-loop rejections + 5 of the timer throws + the different error after the flood.
    const BUDGETED = 11;
    beforeAll(async () => {
      ({ collector, bundles, sdkErrors } = await run(browser, 'flood', BUDGETED, query));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    it('only the budgeted reports reach the collector: 5 per identical error, then the next different one', () => {
      assertNoContractViolations(collector);
      const summaries = bundles.map((b) => (b.request as Request).summary);
      expect(summaries.filter((s) => s === 'E2E flood tight')).toHaveLength(5);
      expect(summaries.filter((s) => s === 'E2E flood timers')).toHaveLength(5);
      expect(summaries.filter((s) => s === 'E2E after the flood')).toHaveLength(1);
      expect(bundles).toHaveLength(BUDGETED);
      expect(collector.issues.length).toBe(BUDGETED);
    });

    it('the drop is counted: reported once through onError, and every dropped report is noted on a later report', () => {
      expect(sdkErrors.filter((e) => /flood control/i.test(e))).toHaveLength(1);
      expect(sdkErrors.filter((e) => !/flood control/i.test(e))).toEqual([]);
      const noted = bundles
        .map((b) => (b.request as Request).description ?? '')
        .flatMap((d) => [
          ...d.matchAll(
            /Not sent \(flood control\): (\d+) detected reports? since the previous detected report sent/g,
          ),
        ])
        .reduce((sum, m) => sum + Number(m[1]), 0);
      expect(noted).toBe(2 * (60 - 5));
      const after = bundles.find((b) => (b.request as Request).summary === 'E2E after the flood');
      expect((after?.request as Request | undefined)?.description ?? '').toMatch(
        /Not sent \(flood control\): \d+ detected reports? since the previous detected report sent/,
      );
    });
  });

  // The rejection hook once recorded a call site for only the first 200 rejections a minute: the rest were located by a marker frame,
  // so one bug signed two ways and flood control let through a burst of each (10 reports, 2 issues).
  describe('300 identical stackless rejections from one site', () => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    beforeAll(async () => {
      ({ collector, bundles } = await run(browser, 'origin-flood', 5));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    it('sign ONE way, so flood control sends at most its burst of 5', () => {
      assertNoContractViolations(collector);
      const flood = bundles.map(reportOf).filter(({ crash }) => {
        return crash.exception.reason === 'E2E stackless flood';
      });
      const signatures = new Set(
        flood.map(({ crash }) => {
          const { name, reason, frames } = crash.exception;
          return JSON.stringify([name, reason, (frames.find((f) => f.user) ?? frames[0])?.trace]);
        }),
      );
      expect([...signatures], JSON.stringify([...signatures])).toHaveLength(1);
      expect([...signatures][0]).toContain('rejectsStacklessFromOneSite');
      expect(flood).toHaveLength(5);
      expect(bundles).toHaveLength(5);
    });
  });

  // The async-origin wrapper once recorded only 200 calls a minute per method: the 201st and later rejections of one site were located
  // another way and signed as a second issue. Round 13 removed the cap; round 14 bounds the cost by recording only methods that can still
  // fail stackless (these fail from their first call). Chromium rejects both with a STACKLESS DOMException, so the call site comes only
  // from the wrapper; Firefox and WebKit give the reason a stack of its own. Every engine: one signature for the 400, another for the
  // one call from a different site.
  describe.each([
    [
      '400 AudioContext.close() calls on a closed context',
      'audio-close-flood',
      'closesTheClosedContext',
      'closesFromAnotherSite',
    ],
    [
      '400 decodeAudioData() calls of bytes that are not audio',
      'audio-decode-flood',
      'decodesNotAudio',
      'decodesFromAnotherSite',
    ],
  ] as const)('%s from one site, then one from another', (_label, which, site, other) => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    beforeAll(async () => {
      ({ collector, bundles } = await run(browser, which, 6));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    it("sign ONE way, at the application's call site, so flood control sends its burst of 5; the other site signs apart", () => {
      assertNoContractViolations(collector);
      const signatureOf = ({ crash }: { crash: Crash }): string => {
        const { name, reason, frames } = crash.exception;
        return JSON.stringify([name, reason, (frames.find((f) => f.user) ?? frames[0])?.trace]);
      };
      const signed = bundles.map(reportOf).map(signatureOf);
      const counts = new Map<string, number>();
      for (const signature of signed) counts.set(signature, (counts.get(signature) ?? 0) + 1);
      expect([...counts.keys()], JSON.stringify([...counts])).toHaveLength(2);
      const flood = [...counts].find(([signature]) => signature.includes(site));
      const apart = [...counts].find(([signature]) => signature.includes(other));
      expect(flood?.[1], JSON.stringify([...counts])).toBe(5);
      expect(apart?.[1], JSON.stringify([...counts])).toBe(1);
      expect(bundles).toHaveLength(6);
    });
  });

  // `ReportHandler.before` FAILS OPEN (owner decision 2026-12-06, Android-canonical): only an explicit null vetoes. Round 13: a scrubbing
  // `before` that returns something broken never sends what it scrubbed (`judgeBeforeCases`, the leak oracle).
  describe('a `before` that throws, is async, returns undefined / {} / an array, deletes the report, or scrubs and breaks a field', () => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    let sdkErrors: string[];
    beforeAll(async () => {
      ({ collector, bundles, sdkErrors } = await run(browser, 'before', BEFORE_CASE_UPLOADS));
    }, 120_000);
    afterAll(async () => {
      await collector?.close();
    });

    it('sends each report once, contract-valid, nothing scrubbed in any file, told once per misbehaving handler; null still vetoes', () => {
      assertNoContractViolations(collector);
      judgeBeforeCases(bundles, sdkErrors);
    });
  });
});
