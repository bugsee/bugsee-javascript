// REAL-BROWSER e2e for #926: a child frame script sends no EMPTY report while its document is still being parsed, so the top frame's
// whole-frame cover is not lifted before the frame's fields are known. Every `secure` set is watched: once a frame was covered whole, no
// later set may leave its password field bare. Chromium, Firefox and WebKit; the frame lives on a second origin, its parser stalled on a
// script that the test releases.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Frame, firefox, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sliceOfFile } from './slice';
import { buildShipped, FRAME_NAME, NATIVE_PULLS, type Shipped } from './webview-shipped';

const ENGINES = sliceOfFile(
  [
    { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
    { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
    { name: 'WebKit', launch: () => webkit.launch() },
  ] as const,
  expect.getState().testPath,
);

interface Area {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

const FIELD =
  '<input type="password" style="position:absolute;left:10px;top:10px;width:100px;height:30px">';
const STALL = '<script src="/stall.js"></script>';
const doc = (body: string, head = ''): string =>
  `<!doctype html><head>${head}</head><body style="margin:0">${body}</body>`;
/** The page claims that it has loaded: neither event is the browser's own. */
const FAKE_EVENTS = `<script>document.dispatchEvent(new Event("DOMContentLoaded",{bubbles:true}));dispatchEvent(new Event("load"))</script>`;
/** The page clears every timer id it can name. */
const NO_TIMERS = '<script>for (let i = 0; i < 100000; i++) clearTimeout(i)</script>';
/** The document is rewritten from a timer while its parser waits for a script: `close()` raises DOMContentLoaded at once. */
const REWRITE = `<script>setTimeout(()=>{document.open();document.write(${JSON.stringify(`<body style="margin:0">${FIELD}`).replace(/</g, '\\u003c')});document.close()},300)</script>`;
/** The same rewrite, writing a frame: nothing has announced it to the change observer when `close()` raises its event. */
const REWRITE_FRAME = `<script>setTimeout(()=>{document.open();document.write(${JSON.stringify('<body style="margin:0"><iframe src="/old" style="border:0;width:200px;height:200px"></iframe>').replace(/</g, '\\u003c')});document.close()},300)</script>`;
/** And one writing a field beside a `srcdoc` frame: the frame is attached to from inside the report that `close()` sends. */
const REWRITE_SRCDOC = `<script>setTimeout(()=>{document.open();document.write(${JSON.stringify(`<body style="margin:0">${FIELD}<iframe srcdoc="<p>n</p>" style="border:0;width:50px;height:20px"></iframe>`).replace(/</g, '\\u003c')});document.close()},300)</script>`;
const PAGES: Record<string, string> = {
  '/field': doc(FIELD),
  '/nothing': doc('<p>x</p>'),
  '/stall-before': doc(`<p>x</p>${STALL}${FIELD}`),
  '/stall-after': doc(`${FIELD}${STALL}`),
  '/stall-nothing': doc(`<p>x</p>${STALL}`),
  '/fake-events': doc(`<p>x</p>${FAKE_EVENTS}${STALL}${FIELD}`),
  '/old': doc(FIELD),
  '/new-early': doc(`<div style="position:absolute;left:0;top:150px">${FIELD}</div>${STALL}`),
  '/new-late-moved': doc(
    `<p>x</p>${STALL}<div style="position:absolute;left:0;top:150px">${FIELD}</div>`,
  ),
  '/dead-set-timeout': doc(`<p>x</p>${STALL}`),
  '/no-timers': doc(`<p>x</p>${NO_TIMERS}${STALL}`),
  '/srcdoc-field': doc(
    `<iframe srcdoc="<p>n</p>" style="border:0;width:50px;height:20px"></iframe>${FIELD}`,
  ),
  '/srcdoc-field-deferred': doc(
    `<iframe srcdoc="<p>n</p>" style="border:0;width:50px;height:20px"></iframe>${FIELD}`,
    '<script defer src="/stall.js"></script>',
  ),
  '/rewrite-srcdoc': doc(`<p>x</p>${REWRITE_SRCDOC}${STALL}`),
  '/rewrite-frame': doc(`<p>x</p>${REWRITE_FRAME}${STALL}`),
  '/rewrite': doc(`<p>x</p>${REWRITE}${STALL}`),
};
/** The iframe on the top page. */
const WHOLE = { top: 80, left: 50, bottom: 380, right: 350 };
const PASSWORD = { top: 90, left: 60, bottom: 120, right: 160 };
const covers = (areas: Area[], r: Area): boolean =>
  areas.some(
    (a) =>
      a.left <= r.left + 1 &&
      a.top <= r.top + 1 &&
      a.right >= r.right - 1 &&
      a.bottom >= r.bottom - 1,
  );

describe.each(ENGINES)("#926 a child frame's first report - real $name", (engine) => {
  let outDir = '';
  let full: Shipped;
  let frame: Shipped;
  let browser: Browser;
  let top: Server;
  let other: Server;
  let topOrigin = '';
  let otherOrigin = '';
  const stalled: ServerResponse[] = [];
  const release = (): void => {
    for (const res of stalled.splice(0)) res.end('');
  };

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-first-report-'));
    full = await buildShipped(outDir);
    frame = await buildShipped(outDir, FRAME_NAME);
    other = createServer((req, res) => {
      if (req.url === '/stall.js') {
        stalled.push(res);
        return;
      }
      res.setHeader('content-type', 'text/html');
      res.end(PAGES[req.url ?? ''] ?? doc(''));
    });
    top = createServer((_req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(doc(''));
    });
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => top.listen(0, '127.0.0.1', r));
    otherOrigin = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
    topOrigin = `http://127.0.0.1:${(top.address() as AddressInfo).port}`;
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    release();
    await browser?.close();
    other?.closeAllConnections();
    await new Promise((r) => other?.close(r));
    await new Promise((r) => top?.close(r));
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  /** The top page with both scripts injected at document start, then one iframe inserted. */
  async function boot(attributes: Record<string, string>, before?: () => void): Promise<Page> {
    release();
    const page = await browser.newPage();
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    if (before) await page.addInitScript(before); // runs ahead of the SDK
    await page.addInitScript({
      content: `if(window===window.top){
window.__posts=[];window.BugseeBridge={post:(s)=>window.__posts.push(s)};
${full.code}
BugseeWebView.launch('app-token',{transport:'android',controlNonce:'c',captureNonce:'x',captureNetwork:false});
}else{
${frame.code}
BugseeWebViewFrame.launch();
}`,
    });
    await page.goto(topOrigin);
    const resolved = attributes.path ? { src: `${otherOrigin}${attributes.path}` } : attributes;
    await page.evaluate((attrs) => {
      const el = document.createElement('iframe');
      el.style.cssText = 'position:absolute;left:50px;top:80px;width:300px;height:300px;border:0';
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      document.body.appendChild(el);
    }, resolved);
    return page;
  }
  const sleep = (page: Page, ms: number) => page.waitForTimeout(ms);
  const secures = async (page: Page): Promise<Area[][]> =>
    (await page.evaluate(() => (window as unknown as { __posts: string[] }).__posts))
      .map((raw) => JSON.parse(raw) as { k: string; p?: string | Area[] })
      .filter((m) => m.k === 'secure')
      .map((m) => (typeof m.p === 'string' ? (JSON.parse(m.p) as Area[]) : (m.p ?? [])));
  const snapshot = async (page: Page): Promise<Area[]> =>
    JSON.parse(
      await page.evaluate(() =>
        (
          window as unknown as { __bugsee_bridge: { snapshot(): string } }
        ).__bugsee_bridge.snapshot(),
      ),
    ) as Area[];
  /** The sets posted after the first one that covered the frame whole and that leave the field bare. */
  const bare = (sets: Area[][]): Area[][] => {
    const from = sets.findIndex((s) => covers(s, WHOLE));
    return from === -1 ? [] : sets.slice(from).filter((s) => !covers(s, PASSWORD));
  };
  const src = (path: string): Record<string, string> => ({ path });

  it.each([
    ['a plain page', src('/field')],
    ['a page rewritten with document.open while its parser is stalled', src('/rewrite')],
    ['a rewrite that writes a field and a srcdoc frame', src('/rewrite-srcdoc')],
  ])('%s: covered from the whole frame to its field, never bare between', async (_name, attrs) => {
    const page = await boot(attrs);
    try {
      await sleep(page, 1500);
      expect(covers(await snapshot(page), PASSWORD)).toBe(true);
      expect(bare(await secures(page))).toEqual([]);
    } finally {
      await page.close();
    }
  });

  // These are masked from the parent too (a same-origin document), and an EMPTY report of the frame's initial `about:blank` can arrive in
  // between, with or without this change: what is pinned here is that each ends with its field covered.
  it.each([
    ['a srcdoc frame', { srcdoc: doc(FIELD) }],
    ['an about:blank frame', {}],
  ])('%s ends covered by its field', async (name, attrs) => {
    const page = await boot(attrs as Record<string, string>);
    try {
      if (name === 'an about:blank frame') {
        await page.evaluate((html) => {
          const d = document.querySelector('iframe')?.contentDocument as Document;
          d.body.innerHTML = html;
          d.body.style.margin = '0';
        }, FIELD);
      }
      await sleep(page, 1500);
      expect(covers(await snapshot(page), PASSWORD)).toBe(true);
    } finally {
      await page.close();
    }
  });

  it('a parser stalled before the field: covered whole, then by the field, never bare', async () => {
    const page = await boot(src('/stall-before'));
    try {
      await sleep(page, 1200);
      expect(covers(await snapshot(page), WHOLE)).toBe(true);
      release();
      await sleep(page, 800);
      const now = await snapshot(page);
      expect(covers(now, PASSWORD)).toBe(true);
      expect(covers(now, WHOLE)).toBe(false);
      expect(bare(await secures(page))).toEqual([]);
    } finally {
      release();
      await page.close();
    }
  });

  it("the page's own load events end nothing: covered whole until the parser gets there", async () => {
    const page = await boot(src('/fake-events'));
    try {
      await sleep(page, 1200);
      expect(covers(await snapshot(page), WHOLE)).toBe(true);
      release();
      await sleep(page, 800);
      expect(covers(await snapshot(page), PASSWORD)).toBe(true);
      expect(bare(await secures(page))).toEqual([]);
    } finally {
      release();
      await page.close();
    }
  });

  // #937: nothing but the timer watches the bound, so a page without one keeps the frame covered until the parser gets on
  it.each([
    ['a page that cleared every timer', '/no-timers', undefined],
    [
      'a setTimeout replaced before the script runs',
      '/dead-set-timeout',
      () => {
        if (location.pathname === '/dead-set-timeout') window.setTimeout = (() => 0) as never;
      },
    ],
  ])('%s keeps the stalled frame covered, until the parser gets to the end', async (_n, path, before) => {
    const page = await boot(src(path), before);
    try {
      await sleep(page, 4000);
      expect(covers(await snapshot(page), WHOLE)).toBe(true);
      release();
      await sleep(page, 500);
      expect(await snapshot(page)).toEqual([]);
    } finally {
      release();
      await page.close();
    }
  });

  it.each([
    '/field',
    '/stall-nothing',
    '/nothing',
  ])('%s: no animation frame is left requested in the child frame', async (path) => {
    const page = await boot(src(path), () => {
      if (window === window.top) return;
      const pending = new Set<number>();
      const ask = window.requestAnimationFrame.bind(window);
      const cancel = window.cancelAnimationFrame.bind(window);
      (window as unknown as { __pending: Set<number> }).__pending = pending;
      window.requestAnimationFrame = (run) => {
        const handle = ask((at) => {
          pending.delete(handle);
          run(at);
        });
        pending.add(handle);
        return handle;
      };
      window.cancelAnimationFrame = (handle) => {
        pending.delete(handle);
        cancel(handle);
      };
    });
    try {
      await sleep(page, 1200);
      const child = page.frames().find((f) => f.url().endsWith(path)) as Frame;
      const pending = await child.evaluate(
        () => (window as unknown as { __pending: Set<number> }).__pending.size,
      );
      expect(pending).toBe(0);
    } finally {
      release();
      await page.close();
    }
  });

  it.each([
    ['/new-early', 'keeps its own farewell'],
    ['/new-late-moved', 'keeps its own farewell'],
    ['/new-early', 'lost its farewell'],
    ['/new-late-moved', 'lost its farewell'],
  ])("after a navigation to %s the new document's field is covered once it exists; the old one %s", async (next, farewell) => {
    const lost = farewell === 'lost its farewell';
    const page = await boot(src('/old'));
    try {
      await sleep(page, 1200);
      const old = page.frames().find((f) => f.url().endsWith('/old')) as Frame;
      // where the new document shows its field: 150 px below the old one's
      const MOVED = { ...PASSWORD, top: PASSWORD.top + 150, bottom: PASSWORD.bottom + 150 };
      expect(covers(await snapshot(page), PASSWORD)).toBe(true);
      expect(covers(await snapshot(page), MOVED)).toBe(false);
      release();
      await old.evaluate(
        ([to, drop]) => {
          if (drop) window.addEventListener('pagehide', (e) => e.stopImmediatePropagation(), true);
          location.href = to as string;
        },
        [next, lost] as const,
      );
      await sleep(page, 800);
      // the early field exists by now; the late one once the parser goes on
      if (next === '/new-early') expect(covers(await snapshot(page), MOVED)).toBe(true);
      release();
      await sleep(page, 800);
      expect(covers(await snapshot(page), MOVED)).toBe(true);
    } finally {
      release();
      await page.close();
    }
  });

  it('a frame written just before document.close() is covered by the report that close() sends', async () => {
    const page = await boot(src('/rewrite-frame'));
    try {
      await sleep(page, 1200);
      expect(covers(await snapshot(page), PASSWORD)).toBe(true);
      expect(bare(await secures(page))).toEqual([]);
    } finally {
      release();
      await page.close();
    }
  });

  it.each([
    '/srcdoc-field',
    '/srcdoc-field-deferred',
  ])('%s: the report that ends the wait has the field beside an attached frame in it', async (path) => {
    const page = await boot(src(path));
    try {
      await sleep(page, 500);
      release();
      await sleep(page, 800);
      expect((await snapshot(page)).length).toBeGreaterThan(0);
      expect(bare(await secures(page))).toEqual([]);
    } finally {
      release();
      await page.close();
    }
  });

  it('a parser stalled after the field: the field is reported at once', async () => {
    const page = await boot(src('/stall-after'));
    try {
      await sleep(page, 1200);
      const now = await snapshot(page);
      expect(covers(now, PASSWORD)).toBe(true);
      expect(covers(now, WHOLE)).toBe(false);
      expect(bare(await secures(page))).toEqual([]);
    } finally {
      release();
      await page.close();
    }
  });

  it('a parser stalled for good with nothing to mask: covered for a bounded time only', async () => {
    const page = await boot(src('/stall-nothing'));
    try {
      await sleep(page, 1200);
      expect(covers(await snapshot(page), WHOLE)).toBe(true);
      await sleep(page, 2800);
      expect(await snapshot(page)).toEqual([]);
    } finally {
      release();
      await page.close();
    }
  });

  it('a frame with nothing to mask is uncovered once it is parsed', async () => {
    const page = await boot(src('/nothing'));
    try {
      await sleep(page, 1500);
      expect(await snapshot(page)).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
