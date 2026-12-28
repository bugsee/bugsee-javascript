// REAL-BROWSER e2e for the obscuring source's observation root (#829): the SHIPPED full bundle in a real page in headless Chromium,
// Firefox and WebKit. The source used to observe `document.body` only, so a secure field or a frame added under <html>, or into a
// body replaced after start, was not reported when it was added. What is asserted here is what the page POSTS to native (the `secure`
// envelopes), never `snapshot()` alone: a snapshot reads the DOM on demand and would pass either way. The fields are absolutely
// positioned so they change no layout box of <html>/<body>: the ResizeObserver backstop cannot mask a missed mutation.
import { mkdtempSync, rmSync } from 'node:fs';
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

const CONTROL_NONCE = 'root-control-nonce';
const CAPTURE_NONCE = 'root-capture-nonce';

const PAGE = '<!doctype html><html><head></head><body style="margin:0"></body></html>';
const FIELD_STYLE =
  'position:absolute;box-sizing:border-box;border:0;padding:0;width:100px;height:30px';

interface Area {
  type: string;
  top: number;
  left: number;
  bottom: number;
  right: number;
}

describe.each(ENGINES)('obscuring observation root - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let frame: Shipped;
  let browser: Browser;
  let page: Page;

  /** Every secure-area set the page has POSTED, oldest first. */
  const posted = async (): Promise<Area[][]> =>
    page.evaluate(() =>
      (window as unknown as { capturedPosts: string[] }).capturedPosts
        .map((s) => JSON.parse(s) as { k: string; p?: Area[] })
        .filter((m) => m.k === 'secure')
        .map((m) => m.p ?? []),
    );
  const lastPosted = async (): Promise<Area[]> => (await posted()).at(-1) ?? [];
  const at = (top: number, left: number): Area =>
    ({ type: 'text', top, left, bottom: top + 30, right: left + 100 }) as Area;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-obscuring-root-'));
    full = await buildShipped(outDir);
    frame = await buildShipped(outDir, FRAME_NAME);
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  async function boot(): Promise<void> {
    page = await browser.newPage();
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await page.goto('about:blank');
    await page.setContent(PAGE);
    await page.evaluate(NATIVE_PULLS);
    await page.evaluate(() => {
      const w = window as unknown as {
        capturedPosts: string[];
        BugseeBridge: { post(s: string): void };
      };
      w.capturedPosts = [];
      w.BugseeBridge = { post: (s) => w.capturedPosts.push(s) };
    });
    await page.addScriptTag({ content: full.code });
    await page.evaluate(
      ([control, capture]) => {
        (
          window as unknown as {
            BugseeWebView: { launch(token: string, options: Record<string, unknown>): unknown };
          }
        ).BugseeWebView.launch('app-token', {
          transport: 'android',
          controlNonce: control,
          captureNonce: capture,
          captureNetwork: false,
        });
      },
      [CONTROL_NONCE, CAPTURE_NONCE],
    );
    // started and settled: nothing secure yet, and a quiet moment so a late startup post cannot be mistaken for ours
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(await lastPosted()).toEqual([]);
  }

  it('posts a password field appended directly to <html>', async () => {
    await boot();
    try {
      await page.evaluate((style) => {
        const input = document.createElement('input');
        input.type = 'password';
        input.setAttribute('style', `${style};top:200px;left:30px`);
        document.documentElement.appendChild(input);
      }, FIELD_STYLE);
      await expect.poll(lastPosted, { timeout: 15_000 }).toContainEqual(at(200, 30));
    } finally {
      await page.close();
    }
  }, 60_000);

  it('posts a sensitive field after the body was replaced, and one added to the new body later', async () => {
    await boot();
    try {
      await page.evaluate(() => {
        const next = document.createElement('body');
        next.setAttribute('style', 'margin:0');
        document.documentElement.replaceChild(next, document.body);
      });
      await page.evaluate((style) => {
        const input = document.createElement('input');
        input.type = 'password';
        input.setAttribute('style', `${style};top:60px;left:10px`);
        document.body.appendChild(input);
      }, FIELD_STYLE);
      await expect.poll(lastPosted, { timeout: 15_000 }).toContainEqual(at(60, 10));
      // and a `document.body = ...` assignment, the other way a page swaps it
      await page.evaluate((style) => {
        const next = document.createElement('body');
        next.setAttribute('style', 'margin:0');
        const input = document.createElement('input');
        input.type = 'password';
        input.setAttribute('style', `${style};top:120px;left:40px`);
        next.appendChild(input);
        document.body = next;
      }, FIELD_STYLE);
      await expect.poll(lastPosted, { timeout: 15_000 }).toContainEqual(at(120, 40));
    } finally {
      await page.close();
    }
  }, 60_000);

  // #848: a <head>-only batch rides the coalescing sampler instead of a scan per microtask. It must still be POSTED: a stylesheet added to
  // <head> moves an absolutely positioned secure field (no body mutation, no <html>/<body> size change), and the new rect reaches native.
  it('posts the new rect of a field moved by a stylesheet added to <head> (coalesced, never dropped)', async () => {
    await boot();
    try {
      await page.evaluate((style) => {
        const input = document.createElement('input');
        input.type = 'password';
        input.id = 'pw';
        input.setAttribute('style', `${style};top:40px;left:20px`);
        document.body.appendChild(input);
      }, FIELD_STYLE);
      await expect.poll(lastPosted, { timeout: 15_000 }).toContainEqual(at(40, 20));
      await page.evaluate(() => {
        const css = document.createElement('style');
        css.textContent = '#pw{top:150px !important}';
        document.head.appendChild(css);
      });
      await expect.poll(lastPosted, { timeout: 15_000 }).toContainEqual(at(150, 20));
    } finally {
      await page.close();
    }
  }, 60_000);

  // A replaced <html> element (the document's root swapped): a field inside the new one is posted, and one added to its body later. This
  // is the MutationObserver path across a root replacement; the ResizeObserver following the new <html> (#848 item 3) is pinned in jsdom
  // (`obscuring-source.followups.dom.test.ts`), as a layout-only size change of the new root cannot be driven reliably across engines.
  it('posts a field after the whole <html> element was replaced', async () => {
    await boot();
    try {
      await page.evaluate((style) => {
        const html = document.createElement('html');
        const body = document.createElement('body');
        body.setAttribute('style', 'margin:0');
        const input = document.createElement('input');
        input.type = 'password';
        input.setAttribute('style', `${style};top:70px;left:15px`);
        body.appendChild(input);
        html.appendChild(document.createElement('head'));
        html.appendChild(body);
        document.replaceChild(html, document.documentElement);
      }, FIELD_STYLE);
      await expect.poll(lastPosted, { timeout: 15_000 }).toContainEqual(at(70, 15));
      await page.evaluate((style) => {
        const input = document.createElement('input');
        input.type = 'password';
        input.setAttribute('style', `${style};top:130px;left:25px`);
        document.body.appendChild(input);
      }, FIELD_STYLE);
      await expect.poll(lastPosted, { timeout: 15_000 }).toContainEqual(at(130, 25));
    } finally {
      await page.close();
    }
  }, 60_000);

  // End-to-end composition through a frame element living under <html>. The frame's `load` also recomputes, so this alone does not
  // pin the observation root: that is the unit test that a mutation outside the body notifies `onDomChange` (the cache invalidation).
  it('composes a same-origin iframe appended to <html> that holds a password field', async () => {
    await boot();
    try {
      await page.evaluate(() => {
        const f = document.createElement('iframe');
        f.id = 'child';
        f.setAttribute(
          'style',
          'position:absolute;left:50px;top:80px;width:300px;height:300px;border:0',
        );
        f.srcdoc =
          "<!doctype html><body style='margin:0'><input id='pw' type='password' style='position:absolute;left:10px;top:10px;width:100px;height:30px;box-sizing:border-box;border:0;padding:0'></body>";
        document.documentElement.appendChild(f);
      });
      await page.waitForFunction(() => {
        const f = document.getElementById('child') as HTMLIFrameElement | null;
        return f?.contentDocument?.getElementById('pw') != null;
      });
      const child = (await (await page.$('#child'))?.contentFrame()) ?? null;
      expect(child).not.toBeNull();
      // the child replaces its own `parent`, so the top frame admits it only as the window a FRAME ELEMENT holds
      await child?.evaluate(() => {
        const real = window.parent;
        Object.defineProperty(window, 'parent', {
          configurable: true,
          value: { postMessage: (m: unknown, target: string) => real.postMessage(m, target) },
        });
      });
      await child?.addScriptTag({ content: frame.code });
      await child?.evaluate(() =>
        (
          window as unknown as { BugseeWebViewFrame: { launch(): unknown } }
        ).BugseeWebViewFrame.launch(),
      );
      await expect.poll(lastPosted, { timeout: 15_000 }).toContainEqual(at(90, 60));
    } finally {
      await page.close();
    }
  }, 60_000);
});
