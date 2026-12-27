// REAL-BROWSER e2e for the repeated `secure` rule (#911): a repeat of an EMPTY set is posted later (never dropped); every other set as it comes.
// Chromium and WebKit. Counts only: no wall-clock assertion beyond "it arrives".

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

const KID = '<!doctype html><body style="margin:0"><p>ad</p></body>';
const page1 = (field: boolean) =>
  `<!doctype html><body style="margin:0">${field ? '<input type="password">' : ''}<iframe src="http://kid.test/" style="width:200px;height:60px;border:0"></iframe></body>`;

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
  /** The frame sends an empty report `times` over: the top composes an unchanged set each time. */
  const repeat = (times: number) =>
    page.frames()[1]?.evaluate((n) => {
      for (let i = 0; i < n; i += 1) {
        window.parent.postMessage(
          {
            __bugsee_secure_bubble: 1,
            areas: [],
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
    await expect.poll(async () => (await secures()).length).toBeGreaterThan(0);
    await page.waitForTimeout(800);
  }

  it('twenty repeats of the empty set cost at most one post at once, and it is posted again afterwards', async () => {
    await open(page1(false));
    try {
      await repeat(1);
      await page.waitForTimeout(600);
      const before = (await secures()).length;
      await repeat(20);
      await page.waitForTimeout(50);
      expect((await secures()).length - before).toBeLessThanOrEqual(1);
      await expect.poll(async () => (await secures()).length).toBeGreaterThan(before);
      await page.waitForTimeout(600);
      const after = (await secures()).slice(before);
      expect(after.length).toBeLessThanOrEqual(3);
      expect(after.every((a) => a.length === 0)).toBe(true);
    } finally {
      await page.close();
    }
  }, 60_000);

  it('with something to mask every repeat is posted', async () => {
    await open(page1(true));
    try {
      const before = (await secures()).length;
      await repeat(5);
      await page.waitForTimeout(100);
      expect((await secures()).length - before).toBeGreaterThanOrEqual(5);
    } finally {
      await page.close();
    }
  }, 60_000);
});
