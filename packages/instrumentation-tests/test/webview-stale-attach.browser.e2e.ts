// REAL-BROWSER e2e for #893: the parent-side attachment (#856) must never drop or outlive the document that replaced the one it attached to.
// Every case holds the new document's `load` back with a subresource that never answers (a slow third-party image), because the stale attachment's
// areas used to stay until `load`: a payment iframe was unmasked for as long as it took. Chromium and WebKit (Firefox is covered by CI).
//  - a cross-origin iframe added after launch (maskSilentFrames off AND on): its document-start frame script's report is accepted at once
//  - a same-origin frame, attached to, that navigates cross-origin: the new document's report replaces the attachment's areas
//  - maskSilentFrames: an attachment is no report. A pending cross-origin frame at late launch, and a same-origin frame whose password sits in a
//    CLOSED shadow root, are masked whole.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

const FIELD = (left: number, top: number) =>
  `<input type="password" style="position:absolute;left:${left}px;top:${top}px;width:100px;height:30px;box-sizing:border-box;border:0;padding:0">`;
/** A cross-origin document with a password field at (30, 30) and a subresource that never answers: its `load` never fires. */
const SLOW = `<!doctype html><body style="margin:0">${FIELD(30, 30)}<img src="/hang"></body>`;

interface Area {
  type: string;
  top: number;
  left: number;
  bottom: number;
  right: number;
}

