// REAL-BROWSER e2e for #893: the parent-side attachment (#856) must never drop or outlive the document that replaced the one it attached to.
// Every case holds the new document's `load` back with a subresource that never answers (a slow third-party image), because the stale attachment's
// areas used to stay until `load`: a payment iframe was unmasked for as long as it took. Chromium and WebKit (headless).
//
// Every case is asserted on what native was PUSHED (the last `secure` message), during that window, and only then on a pull: a pull re-syncs the
// attachments itself and would hide a missing push. The frame script is kept out of `about:` documents, as on the hosts that reported this: the
// parent attaches to a new iframe's initial about:blank.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Page, webkit } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME, NATIVE_PULLS, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
] as const;

const FIELD = (left: number, top: number, type = 'password') =>
  `<input type="${type}" style="position:absolute;left:${left}px;top:${top}px;width:100px;height:30px;box-sizing:border-box;border:0;padding:0">`;
const BODY_OPEN = '<!doctype html><body style="margin:0">';
/** A document with a password field at (30, 30) and a subresource that never answers: its `load` never fires. */
const SLOW = `${BODY_OPEN}${FIELD(30, 30)}<img src="/hang"></body>`;
const STYLE = 'position:absolute;left:50px;top:80px;width:300px;height:300px;border:0';
/** How long `/delayed` withholds the response: the frame is still on its initial about:blank while the SDK launches. */
const DELAY_MS = 1500;

interface Area {
  type: string;
  top: number;
  left: number;
  bottom: number;
  right: number;
}

/** The iframe sits at (50, 80), border-free: a field at (30, 30) in it is placed at (80, 110). */
const FIELD_AT_30 = [expect.objectContaining({ type: 'text', top: 110, left: 80 })];
const WHOLE = [
  expect.objectContaining({ type: 'hidden', top: 80, left: 50, bottom: 380, right: 350 }),
];

