// REAL-BROWSER e2e for the top page that runs no scripts (#904): under a `Content-Security-Policy: sandbox` header an injected script still runs (iOS) but
// receives no events, so nothing would refresh its rects: the WHOLE VIEW is masked. The opposite error blacks out an app's whole video, so every page that
// does run scripts, however its event APIs are wrapped or replaced, must never be masked that way. Chromium and WebKit only.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME, NATIVE_PULLS, type Shipped } from './webview-shipped';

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
  focused?: boolean;
}

const VIEW: Area = {
  type: 'text',
  top: 0,
  left: 0,
  bottom: 10_000_000,
  right: 10_000_000,
  focused: true,
};
const FIELD = expect.objectContaining({ type: 'text', top: 100, left: 0 });
const BODY = `<!doctype html><body style="margin:0;height:3000px"><div id="s" style="height:300px;overflow:auto"><div style="height:100px"></div><input type="password" style="display:block;width:100px;height:30px"><div style="height:900px"></div></div></body>`;

/** What a page does to the event APIs before a late injection. None of these pages may ever be taken for one that runs no scripts. */
const TAMPERED: Record<string, string> = {
  'a polyfilled Event constructor': `window.Event = function (type) { return { type }; };`,
  'an Event constructor that throws': `window.Event = function () { throw new Error('no'); };`,
  'a dispatchEvent that swallows': `window.dispatchEvent = function () { return true; };`,
  'a dispatchEvent that throws': `window.dispatchEvent = function () { throw new Error('no'); };`,
  'an addEventListener that adds nothing': `window.addEventListener = function () {};`,
  'an addEventListener that defers': `const add = window.addEventListener; window.addEventListener = function (...a) { setTimeout(() => add.apply(this, a), 50); };`,
  'zone.js style wrapping': `const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener, wrapped = new WeakMap();
    EventTarget.prototype.addEventListener = function (t, l, o) { if (typeof l !== 'function') return add.call(this, t, l, o); const w = function (e) { return Promise.resolve().then(() => l.call(this, e)); }; wrapped.set(l, w); return add.call(this, t, w, o); };
    EventTarget.prototype.removeEventListener = function (t, l, o) { return remove.call(this, t, wrapped.get(l) || l, o); };`,
  'a page listener that stops every event first': `for (const t of ['__bugsee_hearing_probe','message','scroll','resize','focus','blur','load','pointerdown','keydown']) window.addEventListener(t, (e) => e.stopImmediatePropagation(), true);`,
  'a dispatchEvent that swallows and matchMedia that says scripting is off': `window.dispatchEvent = function () { return true; }; window.matchMedia = () => ({ matches: true });`,
};

