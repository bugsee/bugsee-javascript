// REAL-BROWSER e2e for #1061: a pull gives native what the page shows NOW. Where the field was back before the script's next check, that
// check took the page as unchanged, and native kept the place the field had already left. Chromium and WebKit (headless).
//
// The host is a stand-in that does what the apps do: it pulls on each `secure`, and keeps the last answer it was given. The cases also pull
// by hand, as native does where a signal of something else arrives. No soft keyboard and no rubber band exists headless: a viewport that
// shrinks and grows, and content pushed away and back, stand in for them.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Page, webkit } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
] as const;

const PAGE = `<!doctype html><body style="margin:0"><style id="s">
#pw{position:absolute;left:20px;top:100px;width:120px;height:30px;box-sizing:border-box;border:0;padding:0}
@keyframes shake{0%{transform:translateY(0)}50%{transform:translateY(120px)}100%{transform:translateY(0)}}
</style><div id="wrap"><input id="pw" type="password"></div>`;

/** `post` of the stand-in host: pull on each `secure`, keep the last answer. */
const HOST = `window.__held = [];
window.__posts = 0;
window.__pull = function () { window.__held = JSON.parse(window.__bugsee_bridge.snapshot()); };
window.BugseeBridge = { post: function (message) {
  if (message.indexOf('"k":"secure"') < 0) return;
  window.__posts++;
  setTimeout(window.__pull, 0);
} };`;

type Area = { top: number; left: number; bottom: number; right: number };

/** Run in the page: the moves and pulls of one case. `move` and `back` are bodies of functions of the page's style sheet. */
interface Shape {
  name: string;
  head?: string;
  move: string;
  back: string;
  /** ms after the move at which the host pulls, one entry per pull. */
  pulls: number[];
  /** Is a check already waiting to run when the move happens? */
  pending: boolean;
}

const RULE = {
  move: "sheet.insertRule('#pw{top:300px !important}', sheet.cssRules.length)",
  back: 'sheet.deleteRule(sheet.cssRules.length - 1)',
};

const SHAPES: Shape[] = [
  { name: 'two pulls 40 ms apart', ...RULE, pulls: [3, 43], pending: true },
  { name: 'two pulls 70 ms apart', ...RULE, pulls: [3, 73], pending: true },
  { name: 'one pull', ...RULE, pulls: [3], pending: true },
  { name: 'two pulls, no check waiting', ...RULE, pulls: [0, 45], pending: false },
  {
    name: 'a shake by style rules',
    move: "sheet.insertRule('#pw{transform:translateX(60px) !important}', sheet.cssRules.length); setTimeout(function () { sheet.insertRule('#pw{transform:translateX(-60px) !important}', sheet.cssRules.length); }, 20)",
    back: 'sheet.deleteRule(sheet.cssRules.length - 1); sheet.deleteRule(sheet.cssRules.length - 1)',
    pulls: [3, 45],
    pending: true,
  },
  {
    name: 'a shake by a CSS animation',
    move: "document.getElementById('pw').style.animation = 'shake 300ms linear'",
    back: 'void 0',
    pulls: [100, 160],
    pending: false,
  },
  {
    name: 'content pushed away and back (rubber band)',
    move: "sheet.insertRule('#wrap{transform:translateY(150px)}', sheet.cssRules.length)",
    back: RULE.back,
    pulls: [3, 45],
    pending: true,
  },
];

describe.each(ENGINES)('a pull while the field is briefly elsewhere - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let browser: Browser;
  let page: Page;
  let server: Server;
  let origin = '';

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-pull-'));
    full = await buildShipped(outDir);
    server = createServer((_req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(PAGE);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await engine.launch();
  }, 180_000);
  afterEach(async () => {
    await page?.close();
  });
  afterAll(async () => {
    await browser?.close();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  const open = async (): Promise<void> => {
    page = await browser.newPage({ viewport: { width: 420, height: 640 } });
    await page.goto(`${origin}/`);
    await page.evaluate(HOST);
    await page.addScriptTag({ content: full.code });
    await page.evaluate(
      `window.BugseeWebView.launch('t', { transport: 'android', controlNonce: 'control-nonce-1234567890', captureNonce: 'capture-nonce-1234567890', captureNetwork: false })`,
    );
    await page.waitForTimeout(1500);
  };

  /** Is the field, where it is now, inside what the host holds? */
  const covered = (): Promise<boolean> =>
    page.evaluate(() => {
      const r = (document.getElementById('pw') as HTMLElement).getBoundingClientRect();
      return (window as unknown as { __held: Area[] }).__held.some(
        (a) =>
          a.left <= r.left + scrollX + 1.5 &&
          a.top <= r.top + scrollY + 1.5 &&
          a.right >= r.right + scrollX - 1.5 &&
          a.bottom >= r.bottom + scrollY - 1.5,
      );
    });
  const posts = (): Promise<number> =>
    page.evaluate(() => (window as unknown as { __posts: number }).__posts);

  const stays = async (): Promise<void> => {
    await page.waitForTimeout(1000);
    expect(await covered()).toBe(true);
    const rest = await posts();
    await page.waitForTimeout(1500);
    expect(await covered()).toBe(true);
    expect(await posts()).toBe(rest); // no post, pull, post round
  };

  it.each(SHAPES)('keeps the field covered: $name', async (shape) => {
    await open();
    expect(await covered()).toBe(true);
    await page.evaluate(
      `new Promise(function (done) {
        var sheet = document.getElementById('s').sheet;
        // a change the script looks into: a check is then waiting, and the watch over the field says nothing meanwhile
        if (${shape.pending}) document.head.appendChild(document.createElement('style'));
        setTimeout(function () {
          ${shape.move};
          var pulls = ${JSON.stringify(shape.pulls)};
          pulls.forEach(function (at, i) {
            setTimeout(function () {
              window.__pull();
              if (i === pulls.length - 1) { ${shape.back}; done(); }
            }, at);
          });
        }, 10);
      })`,
    );
    await stays();
  });

  it('keeps the field covered while the viewport shrinks and grows back (keyboard)', async () => {
    await open();
    await page.evaluate(() => {
      (document.getElementById('pw') as HTMLElement).style.cssText =
        'position:fixed;top:auto;bottom:10px';
    });
    await page.waitForTimeout(800);
    await page.setViewportSize({ width: 420, height: 360 });
    await page.evaluate('window.__pull()');
    await page.setViewportSize({ width: 420, height: 640 });
    await stays();
  });
});