describe.each(ENGINES)('stale attachments - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let frameCode: Shipped;
  let browser: Browser;
  let page: Page;
  let server: Server;
  let origin = '';
  let otherOrigin = '';
  const hung: ServerResponse[] = [];
  let html = '';

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-stale-'));
    full = await buildShipped(outDir);
    frameCode = await buildShipped(outDir, FRAME_NAME);
    server = createServer((req, res) => {
      if (req.url === '/hang') {
        hung.push(res); // never answers: the document that asks for it never finishes loading
        return;
      }
      res.setHeader('content-type', 'text/html');
      // fixed documents only (never reflect the request)
      if (req.url === '/delayed') {
        setTimeout(() => res.end(SLOW), DELAY_MS);
      } else {
        res.end(req.url === '/slow' ? SLOW : html);
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    origin = `http://127.0.0.1:${port}`;
    otherOrigin = `http://localhost:${port}`; // another SITE: out of process in Chromium, as a payment frame is
    browser = await engine.launch();
  }, 180_000);
  afterEach(async () => {
    await page?.close();
    for (const r of hung.splice(0)) r.destroy();
  });
  afterAll(async () => {
    await browser?.close();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  /** What native was last told (the areas of the newest `secure` push). */
  const pushed = async (): Promise<Area[] | undefined> =>
    page.evaluate(() => {
      const posts = (window as unknown as { __posts: string[] }).__posts;
      for (let i = posts.length - 1; i >= 0; i--) {
        const m = JSON.parse(posts[i] as string) as { k: string; p: unknown };
        if (m.k === 'secure') return m.p as Area[];
      }
      return undefined;
    });
  const pulled = async (): Promise<Area[]> =>
    JSON.parse(
      await page.evaluate(() =>
        (
          window as unknown as { __bugsee_bridge: { snapshot(): string } }
        ).__bugsee_bridge.snapshot(),
      ),
    ) as Area[];
  /** The mask reaches `expected` without any pull, and STAYS there for a second while the load is held back; then a pull agrees. */
  const holds = async (expected: unknown[]): Promise<void> => {
    await expect.poll(pushed, { timeout: 10_000 }).toEqual(expected);
    for (let i = 0; i < 10; i++) {
      await page.waitForTimeout(100);
      expect(await pushed()).toEqual(expected);
    }
    expect(await pulled()).toEqual(expected);
  };

  /** The areas of every `secure` push so far. */
  const history = async (): Promise<Area[][]> =>
    (await page.evaluate(() => (window as unknown as { __posts: string[] }).__posts))
      .map((m) => JSON.parse(m) as { k: string; p: Area[] })
      .filter((m) => m.k === 'secure')
      .map((m) => m.p);
  /** How many pushes there were when the frame was navigated. */
  let navigatedAt = 0;

  const launchSource = (silent: boolean) =>
    `BugseeWebView.launch('app-token', ${JSON.stringify({
      transport: 'android',
      controlNonce: 'stale-control-nonce',
      captureNonce: 'stale-capture-nonce',
      captureNetwork: false,
      ...(silent ? { maskSilentFrames: true } : {}),
    })});`;

  /**
   * Open `body`. `early`: the full bundle runs at DOCUMENT START (what native does); else it is evaluated afterwards, into the already
   * running page (late launch / adoption). `frames`: native injects the frame script into child documents at their start.
   */
  async function boot(
    body: string,
    opts: { silent: boolean; early: boolean; frames: boolean },
  ): Promise<void> {
    page = await browser.newPage();
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    html = `${BODY_OPEN}${body}</body>`;
    await page.addInitScript({
      content: `if (window === window.top) {
  window.__posts = [];
  window.BugseeBridge = { post: function (s) { window.__posts.push(s); } };
  ${opts.early ? `${full.code}\n;${launchSource(opts.silent)}` : ''}
} else if (location.protocol !== 'about:' && ${opts.frames}) {
  ${frameCode.code}\n;BugseeWebViewFrame.launch();
}`,
    });
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    if (!opts.early) {
      await page.addScriptTag({ content: `${full.code}\n;${launchSource(opts.silent)}` });
    }
  }
  const addFrame = (url: string) =>
    page.evaluate(
      ([src, style]) => {
        const f = document.createElement('iframe');
        f.style.cssText = style as string;
        f.src = src as string;
        document.body.appendChild(f);
      },
      [url, STYLE] as const,
    );
  /** A same-origin frame the parent has attached to (its field is pushed), then navigated to `url`. */
  const attachedThenNavigated = async (
    url: string,
    old = `${BODY_OPEN}${FIELD(10, 10)}</body>`,
  ): Promise<void> => {
    await page.evaluate(
      ([style, content]) => {
        const f = document.createElement('iframe');
        f.id = 'child';
        f.style.cssText = style as string;
        document.body.appendChild(f);
        const d = f.contentDocument as Document;
        d.open();
        d.write(content as string);
        d.close();
      },
      [STYLE, old] as const,
    );
    // masked first: field-level from the attachment, or whole under maskSilentFrames (no attachment there)
    await expect.poll(pushed, { timeout: 10_000 }).toHaveLength(1);
    await page.waitForTimeout(300); // let the old document settle (its own load, a nested frame)
    navigatedAt = (await history()).length;
    await page.evaluate((src) => {
      (document.getElementById('child') as HTMLIFrameElement).src = src;
    }, url);
  };

  // A cross-origin document whose frame script reports: field-level from that report, while its load is held back.
  describe.each([false, true])('the frame script reports (maskSilentFrames=%s)', (silent) => {
    it('a script-added cross-origin iframe on a document-start page', async () => {
      await boot('', { silent, early: true, frames: true });
      await addFrame(`${otherOrigin}/slow`);
      await holds(FIELD_AT_30);
    }, 60_000);

    it('a script-added cross-origin iframe after a late launch', async () => {
      await boot('', { silent, early: false, frames: true });
      await addFrame(`${otherOrigin}/slow`);
      await holds(FIELD_AT_30);
    }, 60_000);

    it('a cross-origin iframe still pending at a late launch', async () => {
      await boot(`<iframe style="${STYLE}" src="${otherOrigin}/delayed"></iframe>`, {
        silent,
        early: false,
        frames: true,
      });
      await holds(FIELD_AT_30);
    }, 60_000);

    it('a same-origin frame, attached to, that navigates cross-origin', async () => {
      await boot('', { silent, early: true, frames: true });
      await attachedThenNavigated(`${otherOrigin}/slow`);
      // The old document showed a field, so the new one is masked whole until it has painted (#965). WebKit makes no paint entry in a
      // cross-origin frame, and this document never finishes loading: there it stays whole.
      await holds(engine.name === 'WebKit' ? WHOLE : FIELD_AT_30);
    }, 60_000);
  });

  // No script reports for the new document: the frame is masked whole, from the moment the attachment is stale.
  describe('no frame script in the new document (default mode)', () => {
    const opts = { silent: false, frames: false };

    it('a script-added cross-origin iframe on a document-start page', async () => {
      await boot('', { ...opts, early: true });
      await addFrame(`${otherOrigin}/slow`);
      await holds(WHOLE);
    }, 60_000);

    it('a script-added cross-origin iframe after a late launch', async () => {
      await boot('', { ...opts, early: false });
      await addFrame(`${otherOrigin}/slow`);
      await holds(WHOLE);
    }, 60_000);

    it('a cross-origin iframe still pending at a late launch', async () => {
      await boot(`<iframe style="${STYLE}" src="${otherOrigin}/delayed"></iframe>`, {
        ...opts,
        early: false,
      });
      await holds(WHOLE);
    }, 60_000);

    it('a same-origin frame, attached to, that navigates cross-origin', async () => {
      await boot('', { ...opts, early: true });
      await attachedThenNavigated(`${otherOrigin}/slow`);
      await holds(WHOLE);
    }, 60_000);
  });

  it('removing an attached frame never pushes a whole-page mask', async () => {
    await boot('', { silent: false, early: true, frames: false });
    await attachedThenNavigated('about:blank');
    await page.waitForTimeout(300);
    const before = await page.evaluate(
      () => (window as unknown as { __posts: string[] }).__posts.length,
    );
    await page.evaluate(() => document.getElementById('child')?.remove());
    // what native has is its pull's answer: a `secure` message is only the signal for one, and its payload may be a step behind (#962)
    await expect
      .poll(() => page.evaluate('window.__bugsee_bridge.snapshot()'), { timeout: 10_000 })
      .toBe('[]');
    await page.waitForTimeout(600); // a pull can read the removal before it is pushed: give that push time to land
    const after = await page.evaluate(
      (from) => (window as unknown as { __posts: string[] }).__posts.slice(from),
      before,
    );
    const areas = after
      .map((m) => JSON.parse(m) as { k: string; p: Area[] })
      .filter((m) => m.k === 'secure')
      .flatMap((m) => m.p);
    expect(areas.filter((a) => a.bottom - a.top > 1000)).toEqual([]);
  }, 60_000);

  // The document being left is still attached to while it unloads: nothing it posts then may lift the mask or bring its areas back. EVERY push
  // after the first whole-frame one is checked, not only the last.
  describe('the document being left feeds nothing', () => {
    const OLD = {
      'a plain form': `${BODY_OPEN}${FIELD(10, 10)}</body>`,
      'a form with a nested iframe': `${BODY_OPEN}${FIELD(10, 10)}<iframe style="position:absolute;left:0;top:100px;width:50px;height:50px;border:0"></iframe></body>`,
      'a page that removes its form on pagehide': `${BODY_OPEN}${FIELD(10, 10)}<script>addEventListener('pagehide',function(){document.querySelector('input').remove()})</script></body>`,
    };
    for (const [name, old] of Object.entries(OLD)) {
      for (const [where, url] of [
        ['cross-origin', () => `${otherOrigin}/slow`],
        ['same-origin', () => `${origin}/slow`],
      ] as const) {
        it(`${name}, navigating ${where}`, async () => {
          await boot('', { silent: false, early: true, frames: false });
          await attachedThenNavigated(url(), old);
          // cross-origin: nobody reports, whole for good. same-origin: the new document is attached to (its field), or still whole
          const masked = (areas: Area[]) =>
            areas.length === 1 &&
            ((areas[0]?.type === 'hidden' && areas[0].top === 80) ||
              (where === 'same-origin' && areas[0]?.type === 'text' && areas[0].top === 110));
          await expect
            .poll(async () => masked((await pushed()) ?? []), { timeout: 10_000 })
            .toBe(true);
          await page.waitForTimeout(1000);
          const all = (await history()).slice(navigatedAt);
          const from = all.findIndex((areas) => areas.some((a) => a.type === 'hidden'));
          expect(from).toBeGreaterThanOrEqual(0); // the leaving document was masked whole
          for (const areas of all.slice(from)) {
            // never nothing, never the old field (top 90)
            expect(areas.some((a) => a.type === 'hidden' || a.top === 110)).toBe(true);
            expect(areas.some((a) => a.top === 90)).toBe(false);
          }
        }, 60_000);
      }
    }
  });

  // maskSilentFrames: an attachment is no report.
  describe('maskSilentFrames: a same-origin frame loaded before a late launch', () => {
    const loaded = async (content: string): Promise<void> => {
      await boot(`<iframe style="${STYLE}" srcdoc="${content.replace(/"/g, '&quot;')}"></iframe>`, {
        silent: true,
        early: false,
        frames: false,
      });
    };

    it('with its password in a CLOSED shadow root is masked whole', async () => {
      await loaded(
        `${BODY_OPEN}<div id="h"></div><script>var r=document.getElementById('h').attachShadow({mode:'closed'});r.innerHTML=${JSON.stringify(FIELD(10, 10))};</script></body>`,
      );
      await holds(WHOLE);
    }, 60_000);

    it('with a password already switched to type=text is masked whole', async () => {
      await loaded(`${BODY_OPEN}${FIELD(10, 10, 'text')}</body>`);
      await holds(WHOLE);
    }, 60_000);
  });
});
