// REAL-BROWSER e2e for `maskSilentFrames` (#856): a copy of the bundle EVALUATED into a page whose frames loaded earlier has no frame script
// in them (native injected none), so a CROSS-ORIGIN payment/login iframe stays legible. With the option on, every frame whose window has not
// reported is masked as a whole rect from the FIRST `secure` message, claims the keyboard when focused, is masked again when it navigates,
// and is released by the first report of its CURRENT document. Chromium, Firefox and WebKit; the frame lives on a second origin (a second
// loopback server), so its document is genuinely unreadable from the top frame.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, firefox, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME, NATIVE_PULLS, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

const CONTROL_NONCE = 'silent-control-nonce';
const CAPTURE_NONCE = 'silent-capture-nonce';
const FRAME_PAGE = (title: string) =>
  `<!doctype html><title>${title}</title><body style="margin:0"><input id="pw" type="password" style="position:absolute;left:10px;top:10px;width:100px;height:30px"></body>`;

interface Area {
  type: string;
  top: number;
  left: number;
  bottom: number;
  right: number;
  focused?: boolean;
}

describe.each(ENGINES)('maskSilentFrames - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let frame: Shipped;
  let browser: Browser;
  let page: Page;
  let other: Server;
  let otherOrigin = '';
  const hung: Array<{ destroy(): void }> = [];

  const snapshot = async (): Promise<Area[]> =>
    JSON.parse(
      await page.evaluate(() =>
        (
          window as unknown as { __bugsee_bridge: { snapshot(): string } }
        ).__bugsee_bridge.snapshot(),
      ),
    ) as Area[];
  /** Every `secure` message the page posted, parsed, in order. */
  const secures = async (): Promise<Area[][]> =>
    (await page.evaluate(() => (window as unknown as { __posts: string[] }).__posts))
      .map((raw) => {
        try {
          return JSON.parse(raw) as { k?: string; p?: string | Area[] };
        } catch {
          return {};
        }
      })
      .filter((m) => m.k === 'secure')
      .map((m) => (typeof m.p === 'string' ? (JSON.parse(m.p) as Area[]) : (m.p ?? [])));

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-silent-'));
    full = await buildShipped(outDir);
    frame = await buildShipped(outDir, FRAME_NAME);
    other = createServer((req, res) => {
      if (req.url === '/hang') {
        hung.push(res); // a subresource that never answers: the page that asks for it never finishes loading
        return;
      }
      res.setHeader('content-type', 'text/html');
      res.end(
        req.url === '/slow'
          ? FRAME_PAGE('slow').replace('</body>', '<img src="/hang"></body>')
          : FRAME_PAGE(req.url === '/embed' ? 'embed' : 'page'), // never reflect the request (a fixed set of titles)
      );
    });
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    otherOrigin = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    for (const r of hung) r.destroy();
    await new Promise((r) => other?.close(r));
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  /** The page with a cross-origin iframe ALREADY loaded, then the full bundle evaluated into the top frame. */
  async function boot(maskSilentFrames: boolean | undefined): Promise<void> {
    page = await browser.newPage();
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await page.setContent(
      `<!doctype html><body style="margin:0"><iframe id="child" src="${otherOrigin}/first" style="position:absolute;left:50px;top:80px;width:300px;height:300px;border:0"></iframe></body>`,
    );
    await page.evaluate(NATIVE_PULLS);
    await page.waitForFunction(() => document.querySelector('iframe') !== null);
    await page.frames()[1]?.waitForLoadState('load');
    await page.evaluate(() => {
      const w = window as unknown as { __posts: string[]; BugseeBridge: { post(s: string): void } };
      w.__posts = [];
      w.BugseeBridge = { post: (s) => w.__posts.push(s) };
    });
    await page.addScriptTag({ content: full.code });
    await page.evaluate(
      ([control, capture, silent]) => {
        (
          window as unknown as {
            BugseeWebView: { launch(token: string, options: Record<string, unknown>): unknown };
          }
        ).BugseeWebView.launch('app-token', {
          transport: 'android',
          controlNonce: control,
          captureNonce: capture,
          captureNetwork: false,
          ...(silent !== undefined ? { maskSilentFrames: silent } : {}),
        });
      },
      [CONTROL_NONCE, CAPTURE_NONCE, maskSilentFrames] as const,
    );
  }
  const WHOLE = { top: 80, left: 50, bottom: 380, right: 350 };
  const injectFrameScript = async (): Promise<void> => {
    const child = page.frames().find((f) => f !== page.mainFrame());
    await child?.addScriptTag({ content: frame.code });
    await child?.evaluate(() =>
      (
        window as unknown as { BugseeWebViewFrame: { launch(): { active: boolean } } }
      ).BugseeWebViewFrame.launch(),
    );
  };

  it('is off by default: a pre-loaded cross-origin frame stays unmasked', async () => {
    await boot(undefined);
    try {
      await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
      expect(await snapshot()).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it('masks the pre-loaded cross-origin frame as a whole, from the FIRST secure message', async () => {
    await boot(true);
    try {
      const first = (await secures())[0];
      expect(first).toEqual([expect.objectContaining({ type: 'hidden', ...WHOLE })]);
      expect(await snapshot()).toEqual([expect.objectContaining({ type: 'hidden', ...WHOLE })]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it('claims the keyboard when the frame is focused (the focused flag, so the keyboard is hidden)', async () => {
    await boot(true);
    try {
      await page.evaluate(() => (document.getElementById('child') as HTMLElement).focus());
      await expect
        .poll(snapshot, { timeout: 15_000 })
        .toEqual([expect.objectContaining({ type: 'text', focused: true, ...WHOLE })]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it('the first report of the frame script lifts the mask (an empty list: nothing to hide)', async () => {
    await boot(true);
    try {
      await injectFrameScript();
      await expect
        .poll(snapshot, { timeout: 15_000 })
        .toEqual([expect.objectContaining({ type: 'text' })]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it('a navigation masks the frame again, and the first report of the NEW document lifts it', async () => {
    await boot(true);
    try {
      await injectFrameScript();
      await expect
        .poll(snapshot, { timeout: 15_000 })
        .toEqual([expect.objectContaining({ type: 'text' })]);
      await page.evaluate((url) => {
        (document.getElementById('child') as HTMLIFrameElement).src = url;
      }, `${otherOrigin}/second`);
      await expect
        .poll(snapshot, { timeout: 15_000 })
        .toEqual([expect.objectContaining({ type: 'hidden', ...WHOLE })]);
      await injectFrameScript();
      await expect
        .poll(snapshot, { timeout: 15_000 })
        .toEqual([expect.objectContaining({ type: 'text' })]);
    } finally {
      await page.close();
    }
  }, 90_000);

  it('a cross-origin frame added AFTER launch is masked whole in the PUSH once it has loaded (not only on a pull)', async () => {
    await boot(true);
    try {
      await page.evaluate((url) => {
        const f = document.createElement('iframe');
        f.id = 'late';
        f.src = url;
        f.style.cssText = 'position:absolute;left:400px;top:80px;width:200px;height:200px;border:0';
        document.body.appendChild(f);
      }, `${otherOrigin}/late`);
      await expect
        .poll(async () => (await secures()).pop(), { timeout: 15_000 })
        .toEqual(
          expect.arrayContaining([expect.objectContaining({ type: 'hidden', left: 400, top: 80 })]),
        );
    } finally {
      await page.close();
    }
  }, 60_000);

  it('a tap into the frame (focus moves into it) is PUSHED with the focused flag, with no pull', async () => {
    await boot(true);
    try {
      await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
      const before = (await secures()).length;
      await page.mouse.click(150, 200); // inside the iframe
      await expect
        .poll(async () => (await secures()).slice(before).pop(), { timeout: 15_000 })
        .toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'text', focused: true, ...WHOLE }),
          ]),
        );
    } finally {
      await page.close();
    }
  }, 60_000);

  it('a frame that navigates to a page that never finishes loading is masked from the commit, not from its load (the farewell)', async () => {
    await boot(true);
    try {
      await injectFrameScript();
      await expect
        .poll(snapshot, { timeout: 15_000 })
        .toEqual([expect.objectContaining({ type: 'text' })]);
      await page.evaluate((url) => {
        (document.getElementById('child') as HTMLIFrameElement).src = url;
      }, `${otherOrigin}/slow`);
      await expect
        .poll(snapshot, { timeout: 15_000 })
        .toEqual([expect.objectContaining({ type: 'hidden', ...WHOLE })]);
      // and it stays masked while the new page is still loading (the image never arrives)
      await page.evaluate(() => new Promise((r) => setTimeout(r, 1500)));
      expect(await snapshot()).toEqual([expect.objectContaining({ type: 'hidden', ...WHOLE })]);
    } finally {
      await page.close();
    }
  }, 90_000);

  it('a cross-origin <embed type="text/html"> (no window to report from) is masked whole', async () => {
    await boot(true);
    try {
      await page.evaluate((url) => {
        const e = document.createElement('embed');
        e.type = 'text/html';
        e.src = url;
        e.style.cssText = 'position:absolute;left:420px;top:90px;width:180px;height:180px';
        document.body.appendChild(e);
      }, `${otherOrigin}/embed`);
      await expect
        .poll(snapshot, { timeout: 15_000 })
        .toEqual(
          expect.arrayContaining([expect.objectContaining({ type: 'hidden', left: 420, top: 90 })]),
        );
    } finally {
      await page.close();
    }
  }, 60_000);
});
