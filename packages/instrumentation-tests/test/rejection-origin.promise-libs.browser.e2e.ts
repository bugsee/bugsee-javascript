// The rejection-origin hook next to replacement-Promise libraries (Bluebird, core-js): the page loads the library BEFORE the SDK, so the
// global `Promise` the SDK sees is not the engine's, and wrapping it would break the library's own scheduling. The hook must stay out,
// the app's promises must keep working, and an unhandled string rejection must still be reported (named by its value: there is no
// call site to give). Compare `stackless.browser.e2e.ts`, where the engine's own Promise is wrapped and the call site IS reported.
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
  bundleEntry,
  libSource,
  type PageScript,
  runPage,
  startPageServer,
  waitForUploads,
} from './support/browser-harness';

const scenarioPath = fileURLToPath(
  new URL('../app/rejection-origin-libs-scenario.ts', import.meta.url),
);

const MARK: PageScript = { inline: 'window.__nativePromise = window.Promise;' };
const NO_NATIVE: PageScript = {
  inline: 'window.__nativePromise = window.Promise; delete window.Promise;',
};
const LIBS: { name: string; asset: string; scripts: PageScript[] }[] = [
  { name: 'Bluebird', asset: 'bluebird/js/browser/bluebird.js', scripts: [MARK, '/lib.js'] },
  {
    name: 'core-js (forced over a deleted native Promise)',
    asset: 'core-js-bundle',
    scripts: [NO_NATIVE, '/lib.js'],
  },
];

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

interface Crash {
  exception: { name: string; frames: Array<{ trace: string; origin?: string }> };
}

describe.each(ENGINES)('rejection origin with a replacement Promise - real $name', (engine) => {
  let browser: Browser;
  let script: string;

  beforeAll(async () => {
    script = await bundleEntry(scenarioPath);
    browser = await engine.launch();
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
  });

  describe.each(LIBS)('$name', (lib) => {
    let collector: MockCollector;
    let bundles: ParsedBundle[];
    let run: Awaited<ReturnType<typeof runPage>>;

    beforeAll(async () => {
      collector = await startMockCollector();
      const pages = await startPageServer(script, {
        assets: { '/lib.js': libSource(lib.asset) },
        pages: { '/': lib.scripts },
      });
      try {
        run = await runPage(browser, pages.url, '/', collector.url, () =>
          waitForUploads(collector, 2),
        );
      } finally {
        await pages.close();
      }
      bundles = parseBundles(collector);
    }, 120_000);

    afterAll(async () => {
      await collector?.close();
    });

    const crashMentioning = (text: string): Crash => {
      const found = bundles.find((b) => JSON.stringify(b.request).includes(text));
      expect(found, `no report mentions ${text}`).toBeDefined();
      return readJson<Crash>(found as ParsedBundle, 'crash.json');
    };

    it('the fixture really replaced Promise (otherwise this proves nothing)', () => {
      expect(run.promiseIsNative).toBe(false);
    });

    it('reports without internal SDK errors, and the hook left the replacement Promise alone', () => {
      expect(run.sdkErrors).toEqual([]);
      expect((run.bridge as { promiseUnchangedByLaunch?: boolean }).promiseUnchangedByLaunch).toBe(
        true,
      );
    });

    it('an unhandled `Promise.reject("x")` is still reported, named by its value', () => {
      const crash = crashMentioning('E2E lib string');
      expect(crash.exception.frames.length).toBeGreaterThan(0);
      expect(crash.exception.frames.every((f) => f.origin !== 'call')).toBe(true);
    });

    it('an unhandled executor `reject("x")` is still reported, named by its value', () => {
      const crash = crashMentioning('E2E lib executor');
      expect(crash.exception.frames.length).toBeGreaterThan(0);
      expect(crash.exception.frames.every((f) => f.origin !== 'call')).toBe(true);
    });
  });
});
