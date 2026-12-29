// REAL-BROWSER e2e for #1021: an answer is read from layout while the screen still shows the last frame, so what moved, was hidden or was
// removed stays covered where it was until two animation frames have run. Chromium, Firefox and WebKit (headless).
//
// Whether a frame has run is under the test's control: the top page's `requestAnimationFrame` is wrapped BEFORE the script loads, and while
// held, callbacks wait. The engines, their layout, frames and message delivery are real.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, firefox, type Page, webkit } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
] as const;

const FIELD = (top: number) =>
  `<style id="s">#pw{position:absolute;left:20px;top:${top}px;width:100px;height:30px;box-sizing:border-box;border:0;padding:0}</style><input id="pw" type="password">`;
const BODY = '<!doctype html><body style="margin:0">';

/** Init script of the top page: `__hold()` keeps animation frames from running, `__release()` lets them. */
const HOLDABLE = `if (window === window.top) {
  const raf = window.requestAnimationFrame.bind(window);
  let held;
  window.requestAnimationFrame = (callback) => raf((time) => { if (held) held.push(callback); else callback(time); });
  window.__hold = () => { held = held || []; };
  window.__release = () => { const due = held || []; held = undefined; for (const callback of due) raf(callback); };
}`;

type Area = { top: number; left: number; bottom: number; right: number };

describe.each(ENGINES)('what is still painted stays masked - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let frameCode: Shipped;
  let browser: Browser;
  let page: Page;
  let server: Server;
  const origins = { own: '', other: '' };

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-trail-'));
    full = await buildShipped(outDir);
    frameCode = await buildShipped(outDir, FRAME_NAME);
    server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html');
      // fixed documents only (never reflect the request)
      res.end((req.url as string) === '/child' ? BODY + FIELD(20) : BODY);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    origins.own = `http://127.0.0.1:${port}`;
    origins.other = `http://localhost:${port}`;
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

  const pulled = async (): Promise<Area[]> =>
    JSON.parse(
      await page.evaluate(() =>
        (
          window as unknown as { __bugsee_bridge: { snapshot(): string } }
        ).__bugsee_bridge.snapshot(),
      ),
    ) as Area[];
  const tops = async (): Promise<number[]> => (await pulled()).map((a) => Math.round(a.top));
  const run = (js: string): Promise<unknown> => page.evaluate(js);
  /** The first answer with these, and two frames after it: from here on there is something to hold. */
  const onScreen = async (expected: number[]): Promise<void> => {
    await expect.poll(tops).toEqual(expected);
    await run('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))');
  };

  const open = async (markup: string): Promise<void> => {
    page = await browser.newPage({ viewport: { width: 420, height: 420 } });
    await page.addInitScript(HOLDABLE);
    await page.addInitScript(
      `if (window !== window.top && location.protocol !== 'about:') {\n${frameCode.code}\n;BugseeWebViewFrame.launch();\n}`,
    );
    await page.goto(`${origins.own}/`);
    await page.evaluate((html) => {
      document.body.innerHTML = html;
      const posts: number[][] = [];
      const w = window as unknown as { BugseeBridge: unknown; __posts: number[][] };
      w.__posts = posts;
      w.BugseeBridge = {
        post: (message: string) => {
          const sent = JSON.parse(message) as { k: string; p: Array<{ top: number }> };
          if (sent.k === 'secure') posts.push(sent.p.map((a) => Math.round(a.top)));
        },
      };
    }, markup);
    await page.addScriptTag({ content: full.code });
    await run(
      `window.BugseeWebView.launch('t', { transport: 'android', controlNonce: 'control-nonce-1234567890', captureNonce: 'capture-nonce-1234567890', captureNetwork: false })`,
    );
  };

  const RULE = 'document.getElementById("s").sheet.cssRules[0].style';

  it.each([
    ['moved down', 20, `${RULE}.top = "120px"`, [120, 20], [120]],
    ['moved up', 120, `${RULE}.top = "20px"`, [20, 120], [20]],
    ['hidden', 20, `${RULE}.display = "none"`, [0, 20], [0]],
    ['removed', 20, 'document.getElementById("pw").remove()', [20], []],
  ] as const)('a field %s by no record is covered where it was until two frames', async (_, from, change, both, after) => {
    await open(FIELD(from));
    await onScreen([from]);
    await run('window.__hold()');
    expect(
      await run(`(${change}, window.__bugsee_bridge.snapshot())`).then((s) =>
        (JSON.parse(s as string) as Area[]).map((a) => a.top),
      ),
    ).toEqual(both);
    await page.waitForTimeout(1500); // no frame runs: nothing is given up
    expect(await tops()).toEqual(both);
    await run('window.__release()');
    await expect.poll(tops).toEqual(after);
  });

  it('gives the old place up with real frames, and tells native', async () => {
    await open(FIELD(20));
    await onScreen([20]);
    await run(`document.getElementById("pw").style.top = "120px"`);
    // no pull: a pull would carry the narrower set itself. The last message does, and native pulls on it
    await expect.poll(() => run('window.__posts.at(-1)'), { timeout: 5000 }).toEqual([120]);
    expect(await tops()).toEqual([120]);
  });

  // `cancelAnimationFrame` over every id takes the script's own request with the page's
  it.each([
    ['once', 'cancelAll()'],
    [
      'on a timer for a second',
      'const t = setInterval(cancelAll, 5); setTimeout(() => clearInterval(t), 1000)',
    ],
  ])('gives the old place up where the page cancels every frame request %s', async (_, how) => {
    await open(FIELD(20));
    await onScreen([20]);
    await run(`{
      const cancelAll = () => { for (let id = requestAnimationFrame(() => {}); id > 0; id--) cancelAnimationFrame(id); };
      ${RULE}.top = "120px";
      window.__bugsee_bridge.snapshot();
      ${how};
    }`);
    await page.waitForTimeout(3000); // no pull in between: its own timer has to ask again
    expect(await tops()).toEqual([120]);
  });

  const FRAME = (from: 'own' | 'other') =>
    `<style id="s">iframe{position:absolute;left:50px;top:80px;width:300px;height:200px;border:0}</style><iframe src="${origins[from]}/child"></iframe>`;

  it.each([
    'own',
    'other',
  ] as const)('a field that moved inside a frame of the %s site stays covered', async (from) => {
    await open(FRAME(from));
    await onScreen([100]);
    await run('window.__hold()');
    await page.frames()[1]?.evaluate('document.getElementById("pw").style.top = "120px"');
    await expect.poll(tops).toEqual([200, 100]);
    await run('window.__release()');
    await expect.poll(tops).toEqual([200]);
  });

  it('the fields of a moved frame element stay covered where they were', async () => {
    await open(FRAME('other'));
    await onScreen([100]);
    await run('window.__hold()');
    await run(`${RULE}.top = "200px"`);
    expect(await tops()).toEqual([220, 100]);
    await run('window.__release()');
    await expect.poll(tops).toEqual([220]);
  });
});
