// REAL-BROWSER e2e: a library that was on the page before the bundle and replaced `Array.from` (Prototype.js, MooTools) must not uncover a
// frame that is still loading its first document. The library is a stand-in, no third-party code. Chromium, Firefox and WebKit.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

interface Area {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

/** Prototype's `$A`: array-likes only, so a `Set` gives an empty list. */
const OLD_LIBRARY = `Array.from=function(x){var n=(x&&x.length)||0,out=new Array(n);while(n--)out[n]=x[n];return out;};`;
const FRAME = { top: 20, left: 30, bottom: 220, right: 330 };
const covers = (areas: Area[], r: Area): boolean =>
  areas.some(
    (a) =>
      a.left <= r.left + 1 &&
      a.top <= r.top + 1 &&
      a.right >= r.right - 1 &&
      a.bottom >= r.bottom - 1,
  );

describe.each(ENGINES)('an old library on the page - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let browser: Browser;
  let server: Server;
  let origin = '';
  const stalled: ServerResponse[] = [];

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-old-library-'));
    full = await buildShipped(outDir);
    server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html');
      if (req.url === '/slow') {
        res.write(`<!doctype html><body><input type="password">${' '.repeat(2048)}`); // never ends
        stalled.push(res);
        return;
      }
      res.end('<!doctype html><body style="margin:0">');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    for (const res of stalled.splice(0)) res.end();
    await browser?.close();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  it('keeps a frame that is still loading covered whole', async () => {
    const page = await browser.newPage();
    await page.addInitScript({
      content: `if(window===window.top){${OLD_LIBRARY}
window.BugseeBridge={post:function(){}};
${full.code}
BugseeWebView.launch('app-token',{transport:'android',controlNonce:'c',captureNonce:'x',captureNetwork:false});
}`,
    });
    await page.goto(origin);
    await page.evaluate((rect) => {
      const frame = document.createElement('iframe');
      frame.style.cssText = `position:absolute;border:0;top:${rect.top}px;left:${rect.left}px;width:300px;height:200px`;
      frame.src = '/slow';
      document.body.appendChild(frame);
    }, FRAME);
    await page.waitForFunction(
      () => document.querySelector('iframe')?.contentDocument?.querySelector('input') != null,
    );
    const snapshot = await page.evaluate(
      () =>
        JSON.parse(
          (
            window as unknown as { __bugsee_bridge: { snapshot(): string } }
          ).__bugsee_bridge.snapshot(),
        ) as Area[],
    );
    expect(covers(snapshot, FRAME)).toBe(true);
    await page.close();
  });
});
