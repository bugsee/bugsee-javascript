// REAL-BROWSER e2e of the masking-only sub-frame script (#927), beside the script with capture, in Chromium, Firefox and WebKit.
//
// Why a short list is enough: `webview-bundle.e2e.ts` proves from esbuild's metafiles that the masking-only script is made of the
// SAME masking modules as the script with capture (nothing of its own but its entry, and no capture code). The rest of the frame
// masking e2e therefore runs against the script with capture only. Here: what can differ (loading and launch, `capture`), and one
// case per masking source, to show the other build wires each of them.
//
// The frame is cross-origin, so the top frame cannot read it: every rect inside it comes from the frame script.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Frame, firefox, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_MASK_NAME, FRAME_NAME, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch() },
  { name: 'Firefox', launch: () => firefox.launch() },
  { name: 'WebKit', launch: () => webkit.launch() },
];
const AT = { left: 50, top: 80 };
const SIZE = 300;
/** An area of the frame, in the top frame's coordinates. */
const area = (left: number, top: number, width = 100, height = 30) =>
  expect.objectContaining({
    left: AT.left + left,
    top: AT.top + top,
    right: AT.left + left + width,
    bottom: AT.top + top + height,
  });
const WHOLE_FRAME = area(0, 0, SIZE, SIZE);
const BOX =
  'position:absolute;left:10px;width:100px;height:30px;box-sizing:border-box;border:0;padding:0;margin:0';
const PASSWORD = `<input id="pw" type="password" style="${BOX};top:10px">`;
const doc = (body: string) =>
  `<!doctype html><html><body style="margin:0;height:1000px">${body}</body></html>`;