describe.each(ENGINES)('a top page that runs no scripts - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let frameShipped: Shipped;
  let browser: Browser;
  let page: Page;

  const snapshot = async (): Promise<Area[]> =>
    JSON.parse(
      await page.evaluate(
        () =>
          (
            window as unknown as { __bugsee_bridge: { snapshot(): string } }
          ).__bugsee_bridge.snapshot() as string,
      ),
    ) as Area[];
  const secures = async (): Promise<Area[][]> =>
    (await page.evaluate(() => (window as unknown as { __posts: string[] }).__posts))
      .map((raw) => JSON.parse(raw) as { k?: string; p?: string | Area[] })
      .filter((m) => m.k === 'secure')
      .map((m) => (typeof m.p === 'string' ? (JSON.parse(m.p) as Area[]) : (m.p ?? [])));
  const launch = () => `window.__posts = [];
    window.BugseeBridge = { post: (s) => window.__posts.push(s) };
    ${full.code};
    BugseeWebView.launch('app-token', { transport: 'android', controlNonce: 'sandbox-control-nonce', captureNonce: 'sandbox-capture-nonce', captureNetwork: false });
    undefined;`;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-unheard-'));
    full = await buildShipped(outDir);
    frameShipped = await buildShipped(outDir, FRAME_NAME);
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  async function open(
    csp: string | undefined,
    how: 'document-start' | 'late',
    body: string = BODY,
    pageScript = '',
  ): Promise<void> {
    page = await browser.newPage();
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await page.route('http://*.test/**', (route) => {
      const url = route.request().url();
      return route.fulfill({
        contentType: 'text/html',
        headers: {
          ...(csp !== undefined && url.startsWith('http://top.test/')
            ? { 'Content-Security-Policy': csp }
            : {}),
        },
        body: url.startsWith('http://top.test/') ? body : '<p>other</p>',
      });
    });
    if (how === 'document-start') {
      // as native injects them: the full bundle in the top frame, the frame script in every other
      await page.addInitScript({
        content: `if (window === window.top) { ${launch()} } else { ${frameShipped.code}; BugseeWebViewFrame.launch(); }`,
      });
    }
    await page.goto('http://top.test/');
    if (pageScript !== '') {
      await page.evaluate(`${pageScript}; undefined`);
    }
    if (how === 'late') {
      await page.evaluate(launch());
    }
  }
  /** Everything that moves a field or takes the keyboard. */
  const poke = async (): Promise<void> => {
    await page.evaluate(() => {
      (document.getElementById('s') as HTMLElement).scrollTop = 40;
    });
    await page.setViewportSize({ width: 600, height: 500 });
    await page.mouse.click(50, 75);
    await page.waitForTimeout(600);
  };
  const neverWholeView = async (): Promise<void> => {
    const all = [...(await secures()), await snapshot()];
    expect(all.flat().filter((a) => a.bottom >= 10_000_000)).toEqual([]);
  };

  const NORMAL: Array<[string, string | undefined, string]> = [
    ['a normal page', undefined, BODY],
    [
      'a page with a cross-origin iframe',
      undefined,
      `${BODY}<iframe src="http://kid.test/"></iframe>`,
    ],
    ['a CSP with no sandbox directive', "script-src 'none'; object-src 'none'", BODY],
    ['a CSP sandbox that allows scripts', 'sandbox allow-scripts', BODY],
    ['a Trusted Types page', "require-trusted-types-for 'script'", BODY],
  ];
  for (const how of ['document-start', 'late'] as const) {
    it.each(NORMAL)(
      `%s is never masked whole (${how})`,
      async (_name, csp, body) => {
        await open(csp, how, body);
        try {
          await page.waitForTimeout(300);
          // a first pull after a change may still carry what was masked before it, for two frames (#1021)
          await expect.poll(snapshot, { timeout: 1000 }).toEqual([FIELD]);
          await poke();
          await neverWholeView();
        } finally {
          await page.close();
        }
      },
      60_000,
    );
  }

  it.each(Object.entries(TAMPERED))(
    '%s does not black the page out',
    async (_name, script) => {
      await open(undefined, 'late', BODY, script);
      try {
        await page.waitForTimeout(300);
        // a first pull after a change may still carry what was masked before it, for two frames (#1021)
        await expect.poll(snapshot, { timeout: 1000 }).toEqual([FIELD]);
        await poke();
        await neverWholeView();
      } finally {
        await page.close();
      }
    },
    60_000,
  );

  for (const how of ['document-start', 'late'] as const) {
    it(`the sandboxed page is masked whole (${how}): at launch, after an inner scroll, a resize, focus and a reopened document`, async () => {
      await open('sandbox allow-forms', how);
      try {
        expect((await secures())[0]).toEqual([VIEW]);
        await poke();
        expect(await snapshot()).toEqual([VIEW]);
        expect((await secures()).at(-1)).toEqual([VIEW]);
        await page.evaluate(() => window.scrollTo(0, 200));
        expect(await snapshot()).toEqual([VIEW]);
        await page.evaluate(
          `document.open(); document.write('<p>y</p><input type="password">'); document.close(); undefined`,
        );
        await page.waitForTimeout(300);
        expect(await snapshot()).toEqual([VIEW]);
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  for (const how of ['document-start', 'late'] as const) {
    it(`a sandboxed page that also enforces Trusted Types is pushed and pulled whole (${how})`, async () => {
      await open("sandbox allow-forms; require-trusted-types-for 'script'", how);
      try {
        await expect
          .poll(async () => (await secures()).at(-1), { timeout: 15_000 })
          .toEqual([VIEW]);
        expect(await snapshot()).toEqual([VIEW]);
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  it('an XHTML page with a swallowing dispatchEvent is not blacked out', async () => {
    page = await browser.newPage();
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await page.route('http://top.test/', (route) =>
      route.fulfill({
        contentType: 'application/xhtml+xml',
        body: '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body style="margin:0"><input type="password" style="position:absolute;left:0;top:100px"/></body></html>',
      }),
    );
    try {
      await page.goto('http://top.test/');
      await page.evaluate(`${TAMPERED['a dispatchEvent that swallows']} undefined`);
      await page.evaluate(launch());
      await page.waitForTimeout(300);
      // a first pull after a change may still carry what was masked before it, for two frames (#1021)
      await expect.poll(snapshot, { timeout: 1000 }).toEqual([FIELD]);
      await neverWholeView();
    } finally {
      await page.close();
    }
  }, 60_000);

  it('the sandboxed page is still masked whole after going away and back', async () => {
    await open('sandbox allow-forms', 'document-start');
    try {
      await page.goto('http://elsewhere.test/');
      await page.goBack();
      await page.waitForTimeout(300);
      expect(await snapshot()).toEqual([VIEW]);
    } finally {
      await page.close();
    }
  }, 60_000);

  // The parent reads the frame's document when a report is HANDLED: with a busy parent, an `h: 0` of the sandboxed document can be handled once the
  // frame already shows the next one. The next document's own proven report must lift that late mark.
  it('a late unheard mark from the document before does not keep the next same-origin page masked whole', async () => {
    const WHOLE_FRAME = expect.objectContaining({ type: 'hidden', top: 80, left: 50 });
    const FORM =
      '<!doctype html><body style="margin:0;height:900px"><input type="password" style="display:block;width:100px;height:30px"></body>';
    let lateMarks = 0;
    // the race is a matter of task order: tried until it was seen (WebKit sees it almost every time)
    for (let attempt = 0; attempt < 10 && lateMarks < 3; attempt += 1) {
      page = await browser.newPage();
      await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
      await page.route('http://top.test/**', async (route) => {
        const url = route.request().url();
        if (url === 'http://top.test/ok') {
          await new Promise((r) => setTimeout(r, 60));
        }
        return route.fulfill({
          contentType: 'text/html',
          ...(url === 'http://top.test/deaf'
            ? { headers: { 'Content-Security-Policy': 'sandbox allow-same-origin allow-forms' } }
            : {}),
          body:
            url === 'http://top.test/'
              ? '<!doctype html><body style="margin:0"><iframe id="c" src="http://top.test/deaf" style="position:absolute;left:50px;top:80px;width:300px;height:300px;border:0"></iframe></body>'
              : FORM,
        });
      });
      await page.addInitScript({
        content: `if (window === window.top) {
          window.__late = 0;
          window.addEventListener('message', (e) => {
            try { if (e.data.h === 0 && e.source.document.URL === 'http://top.test/ok') window.__late += 1; } catch {}
          });
          ${launch()}
        } else { ${frameShipped.code}; BugseeWebViewFrame.launch(); }`,
      });
      try {
        await page.goto('http://top.test/');
        await page.waitForTimeout(300);
        await page.evaluate(`new Promise((done) => {
          const frame = document.getElementById('c');
          const old = frame.contentDocument;
          frame.addEventListener('load', () => setTimeout(done, 300), { once: true });
          frame.src = 'http://top.test/ok';
          // 25 ms parent tasks, the old document changing in each, until the frame shows the next one
          const busy = setInterval(() => {
            if (frame.contentDocument !== old) return clearInterval(busy);
            old.body.appendChild(old.createElement('input')).type = 'password';
            const end = Date.now() + 25;
            while (Date.now() < end);
          }, 0);
        })`);
        // the next page changes: its live script reports again
        await page.evaluate(`
          const next = document.getElementById('c').contentDocument;
          next.body.appendChild(next.createElement('input')).type = 'password';
        `);
        await page.waitForTimeout(500);
        lateMarks += await page.evaluate(() => (window as unknown as { __late: number }).__late);
        const areas = await snapshot();
        expect(areas).not.toContainEqual(WHOLE_FRAME);
        expect(areas.length).toBeGreaterThan(0);
      } finally {
        await page.close();
      }
    }
    if (engine.name === 'WebKit') {
      expect(lateMarks).toBeGreaterThan(0); // the race was really run
    }
  }, 120_000);
});
