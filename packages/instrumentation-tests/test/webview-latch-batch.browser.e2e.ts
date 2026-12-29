// REAL-BROWSER e2e for the batch entry of the replacement latch (#1001): the SHIPPED full bundle enters only what the books keep
// where the members its reads go through are the engine's own, which only a real engine can show, and node by node where one was
// replaced. Which was taken is read off the calls of `Map.prototype.set` while one large batch is delivered: nothing the gate
// looks at. zone.js, which replaces `Function.prototype.toString` and wraps MutationObserver, is loaded before the SDK in half of
// the cases.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { zoneJsSource } from './support/browser-harness';
import { buildShipped, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

/** The build production pages carry, beside the package's main file (its `exports` does not name it). There `toString` goes by
 *  another name. */
const minifiedZone = (): string =>
  readFileSync(
    join(dirname(createRequire(import.meta.url).resolve('zone.js')), 'zone.umd.min.js'),
    'utf8',
  );

const ADDED = 5000;
const COUNT = `(() => {
  const set = Map.prototype.set;
  window.sets = 0;
  Map.prototype.set = function (key, value) { window.sets += 1; return set.call(this, key, value); };
})();`;
/** A library's own query on elements, there before the SDK. */
const REPLACED = `(() => {
  const real = Element.prototype.querySelector;
  Element.prototype.querySelector = function querySelector(selector) { return real.call(this, selector); };
})();`;

describe.each(ENGINES)('the batch entry of the replacement latch - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let browser: Browser;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-latch-batch-'));
    full = await buildShipped(outDir);
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  /** `Map.set` calls made while ADDED elements arrive in one batch, with `before` run ahead of the SDK. */
  async function entered(before: string[]): Promise<number> {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><body><div id="list"></div>');
    for (const content of [COUNT, ...before]) await page.addScriptTag({ content });
    await page.evaluate(() => {
      (window as unknown as { BugseeBridge: unknown }).BugseeBridge = { post: () => {} };
    });
    await page.addScriptTag({ content: full.code });
    const calls = await page.evaluate(async (added) => {
      const w = window as unknown as {
        sets: number;
        BugseeWebView: { launch(token: string, options: object): void };
      };
      w.BugseeWebView.launch('app-token', {
        transport: 'android',
        controlNonce: 'cn',
        captureNonce: 'xn',
      });
      await new Promise((done) => setTimeout(done, 50));
      const from = w.sets;
      (document.getElementById('list') as HTMLElement).innerHTML = '<div></div>'.repeat(added);
      await new Promise((done) => setTimeout(done, 50));
      return w.sets - from;
    }, ADDED);
    await page.close();
    return calls;
  }

  it.each([
    ['a plain page', []],
    ['a page with zone.js', [zoneJsSource()]],
    ['a page with minified zone.js', [minifiedZone()]],
  ])('enters only what the books keep on %s', async (_, before) => {
    expect(await entered(before)).toBeLessThan(ADDED / 2);
  });

  it.each([
    ['a plain page', [REPLACED]],
    ['a page with zone.js', [zoneJsSource(), REPLACED]],
  ])('enters node by node where the element query was replaced, on %s', async (_, before) => {
    expect(await entered(before)).toBeGreaterThan(ADDED);
  });
});
