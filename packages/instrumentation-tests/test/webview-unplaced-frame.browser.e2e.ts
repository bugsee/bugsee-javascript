// REAL-BROWSER e2e of #780, with the SHIPPED scripts injected at document start in every frame: a document in an `<embed>` has a window but no
// element the top frame can read it through, so the top frame cannot place it. It masks the whole page only if that child has something to hide.
// Chromium and WebKit are the engines of the WebViews these scripts run in.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Frame, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch() },
  { name: 'WebKit', launch: () => webkit.launch() },
];
const WHOLE = { type: 'hidden', left: 0, top: 0, right: 1e7, bottom: 1e7 };
const BOX = 'position:absolute;left:50px;width:200px;height:100px';
const OWN = '<input type="password" style="position:absolute;left:10px;top:10px">';
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><circle cx="50" cy="50" r="40"/></svg>';
const doc = (body: string) => `<!doctype html><html><body style="margin:0">${body}</body></html>`;

describe.each(ENGINES)('a child frame that cannot be placed (#780) - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let frame: Shipped;
  let browser: Browser;
  const servers: Server[] = [];
  let top = '';
  let other = '';

  const serve = async (host: string): Promise<string> => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/logo.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml' }).end(SVG);
        return;
      }
      res
        .writeHead(200, { 'content-type': 'text/html' })
        .end(doc(url.searchParams.get('body') ?? ''));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://${host}:${(server.address() as AddressInfo).port}`;
  };

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-unplaced-'));
    full = await buildShipped(outDir);
    frame = await buildShipped(outDir, FRAME_NAME);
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

  /** A top page holding `html`, the scripts injected as a host injects them; resolves once a child's report has reached the top. */
  async function open(html: string): Promise<{ page: Page; child: Frame }> {
    const page = await browser.newPage();
    await page.addInitScript({
      content: `(() => {
        if (window === window.top) {
          window.__reports = 0;
          window.addEventListener('message', (e) => {
            if (e.data && e.data.__bugsee_secure_bubble) window.__reports += 1;
          });
          ${full.code};
          window.BugseeWebView = BugseeWebView;
          BugseeWebView.launch('app-token', { transport: 'android', controlNonce: 'c-nonce', captureNonce: 'd-nonce', captureNetwork: false });
        } else {
          ${frame.code};
          BugseeWebViewFrame.launch({});
        }
      })();`,
    });
    await page.goto(`${top}/?body=${encodeURIComponent(OWN + html)}`);
    await page.waitForFunction(() => (window as unknown as { __reports: number }).__reports > 0);
    const child = page.frames().find((f) => f !== page.mainFrame()) as Frame;
    return { page, child };
  }
  const snapshot = async (page: Page): Promise<unknown[]> =>
    JSON.parse(
      await page.evaluate(() =>
        (
          window as unknown as { __bugsee_bridge: { snapshot(): string } }
        ).__bugsee_bridge.snapshot(),
      ),
    ) as unknown[];
  const ownOnly = [expect.objectContaining({ left: 10, top: 10 })];

  it.each([
    ['same-origin', () => ''],
    ['cross-origin', () => other],
  ])(
    'an SVG in <embed>, %s: only the page own field is masked',
    async (_name, origin) => {
      const { page } = await open(
        `<embed src="${origin()}/logo.svg" type="image/svg+xml" style="${BOX};top:100px">`,
      );
      try {
        expect(await snapshot(page)).toEqual(ownOnly);
      } finally {
        await page.close();
      }
    },
    60_000,
  );

  it('an HTML document in <embed>: masks the whole page only while it holds a field', async () => {
    const { page, child } = await open(
      `<embed src="${other}/?body=hello" type="text/html" style="${BOX};top:100px">`,
    );
    const masked = () => expect.poll(() => snapshot(page), { timeout: 15_000 });
    try {
      expect(await snapshot(page)).toEqual(ownOnly);
      await child.evaluate(() => {
        const field = document.body.appendChild(document.createElement('input'));
        field.type = 'password';
      });
      await masked().toContainEqual(WHOLE);
      await child.evaluate(() => document.querySelector('input')?.remove());
      await masked().toEqual(ownOnly);
      // a navigation inside the embed: covered once the old document has left, and still after the new one has reported
      const reports = () =>
        page.evaluate(() => (window as unknown as { __reports: number }).__reports);
      const before = await reports();
      await child.evaluate(
        (url) => {
          location.href = url;
        },
        `${other}/?body=${encodeURIComponent(OWN)}`,
      );
      await masked().toContainEqual(WHOLE);
      await expect.poll(reports, { timeout: 15_000 }).toBeGreaterThan(before);
      expect(await snapshot(page)).toContainEqual(WHOLE);
    } finally {
      await page.close();
    }
  }, 60_000);
});
