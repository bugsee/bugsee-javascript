// REAL-BROWSER e2e: a page that rewrites its document (`document.open()` / `document.write()` / `document.close()`).
//
// The HTML spec erases EVERY event listener on the document, its nodes AND the window when that happens, so a bundle that put its
// listeners there loses focus/keyboard hiding, input capture and error detection while its observers and wrapped fetch live on. WebKit (iOS)
// and Android WebView also RE-RUN the document-start user script after the rewrite, in the SAME window, with the same nonces. Both cases are
// covered, top frame and a same-origin srcdoc frame, in Chromium and WebKit:
//   - "rewrite": only the page rewrites (what Chromium does by itself);
//   - "rewrite + re-run": the document-start scripts are evaluated again after the write (what WebKit and Android do).
// Asserted on what the page POSTS to native, never on snapshot() alone: after the rewrite a new password field is masked AND focusing it marks
// the area `focused` (the keyboard is hidden in the recording), an uncaught error is still detected, a click is still captured as input, and in a
// sub-frame ONE fetch is reported ONCE (a second frame copy would wrap fetch twice and report it under two frame ids).
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, type BrowserContext, chromium, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;
const MODES = [
  { name: 'rewrite', rerun: false },
  { name: 'rewrite + re-run', rerun: true },
] as const;

const CONTROL = 'rewrite-control';
const CAPTURE = 'rewrite-capture';
const FIELD = (id: string, top: number) =>
  `<input id="${id}" type="password" style="position:absolute;top:${top}px;left:20px;width:120px;height:24px">`;

interface Posted {
  k: string;
  t?: string;
  f?: string;
  p?: unknown;
}

let server: Server;
let origin = '';
let full: Shipped;
let frame: Shipped;
let outDir = '';
let browser: Browser;

