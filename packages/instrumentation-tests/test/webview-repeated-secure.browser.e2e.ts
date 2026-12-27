// REAL-BROWSER e2e for the repeated `secure` rule (#911): an unchanged set is re-posted later (never dropped), and nothing that is new, or that may
// have moved under a scroll, waits. Chromium and WebKit. Order and counts only: no wall-clock assertion beyond "it arrives".

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

interface Area {
  type: string;
  top: number;
  left: number;
  bottom: number;
  right: number;
}

const field = (style: string) =>
  `<input id="f" type="password" style="display:block;width:100px;height:30px;${style}">`;
const KID = `<!doctype html><body style="margin:0">${field('')}</body>`;
const page1 = (style: string) =>
  `<!doctype html><body style="margin:0;height:5000px">${field(style)}<iframe src="http://kid.test/" style="position:absolute;left:200px;top:300px;width:200px;height:60px;border:0"></iframe></body>`;

describe.each(ENGINES)('repeated secure messages - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let frameShipped: Shipped;
  let browser: Browser;
  let page: Page;

  const secures = async (): Promise<Area[][]> =>
    (await page.evaluate(() => (window as unknown as { __posts: string[] }).__posts))
      .map((raw) => JSON.parse(raw) as { k?: string; p?: string | Area[] })
      .filter((m) => m.k === 'secure')
      .map((m) => (typeof m.p === 'string' ? (JSON.parse(m.p) as Area[]) : (m.p ?? [])));
  /** The frame sends the report it has just sent, `times` over: the top composes an unchanged set each time. */
  const repeat = (times: number) =>
    page.frames()[1]?.evaluate((n) => {
      for (let i = 0; i < n; i += 1) {
        window.parent.postMessage(
          {
            __bugsee_secure_bubble: 1,
            areas: [{ type: 'text', top: 0, left: 0, bottom: 30, right: 100 }],
            h: 1,
          },
          '*',
        );
      }
    }, times);

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-repeat-'));
    full = await buildShipped(outDir);
    frameShipped = await buildShipped(outDir, FRAME_NAME);
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  async function open(body: string): Promise<void> {
    page = await browser.newPage({ viewport: { width: 600, height: 500 } });
    await page.route('http://*.test/**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: route.request().url() === 'http://top.test/' ? body : KID,
      }),
    );
    await page.addInitScript({
      content: `if (window === window.top) {
        window.__posts = [];
        window.BugseeBridge = { post: (s) => window.__posts.push(s) };
        ${full.code};
        BugseeWebView.launch('app-token', { transport: 'android', controlNonce: 'sandbox-control-nonce', captureNonce: 'sandbox-capture-nonce', captureNetwork: false });
      } else { ${frameShipped.code}; BugseeWebViewFrame.launch(); }`,
    });
    await page.goto('http://top.test/');
    await expect.poll(async () => (await secures()).at(-1)?.length).toBe(2);
    await page.waitForTimeout(600);
  }

  it('twenty unchanged composes cost at most two posts, and the last set is posted again afterwards', async () => {
    await open(page1(''));
    try {
      await repeat(1); // the set that is then repeated
      await page.waitForTimeout(600);
      const before = (await secures()).length;
      const last = (await secures()).at(-1);
      await repeat(20);
      await page.waitForTimeout(50);
      expect((await secures()).length - before).toBeLessThanOrEqual(1);
      await expect.poll(async () => (await secures()).length).toBeGreaterThan(before);
      await page.waitForTimeout(600);
      const after = (await secures()).slice(before);
      expect(after.length).toBeLessThanOrEqual(3);
      expect(after.at(-1)).toEqual(last);
    } finally {
      await page.close();
    }
  }, 60_000);

  for (const [name, style, moved] of [
    ['a fixed field', 'position:fixed;left:0;top:100px', 100 + 400],
    ['a sticky field', 'position:sticky;left:0;top:50px;margin-top:100px', 50 + 400],
  ] as const) {
    it(`${name} is posted at its new place as the page scrolls, repeats and all`, async () => {
      await open(page1(style));
      try {
        await repeat(3);
        await page.evaluate(() => window.scrollTo(0, 400));
        // two rendering steps: the scroll event and its freshness check
        await page.evaluate(
          () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
        );
        await repeat(1);
        await expect
          .poll(async () => (await secures()).at(-1)?.some((a) => a.top === moved), {
            interval: 5,
            timeout: 200,
          })
          .toBe(true);
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  it('while the page scrolls with something to mask, no compose is held', async () => {
    await open(page1(''));
    try {
      await page.evaluate(() => window.scrollTo(0, 40));
      await page.waitForTimeout(30);
      const before = (await secures()).length;
      await repeat(5);
      await page.waitForTimeout(100);
      expect((await secures()).length - before).toBeGreaterThanOrEqual(5);
    } finally {
      await page.close();
    }
  }, 60_000);
});