interface Area {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
interface Handle {
  active: boolean;
  capturing: boolean;
  stop(): void;
}
interface FrameWindow {
  BugseeWebViewFrame: { launch(options?: Record<string, unknown>): Handle };
  __handle: Handle;
  __errors: string[];
}

describe.each(ENGINES)('the masking-only sub-frame script - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  const scripts: Record<string, Shipped> = {};
  let browser: Browser;
  const servers: Server[] = [];
  let top = '';
  let other = '';

  const serve = async (host: string): Promise<string> => {
    const server = createServer((req, res) => {
      const body = new URL(req.url ?? '/', 'http://x').searchParams.get('body');
      res.writeHead(200, { 'content-type': 'text/html' }).end(doc(body ?? ''));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://${host}:${(server.address() as AddressInfo).port}`;
  };

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-frame-mask-'));
    full = await buildShipped(outDir);
    for (const name of [FRAME_NAME, FRAME_MASK_NAME]) {
      scripts[name] = await buildShipped(outDir, name);
    }
    top = await serve('127.0.0.1');
    other = await serve('localhost');
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  const snapshot = async (page: Page): Promise<Area[]> =>
    JSON.parse(
      await page.evaluate(() =>
        (
          window as unknown as { __bugsee_bridge: { snapshot(): string } }
        ).__bugsee_bridge.snapshot(),
      ),
    ) as Area[];
  const masked = (page: Page) => expect.poll(() => snapshot(page), { timeout: 15_000 });

  /** A launched top page and its cross-origin frame holding `body`, with `script` injected and launched with `options`. */
  async function boot(
    script: string,
    body: string,
    options: Record<string, unknown> = {},
    beforeLaunch?: (child: Frame) => Promise<unknown>,
  ): Promise<{ page: Page; child: Frame }> {
    const src = `${other}/?body=${encodeURIComponent(body)}`;
    const iframe = `<iframe id="child" src="${src}" style="position:absolute;left:${AT.left}px;top:${AT.top}px;width:${SIZE}px;height:${SIZE}px;border:0"></iframe>`;
    const page = await browser.newPage();
    await page.goto(`${top}/?body=${encodeURIComponent(iframe)}`);
    await page.addScriptTag({ content: full.code });
    await page.evaluate(() => {
      (
        window as unknown as {
          BugseeWebView: { launch(token: string, options: Record<string, unknown>): unknown };
        }
      ).BugseeWebView.launch('app-token', {
        transport: 'android',
        controlNonce: 'mask-control-nonce',
        captureNonce: 'mask-capture-nonce',
        captureNetwork: false,
      });
    });
    const child = page.frames().find((f) => f !== page.mainFrame()) as Frame;
    await child.addScriptTag({ content: script });
    await beforeLaunch?.(child);
    await child.evaluate((launchOptions) => {
      const w = window as unknown as FrameWindow;
      w.__errors = [];
      w.__handle = w.BugseeWebViewFrame.launch({
        ...launchOptions,
        onError: (e: unknown) => w.__errors.push((e as Error).message),
      });
    }, options);
    return { page, child };
  }

  describe.each([FRAME_NAME, FRAME_MASK_NAME])('%s', (name) => {
    const open = (
      body: string,
      options?: Record<string, unknown>,
      beforeLaunch?: (child: Frame) => Promise<unknown>,
    ) => boot((scripts[name] as Shipped).code, body, options, beforeLaunch);

    it('launches, and masks a password field', async () => {
      const { page, child } = await open(PASSWORD);
      try {
        await masked(page).toEqual([area(10, 10)]);
        expect(
          await child.evaluate(() => {
            const w = window as unknown as FrameWindow;
            return [w.__handle.active, w.__handle.capturing, w.__errors];
          }),
        ).toEqual([true, false, []]);
      } finally {
        await page.close();
      }
    }, 60_000);

    it('keeps a password field switched to text masked (the latch)', async () => {
      const { page, child } = await open(PASSWORD);
      try {
        await masked(page).toEqual([area(10, 10)]);
        await child.evaluate(() => {
          const pw = document.getElementById('pw') as HTMLInputElement;
          pw.type = 'text';
          pw.style.top = '50px';
        });
        await masked(page).toEqual([area(10, 50)]);
      } finally {
        await page.close();
      }
    }, 60_000);

    it('masks an element marked to be hidden', async () => {
      const { page } = await open(`<div class="bugsee-hide" style="${BOX};top:120px"></div>`);
      try {
        await masked(page).toEqual([area(10, 120)]);
      } finally {
        await page.close();
      }
    }, 60_000);

    it('masks a field in a nested frame that has no script of its own', async () => {
      const nested = `<iframe style="position:absolute;left:0;top:100px;width:200px;height:100px;border:0" srcdoc="<body style='margin:0'>${PASSWORD.replaceAll('"', "'")}</body>"></iframe>`;
      const { page } = await open(nested);
      try {
        await masked(page).toEqual([area(10, 110)]);
      } finally {
        await page.close();
      }
    }, 60_000);

    it('masks a field in a closed shadow root made between the evaluation of the script and launch()', async () => {
      const { page } = await open('<div id="host"></div>', {}, (child) =>
        child.evaluate((field) => {
          const root = (document.getElementById('host') as HTMLElement).attachShadow({
            mode: 'closed',
          });
          root.innerHTML = field;
        }, PASSWORD),
      );
      try {
        await masked(page).toEqual([area(10, 10)]);
      } finally {
        await page.close();
      }
    }, 60_000);

    it('follows a scroll and a move by a stylesheet rule added from script', async () => {
      const field = PASSWORD.replace(';top:10px', '');
      const { page, child } = await open(`<style id="s">#pw{top:100px}</style>${field}`);
      try {
        await masked(page).toEqual([area(10, 100)]);
        await child.evaluate(() => window.scrollTo(0, 40));
        await masked(page).toEqual([area(10, 60)]);
        // past the collection that follows a scroll, which would see the next move by itself
        await page.waitForTimeout(600);
        await child.evaluate(() => {
          // through the CSSOM: no DOM record, so only the watch on the field itself can see the move
          const { sheet } = document.getElementById('s') as HTMLStyleElement;
          sheet?.insertRule('#pw{top:200px}', sheet.cssRules.length);
        });
        await masked(page).toEqual([area(10, 160)]);
      } finally {
        await page.close();
      }
    }, 60_000);

    it('stops: nothing is reported after stop()', async () => {
      const { page, child } = await open(PASSWORD);
      try {
        await masked(page).toEqual([area(10, 10)]);
        await child.evaluate(() => (window as unknown as FrameWindow).__handle.stop());
        // counting starts only once whatever was posted before stop() has arrived: the frame posts its first set again 100 ms
        // after launch, at a moment this test does not choose
        await page.waitForTimeout(300);
        await page.evaluate(() => {
          const w = window as unknown as { __bubbles: number };
          w.__bubbles = 0;
          window.addEventListener('message', () => {
            w.__bubbles += 1;
          });
        });
        await child.evaluate(() => {
          (document.getElementById('pw') as HTMLElement).style.top = '50px';
        });
        await page.waitForTimeout(500);
        expect(
          await page.evaluate(() => (window as unknown as { __bubbles: number }).__bubbles),
        ).toBe(0);
      } finally {
        await page.close();
      }
    }, 60_000);

    it('says it is leaving: the next document, with no script, is covered', async () => {
      const { page, child } = await open(PASSWORD);
      try {
        await masked(page).toEqual([area(10, 10)]);
        await child.goto(`${other}/?body=${encodeURIComponent(PASSWORD)}`);
        await masked(page).toEqual([WHOLE_FRAME]);
      } finally {
        await page.close();
      }
    }, 60_000);

    it('handed `capture`: masks all the same; the masking-only script says it ignores it', async () => {
      const { page, child } = await open(PASSWORD, { capture: { transport: 'android' } });
      try {
        await masked(page).toEqual([area(10, 10)]);
        const [capturing, errors, nativeFetch] = await child.evaluate(() => {
          const w = window as unknown as FrameWindow;
          const native = Function.prototype.toString.call(window.fetch).includes('[native code]');
          return [w.__handle.capturing, w.__errors, native] as const;
        });
        expect(capturing).toBe(name === FRAME_NAME);
        expect(nativeFetch).toBe(name === FRAME_MASK_NAME); // only capture wraps fetch
        expect(errors).toEqual(
          name === FRAME_NAME
            ? []
            : [expect.stringContaining('this script only masks, so `capture` is ignored')],
        );
      } finally {
        await page.close();
      }
    }, 60_000);
  });
});
