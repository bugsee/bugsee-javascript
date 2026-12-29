// REAL-BROWSER e2e: the SHIPPED full WebView script writes its resource rows after the page's `load`, in idle time (#1044),
// and loses, doubles and re-times none of them. A page that never loads gets them by the fallback, or at once when it is hidden.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

const IMAGES = 40;
// A 1x1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const HOST = `
window.posted = [];
window.atLoad = -1;
window.rows = function () {
  return window.posted
    .map(function (raw) { return JSON.parse(raw); })
    .flatMap(function (m) { return m.k === 'batch' ? m.e : [m]; })
    .filter(function (m) { return m.t === 'network' && m.p.data.mechanism === 'resource' && /\\/img\\//.test(m.p.data.url); })
    .map(function (m) { return { type: m.p.data.type, url: m.p.data.url, ts: m.ts }; });
};
window.BugseeBridge = { post: function (raw) { window.posted.push(raw); } };
addEventListener('load', function () { window.atLoad = window.rows().length; });
`;

interface Row {
  type: string;
  url: string;
  ts: number;
}
type Probe = { rows(): Row[]; atLoad: number };

describe.each(ENGINES)('shipped script, resource rows - real $name', (engine) => {
  let outDir = '';
  let shipped: Shipped;
  let browser: Browser;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-resource-rows-'));
    shipped = await buildShipped(outDir);
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  /** A page of `IMAGES` images; with `hangs`, one more that never ends, so `load` never fires. */
  const open = async (hangs: boolean): Promise<Page> => {
    const page = await browser.newPage();
    const files: Record<string, string> = {
      '/host.js': HOST,
      '/bugsee.js': shipped.code,
      '/start.js':
        "BugseeWebView.launch('app-token', { transport: 'android', captureResourceTiming: true });",
    };
    await page.route('http://app.test/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/never') return; // left pending
      if (path.startsWith('/img/')) return route.fulfill({ contentType: 'image/png', body: PNG });
      const script = files[path];
      if (script !== undefined) {
        return route.fulfill({ contentType: 'text/javascript', body: script });
      }
      // CSS backgrounds: no element can report their failure, so no row waits for one (WebKit hides the status, and an `img`'s row
      // would be held for it whether or not the writing is deferred).
      const images = Array.from(
        { length: IMAGES },
        (_, i) => `<i style="display:block;height:2px;background-image:url(/img/${i}.png)"></i>`,
      );
      if (hangs) images.push('<img src="/never">');
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html>${Object.keys(files)
          .map((src) => `<script src="${src}"></script>`)
          .join('')}<body>${images.join('')}</body>`,
      });
    });
    await page.goto('http://app.test/', { waitUntil: hangs ? 'domcontentloaded' : 'load' });
    await page.waitForFunction(
      (n) =>
        performance.getEntriesByType('resource').filter((e) => e.name.includes('/img/')).length === n,
      IMAGES,
    );
    return page;
  };
  const rows = (page: Page): Promise<Row[]> =>
    page.evaluate(() => (window as unknown as Probe).rows());
  const expectEveryPair = (all: Row[]): void => {
    for (const type of ['before', 'complete']) {
      const urls = all.filter((row) => row.type === type).map((row) => row.url);
      expect(urls.sort()).toEqual(
        Array.from({ length: IMAGES }, (_, i) => `http://app.test/img/${i}.png`).sort(),
      );
    }
  };

  it('posts none before `load`, then every pair once, at the resource’s own times', async () => {
    const page = await open(false);
    try {
      await expect.poll(async () => (await rows(page)).length).toBe(2 * IMAGES);
      expect(await page.evaluate(() => (window as unknown as Probe).atLoad)).toBe(0);
      const all = await rows(page);
      expectEveryPair(all);
      const times = await page.evaluate(() =>
        performance
          .getEntriesByType('resource')
          .map((e) => [
            e.name,
            performance.timeOrigin + e.startTime,
            performance.timeOrigin + (e as PerformanceResourceTiming).responseEnd,
          ]),
      );
      for (const [name, start, end] of times as [string, number, number][]) {
        const pair = all.filter((row) => row.url === name);
        if (pair.length === 0) continue; // the scripts
        expect(pair.map((row) => Math.round(row.ts))).toEqual([Math.round(start), Math.round(end)]);
      }
    } finally {
      await page.close();
    }
  });

  it('writes what waits at once when a page that has not loaded is hidden', async () => {
    const page = await open(true);
    try {
      expect(await rows(page)).toEqual([]);
      await page.evaluate(() => dispatchEvent(new Event('pagehide')));
      expectEveryPair(await rows(page));
    } finally {
      await page.close();
    }
  });

  it('writes them by itself on a page whose `load` never fires', async () => {
    const page = await open(true);
    try {
      expect(await rows(page)).toEqual([]);
      await expect
        .poll(async () => (await rows(page)).length, { timeout: 20_000 })
        .toBe(2 * IMAGES);
      expectEveryPair(await rows(page));
    } finally {
      await page.close();
    }
  }, 40_000);
});