describe.each(ENGINES)('stale attachments - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let frameCode: Shipped;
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
  /** The iframe sits at (50, 80), border-free: a field at (30, 30) in it is placed at (80, 110). */
  const FIELD_AT_30 = expect.objectContaining({
    type: 'text',
    top: 110,
    left: 80,
    bottom: 140,
    right: 180,
  });
  const FIELD_AT_10 = expect.objectContaining({
    type: 'text',
    top: 90,
    left: 60,
    bottom: 120,
    right: 160,
  });
  const WHOLE = expect.objectContaining({
    type: 'hidden',
    top: 80,
    left: 50,
    bottom: 380,
    right: 350,
  });

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-stale-'));
    full = await buildShipped(outDir);
    frameCode = await buildShipped(outDir, FRAME_NAME);
    other = createServer((req, res) => {
      if (req.url === '/hang') {
        hung.push(res); // never answers: the page that asks for it never finishes loading
        return;
      }
      res.setHeader('content-type', 'text/html');
      res.end(SLOW); // a fixed document (never reflect the request)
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

  /** A page whose frames carry the frame script from DOCUMENT START (what native injects), and whose top frame runs the full bundle (late: evaluated after `html` loaded). */
  async function boot(
    html: string,
    maskSilentFrames: boolean,
    frameScript: boolean,
  ): Promise<void> {
    page = await browser.newPage();
    if (frameScript) {
      await page.addInitScript({
        content: `if (window !== window.top) { ${frameCode.code}\n;window.BugseeWebViewFrame.launch(); }`,
      });
    }
    await page.addInitScript(() => {
      (window as unknown as { BugseeBridge: { post(s: string): void } }).BugseeBridge = {
        post: () => undefined,
      };
    });
    await page.setContent(html, { waitUntil: 'commit' });
    await page.waitForSelector('body');
    await page.addScriptTag({ content: full.code });
    await page.evaluate(
      ([silent]) => {
        (
          window as unknown as {
            BugseeWebView: { launch(token: string, options: Record<string, unknown>): unknown };
          }
        ).BugseeWebView.launch('app-token', {
          transport: 'android',
          controlNonce: 'stale-control-nonce',
          captureNonce: 'stale-capture-nonce',
          captureNetwork: false,
          ...(silent ? { maskSilentFrames: true } : {}),
        });
      },
      [maskSilentFrames] as const,
    );
  }
  const BODY = '<!doctype html><body style="margin:0"></body>';
  const STYLE = 'position:absolute;left:50px;top:80px;width:300px;height:300px;border:0';

  for (const silent of [false, true]) {
    it(`a cross-origin iframe added after launch is masked from its document-start script's report while its load is held back (maskSilentFrames=${silent})`, async () => {
      await boot(BODY, silent, true);
      try {
        await page.evaluate(
          ([url, style]) => {
            const f = document.createElement('iframe');
            f.style.cssText = style as string;
            f.src = url as string;
            document.body.appendChild(f);
          },
          [`${otherOrigin}/slow`, STYLE],
        );
        await expect.poll(snapshot, { timeout: 15_000 }).toEqual([FIELD_AT_30]);
        // and it STAYS field-level for as long as the load is held back (never an empty set, never the old attachment's areas)
        for (let i = 0; i < 10; i++) {
          await page.waitForTimeout(100);
          expect(await snapshot()).toEqual([FIELD_AT_30]);
        }
      } finally {
        await page.close();
      }
    }, 90_000);
  }

  for (const silent of [false]) {
    it(`a same-origin frame, attached to, that navigates cross-origin: the new document's report replaces the attachment's areas while its load is held back (maskSilentFrames=${silent})`, async () => {
      await boot(BODY, silent, true);
      try {
        await page.evaluate(
          ([style, field]) => {
            const f = document.createElement('iframe');
            f.id = 'child';
            f.style.cssText = style as string;
            document.body.appendChild(f);
            const d = f.contentDocument as Document;
            d.open();
            d.write(`<!doctype html><body style="margin:0">${field}</body>`);
            d.close();
          },
          [STYLE, FIELD(10, 10)],
        );
        await expect.poll(snapshot, { timeout: 15_000 }).toEqual([FIELD_AT_10]); // attached to the same-origin document
        await page.evaluate((url) => {
          (document.getElementById('child') as HTMLIFrameElement).src = url;
        }, `${otherOrigin}/slow`);
        await expect.poll(snapshot, { timeout: 15_000 }).toEqual([FIELD_AT_30]);
        for (let i = 0; i < 10; i++) {
          await page.waitForTimeout(100);
          expect(await snapshot()).toEqual([FIELD_AT_30]);
        }
      } finally {
        await page.close();
      }
    }, 90_000);
  }

  it('maskSilentFrames: a pending cross-origin iframe at late launch is masked whole, and stays so while its load is held back', async () => {
    await boot(
      `<!doctype html><body style="margin:0"><iframe style="${STYLE}" src="${otherOrigin}/slow"></iframe></body>`,
      true,
      false,
    );
    try {
      await expect.poll(snapshot, { timeout: 15_000 }).toEqual([WHOLE]);
      for (let i = 0; i < 10; i++) {
        await page.waitForTimeout(100);
        expect(await snapshot()).toEqual([WHOLE]);
      }
    } finally {
      await page.close();
    }
  }, 90_000);

  it('maskSilentFrames: a same-origin frame loaded before launch with its password in a CLOSED shadow root is masked whole', async () => {
    const inner =
      '<!doctype html><body style="margin:0"><div id="h"></div><script>' +
      "var r=document.getElementById('h').attachShadow({mode:'closed'});" +
      `r.innerHTML=${JSON.stringify(FIELD(10, 10))};` +
      '</script></body>';
    await boot(
      `<!doctype html><body style="margin:0"><iframe style="${STYLE}" srcdoc="${inner.replace(/"/g, '&quot;')}"></iframe></body>`,
      true,
      false,
    );
    try {
      await page.frames()[1]?.waitForLoadState('load');
      await expect.poll(snapshot, { timeout: 15_000 }).toEqual([WHOLE]);
      for (let i = 0; i < 5; i++) {
        await page.waitForTimeout(100);
        expect(await snapshot()).toEqual([WHOLE]);
      }
    } finally {
      await page.close();
    }
  }, 90_000);

  it('maskSilentFrames: a password already switched to type=text in a same-origin frame loaded before launch is masked whole', async () => {
    const inner = `<!doctype html><body style="margin:0">${FIELD(10, 10).replace('type="password"', 'type="text"')}</body>`;
    await boot(
      `<!doctype html><body style="margin:0"><iframe style="${STYLE}" srcdoc="${inner.replace(/"/g, '&quot;')}"></iframe></body>`,
      true,
      false,
    );
    try {
      await page.frames()[1]?.waitForLoadState('load');
      await expect.poll(snapshot, { timeout: 15_000 }).toEqual([WHOLE]);
    } finally {
      await page.close();
    }
  }, 60_000);
});