describe.each(ENGINES)('document rewrite - real $name', (engine) => {
  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-rewrite-'));
    full = await buildShipped(outDir);
    frame = await buildShipped(outDir, FRAME_NAME);
    server = createServer((req, res) => {
      if ((req.url ?? '').startsWith('/api/')) {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      } else {
        res
          .writeHead(200, { 'content-type': 'text/html' })
          .end('<!doctype html><html><body></body></html>');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    server?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  const FRAME_LAUNCH = `try{BugseeWebViewFrame.launch({capture:{transport:'android'}});}catch(e){}`;
  const SINK_SHIM = `try{Object.defineProperty(window,'BugseeFrame',{value:{postMessage:(s)=>window.__sink(String(s))},configurable:false});}catch(e){}`;

  async function boot(): Promise<{
    page: Page;
    context: BrowserContext;
    top: Posted[];
    frames: Posted[];
  }> {
    const context = await browser.newContext();
    const top: Posted[] = [];
    const frames: Posted[] = [];
    await context.exposeBinding('__top', (_s, raw: string) => {
      top.push(JSON.parse(raw) as Posted);
    });
    await context.exposeBinding('__sink', (_s, raw: string) => {
      frames.push(JSON.parse(raw) as Posted);
    });
    // the frame script goes into EVERY frame at document start, as a native host injects it (it is inert in the top frame)
    await context.addInitScript(`${SINK_SHIM}\n${frame.code}\n;${FRAME_LAUNCH}`);
    const page = await context.newPage();
    await page.goto(`${origin}/`);
    await page.evaluate(
      ([control, capture, code]) => {
        const w = window as unknown as {
          BugseeBridge: { post(s: string): void };
          __top(s: string): void;
          BugseeWebView: { launch(t: string, o: Record<string, unknown>): unknown };
        };
        w.BugseeBridge = { post: (s) => w.__top(s) };
        const el = document.createElement('script');
        el.textContent = code;
        document.head.appendChild(el);
        w.BugseeWebView.launch('app-token', {
          transport: 'android',
          controlNonce: control,
          captureNonce: capture,
          captureNetwork: false,
        });
      },
      [CONTROL, CAPTURE, full.code] as [string, string, string],
    );
    await page.waitForTimeout(500);
    return { page, context, top, frames };
  }

  const secureSets = (top: Posted[]): Array<Array<{ top: number; focused?: true }>> =>
    top
      .filter((m) => m.k === 'secure')
      .map((m) => (m.p ?? []) as Array<{ top: number; focused?: true }>);

  for (const mode of MODES) {
    it(`top frame, ${mode.name}: masking, keyboard hiding (focused), error detection and input capture keep working`, async () => {
      const { page, context, top } = await boot();
      try {
        await page.evaluate(
          (field) => {
            document.open();
            document.write(`<!doctype html><html><head></head><body>${field}</body></html>`);
            document.close();
          },
          FIELD('fresh', 40),
        );
        if (mode.rerun) {
          // the document-start scripts again, as WebKit and Android do after a rewrite: the same nonces, the same window
          await page.evaluate(
            ([control, capture, code]) => {
              const w = window as unknown as {
                BugseeWebView: { launch(t: string, o: Record<string, unknown>): unknown };
              };
              const el = document.createElement('script');
              el.textContent = code;
              document.head.appendChild(el);
              w.BugseeWebView.launch('app-token', {
                transport: 'android',
                controlNonce: control,
                captureNonce: capture,
                captureNetwork: false,
              });
            },
            [CONTROL, CAPTURE, full.code] as [string, string, string],
          );
        }
        await page.waitForTimeout(400);
        expect(top.filter((m) => m.k === 'hello')).toHaveLength(1); // one session, never a second hello
        // the new field is masked
        await expect
          .poll(
            () =>
              secureSets(top)
                .at(-1)
                ?.map((a) => a.top),
            { timeout: 15_000 },
          )
          .toEqual([40]);
        // focusing it: the area is marked focused (the soft keyboard is hidden in the recording)
        await page.focus('#fresh');
        await expect
          .poll(() => secureSets(top).at(-1)?.[0]?.focused, { timeout: 15_000 })
          .toBe(true);
        // an uncaught error after the rewrite is still detected
        await page.evaluate(() => {
          setTimeout(() => {
            throw new Error('after-rewrite-boom');
          }, 0);
        });
        await expect
          .poll(() => top.some((m) => JSON.stringify(m).includes('after-rewrite-boom')), {
            timeout: 15_000,
          })
          .toBe(true);
        // a click after the rewrite is still captured as input
        const before = top.filter((m) => m.k === 'entry' && m.t === 'input').length;
        await page.mouse.click(60, 52);
        await expect
          .poll(() => top.filter((m) => m.k === 'entry' && m.t === 'input').length, {
            timeout: 15_000,
          })
          .toBeGreaterThan(before);
      } finally {
        await context.close();
      }
    }, 90_000);

    // #884: after the SECOND rewrite a plain text field written next to the password was masked as secure (the swap latch took the new
    // document's inputs for the replacement of the old password, because they were added to the same Document node it was removed from).
    it(`top frame, ${mode.name}: 20 rewrites of a page with a password and a plain text field leave the text field unmasked once the swap latch has expired (#884)`, async () => {
      const { page, context, top } = await boot();
      const PAGE = `<!doctype html><html><head></head><body><input id="p" type="password" style="position:absolute;top:240px;left:20px;width:120px;height:24px"><input id="t" type="text" style="position:absolute;top:320px;left:20px;width:120px;height:24px"></body></html>`;
      try {
        for (let i = 0; i < 20; i += 1) {
          await page.evaluate((html) => {
            document.open();
            document.write(html);
            document.close();
          }, PAGE);
          if (mode.rerun) {
            await page.evaluate(
              ([control, capture, code]) => {
                const w = window as unknown as {
                  BugseeWebView: { launch(t: string, o: Record<string, unknown>): unknown };
                };
                const el = document.createElement('script');
                el.textContent = code;
                document.head.appendChild(el);
                w.BugseeWebView.launch('app-token', {
                  transport: 'android',
                  controlNonce: control,
                  captureNonce: capture,
                  captureNetwork: false,
                });
              },
              [CONTROL, CAPTURE, full.code] as [string, string, string],
            );
          }
          await page.waitForTimeout(60);
        }
        // right after a rewrite the field may be masked (the timed latch, fail closed); it must not stay so, at any rewrite count
        await page.focus('#t');
        await page.waitForTimeout(3500); // past the 2 s lease
        const snapshot = await page.evaluate(() =>
          (
            window as unknown as { __bugsee_bridge: { snapshot(): string } }
          ).__bugsee_bridge.snapshot(),
        );
        expect((JSON.parse(snapshot) as Array<{ top: number }>).map((a) => a.top)).toEqual([240]);
        // and the last set the page posted is the password only, the focused text field not in it
        const last = secureSets(top).at(-1) ?? [];
        expect(last.map((a) => a.top)).toEqual([240]);
        expect(last.some((a) => a.focused === true)).toBe(false);
      } finally {
        await context.close();
      }
    }, 120_000);

    // Round 3 of #884: a signup form (password + confirm) re-rendered whole twice after the user revealed the password. Whatever the gap
    // between the renders, the field that shows the secret must stay masked (main kept it masked for good; the fix must never release it).
    for (const gap of [400, 1300, 1800, 2500]) {
      it(`top frame, ${mode.name}: a signup form re-rendered twice ${gap} ms apart keeps the revealed password masked (#884)`, async () => {
        const { page, context } = await boot();
        try {
          const area = (id: string, top: number, type: string, value: string) =>
            `<input id="${id}" type="${type}" value="${value}" style="position:absolute;top:${top}px;left:20px;width:120px;height:24px">`;
          await page.evaluate(() => {
            document.body.innerHTML =
              '<div id="app"><form><input id="pw" type="password" style="position:absolute;top:240px;left:20px;width:120px;height:24px"><input id="cf" type="password" style="position:absolute;top:300px;left:20px;width:120px;height:24px"></form></div>';
            (document.getElementById('pw') as HTMLInputElement).value = 'hunter2';
          });
          await page.waitForTimeout(300);
          // first re-render: the revealed field is a new, keyless text input; its value is written a task later
          await page.evaluate(
            ([revealed, confirm]) => {
              (document.getElementById('app') as HTMLElement).innerHTML =
                `<form>${revealed}${confirm}</form>`;
              setTimeout(() => {
                (document.querySelector('form input[type=text]') as HTMLInputElement).value =
                  'hunter2';
              }, 20);
            },
            [
              '<input type="text" style="position:absolute;top:240px;left:20px;width:120px;height:24px">',
              area('cf', 300, 'password', ''),
            ] as [string, string],
          );
          await page.waitForTimeout(gap);
          // second re-render: the new revealed input carries the value in its markup
          await page.evaluate(
            ([revealed, confirm]) => {
              (document.getElementById('app') as HTMLElement).innerHTML =
                `<form>${revealed}${confirm}</form>`;
            },
            [
              area('r2', 240, 'text', 'hunter2').replace(' id="r2"', ''),
              area('cf', 300, 'password', ''),
            ] as [string, string],
          );
          await page.waitForTimeout(3500); // past the lease
          const snapshot = await page.evaluate(() =>
            (
              window as unknown as { __bugsee_bridge: { snapshot(): string } }
            ).__bugsee_bridge.snapshot(),
          );
          const tops = (JSON.parse(snapshot) as Array<{ top: number }>).map((a) => a.top);
          expect(tops).toContain(240); // the revealed password is still masked
        } finally {
          await context.close();
        }
      }, 60_000);
    }

    it(`srcdoc frame, ${mode.name}: one fetch is reported once under one frame id, and the new field is masked and focus-marked in the top`, async () => {
      const { page, context, top, frames } = await boot();
      try {
        await page.evaluate(
          ([base]) => {
            document.body.insertAdjacentHTML(
              'beforeend',
              `<iframe id="kid" srcdoc="<!doctype html><body></body>" style="position:absolute;top:100px;left:0;width:300px;height:200px;border:0"></iframe>`,
            );
            void base;
          },
          [origin],
        );
        const kid = page.frameLocator('#kid');
        await page.waitForFunction(
          () =>
            (document.getElementById('kid') as HTMLIFrameElement | null)?.contentDocument
              ?.readyState === 'complete',
        );
        await page.waitForTimeout(500);
        const handle = await page.$('#kid');
        const child = await handle?.contentFrame();
        if (child === null || child === undefined) throw new Error('no child frame');
        await child.evaluate(
          ([field, base]) => {
            document.open();
            document.write(
              `<!doctype html><html><head></head><body>${field}<script>fetch('${base}/api/after-rewrite').catch(()=>{})</script></body></html>`,
            );
            document.close();
          },
          [FIELD('kidpw', 10), origin],
        );
        if (mode.rerun) {
          await child.evaluate(
            ([code, launch]) => {
              const el = document.createElement('script');
              el.textContent = `${code}\n;${launch}`;
              document.head.appendChild(el);
            },
            [`${SINK_SHIM}\n${frame.code}`, FRAME_LAUNCH] as [string, string],
          );
          await child.evaluate(
            (base) => fetch(`${base}/api/after-rerun`).catch(() => undefined),
            origin,
          );
        }
        await page.waitForTimeout(800);
        const reported = (needle: string): Posted[] =>
          frames.filter((m) => JSON.stringify(m).includes(needle));
        const target = mode.rerun ? 'after-rerun' : 'after-rewrite';
        await expect.poll(() => reported(target).length, { timeout: 15_000 }).toBeGreaterThan(0);
        // ONE fetch is reported under ONE frame id (a second copy of the script would wrap fetch twice)
        const rows = reported(target).filter((m) => m.k === 'frame');
        const ids = new Set(rows.map((m) => m.f));
        expect(ids.size).toBe(1);
        // and wrapped once: one `before` row for the one request (two wraps would report it twice)
        const started = rows.filter((m) => JSON.stringify(m).includes('"type":"before"'));
        expect(started).toHaveLength(1);
        // the field the frame wrote is masked (composed into the top's `secure`) and focusing it marks it focused
        await expect
          .poll(() => secureSets(top).at(-1)?.length, { timeout: 15_000 })
          .toBeGreaterThan(0);
        await child.focus('#kidpw');
        await expect
          .poll(
            () =>
              secureSets(top)
                .at(-1)
                ?.some((a) => a.focused === true),
            { timeout: 15_000 },
          )
          .toBe(true);
        void kid;
      } finally {
        await context.close();
      }
    }, 90_000);
  }
});
