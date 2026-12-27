// REAL-BROWSER masking e2e for the replay recorder (issue #120, and the blocked-iframe leak of issue #118).
//
// The unit/integration suites run on jsdom or on config. Only a real Chromium + the real rrweb bundle can show
// what actually lands in the events, so this drives the page the way a user's app does, collects EVERY event
// the recorder emits, and searches them for unique secrets. Each scenario also asserts a CONTROL that must be
// present (a `.bugsee-unmask` text), so a harness that sees nothing cannot pass vacuously, and one scenario
// runs with the masking switched off to prove the harness can fail.
//
// Two modes: `raw` calls rrweb's `record()` directly (the recorder's own guarantee) and `provider` goes through
// the SDK's replay capture provider, which adds the blocked-iframe guard. A recorder regression is therefore
// visible in `raw`, and `provider` shows what still reaches the bundle.
//
// HEADLESS ONLY: the browser is launched with `headless: true` explicitly (no window, no focus stealing). Do not
// change that: the harness never needs a visible browser.
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const scenarioPath = fileURLToPath(new URL('../app/replay-masking-scenario.ts', import.meta.url));

// Test a CANDIDATE rrweb record bundle (e.g. a previous pin) without touching the install:
// `E2E_RRWEB_RECORD_BUNDLE=/path/to/record.js pnpm test:e2e replay-masking`.
const recordBundleOverride = process.env.E2E_RRWEB_RECORD_BUNDLE;

async function bundleScenario(): Promise<string> {
  const result = await build({
    ...(recordBundleOverride ? { alias: { '@bugsee/rrweb-record': recordBundleOverride } } : {}),
    entryPoints: [scenarioPath],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome110',
    write: false,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const out = result.outputFiles[0];
  if (out === undefined) throw new Error('esbuild produced no output');
  return out.text;
}

const frame = (n: number, extra = '') =>
  `<!doctype html><html><head><title>FRAME${n}_SECRET_DOC_TITLE</title></head><body>
<p id="ft">FRAME${n}_SECRET_TEXT</p>
<p class="bugsee-unmask" id="fc">CONTROL_FRAME${n}</p>
<input id="fi" type="text" placeholder="FRAME${n}_SECRET_PH" title="FRAME${n}_SECRET_TITLE">${extra}
</body></html>`;

// Markup of the SECOND frame document (the one an iframe is re-observed with): a blocked element and two images
// (plain: blocked by blockAllMedia; `.bugsee-show`: unblocked), so the block rules are checked on its SNAPSHOT too.
const GIF_C = 'R0lGODlhAQABAAAAAC0=';
const GIF_D = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAB=';
const F2_EXTRA = `<div class="cb">FRAME2_SECRET_BLOCKED</div><img src="data:image/gif;base64,${GIF_C}"><img class="bugsee-show" src="data:image/gif;base64,${GIF_D}">`;

const INDEX = `<!doctype html><html><head><title>replay masking e2e</title></head><body>
<p class="bugsee-unmask" id="topc">TOP_CONTROL</p>
<p id="tops">TOP_SECRET_TEXT</p>
<input id="topi" type="text" value="">
<div id="mount"></div>
<script src="/scenario.js"></script></body></html>`;

const pendingCss: ServerResponse[] = [];
const cssWaiters: Array<() => void> = [];

/** Answer the stylesheet request that is being held, waiting for it to arrive first (no fixed delay). */
async function releaseCss(): Promise<void> {
  if (pendingCss.length === 0) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('the stylesheet was never requested')),
        10_000,
      );
      cssWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  for (const res of pendingCss.splice(0)) {
    res.writeHead(200, { 'content-type': 'text/css' });
    res.end('p::after{content:"LINK_SECRET_CSS"}');
  }
}

async function startPageServer(
  script: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url.startsWith('/scenario.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(script);
      return;
    }
    if (url.startsWith('/slow.css')) {
      // held until the test releases it, so it finishes loading exactly when the test wants
      pendingCss.push(res);
      for (const waiter of cssWaiters.splice(0)) waiter();
      return;
    }
    const m = /^\/f(\d)\.html/.exec(url);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(m ? frame(Number(m[1]), m[1] === '2' ? F2_EXTRA : '') : INDEX);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

type Mode = 'raw' | 'provider';

type Rm = {
  events: unknown[];
  errors: string[];
  start(mode: Mode, options: Record<string, unknown>): void;
  stop(): void;
  startBlackout(): void;
  stopBlackout(): void;
  snapshot(): void;
};

describe('replay masking — REAL Chromium + REAL rrweb bundle', () => {
  let browser: Browser;
  let server: { url: string; close: () => Promise<void> };
  let page: Page;

  beforeAll(async () => {
    const script = await bundleScenario();
    server = await startPageServer(script);
    // HEADLESS ONLY (see the header): never a visible window.
    browser = await chromium.launch({ headless: true });
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  const settle = (ms = 250) => page.waitForTimeout(ms);

  async function open(): Promise<void> {
    page = await browser.newPage();
    await page.goto(server.url);
  }

  /** Mount iframes (`<iframe id=fN src=/fN.html attrs>`) and wait until each document has loaded. */
  async function mountFrames(
    ...frames: Array<{ id: string; n: number; attrs?: string }>
  ): Promise<void> {
    await page.evaluate(async (specs) => {
      const mount = document.getElementById('mount') as HTMLElement;
      const loaded: Array<Promise<void>> = [];
      for (const s of specs) {
        mount.insertAdjacentHTML(
          'beforeend',
          `<iframe id="${s.id}" src="/f${s.n}.html" ${s.attrs ?? ''}></iframe>`,
        );
        const f = document.getElementById(s.id) as HTMLIFrameElement;
        loaded.push(
          new Promise((resolve) => f.addEventListener('load', () => resolve(), { once: true })),
        );
      }
      await Promise.all(loaded);
    }, frames);
  }

  const start = (mode: Mode, options: Record<string, unknown> = {}) =>
    page.evaluate(
      ([m, o]) =>
        (window as unknown as { __rm: Rm }).__rm.start(m as Mode, o as Record<string, unknown>),
      [mode, options] as const,
    );

  const dump = async (): Promise<string> =>
    JSON.stringify(await page.evaluate(() => (window as unknown as { __rm: Rm }).__rm.events));

  const SECRETS = [
    'FRAME1_SECRET',
    'FRAME2_SECRET',
    'FRAME3_SECRET',
    'IFB_SECRET',
    'TOP_SECRET',
    'SHADOW_SECRET',
    'TYPED_SECRET',
    'LINK_SECRET',
    'STYLE_SECRET',
    'LATE_SECRET',
  ];

  const leaks = (events: string): string[] => SECRETS.filter((s) => events.includes(s));

  /** A secret edit, typed value, added element and attribute inside the frame `id`. */
  const pokeFrame = (id: string, tag: string) =>
    page.evaluate(
      ([frameId, t]) => {
        const f = document.getElementById(frameId as string) as HTMLIFrameElement;
        const d = f.contentDocument as Document;
        const ft = d.getElementById('ft');
        if (ft) ft.textContent = `IFB_SECRET_EDIT_${t}`;
        const fi = d.getElementById('fi') as HTMLInputElement | null;
        if (fi) {
          fi.value = `TYPED_SECRET_${t}`;
          fi.dispatchEvent(new Event('input', { bubbles: true }));
          fi.setAttribute('placeholder', `IFB_SECRET_PH_${t}`);
        }
        const p = d.createElement('p');
        p.textContent = `IFB_SECRET_ADDED_${t}`;
        d.body.appendChild(p);
        d.dispatchEvent(new Event('scroll'));
      },
      [id, tag] as const,
    );

  const navigate = (id: string, n: number) =>
    page.evaluate(
      ([frameId, num]) =>
        new Promise<void>((resolve) => {
          const f = document.getElementById(frameId as string) as HTMLIFrameElement;
          f.addEventListener('load', () => resolve(), { once: true });
          f.src = `/f${num}.html`;
        }),
      [id, n] as const,
    );

  for (const mode of ['raw', 'provider'] as const) {
    describe(`mode: ${mode}`, () => {
      // The default options of the product: iframes blocked by the media selector.
      it('a default-blocked iframe contributes nothing: structure, text, placeholder, title, edits, navigation, re-add', async () => {
        await open();
        await mountFrames({ id: 'a', n: 1 });
        await start(mode);
        await settle();
        await pokeFrame('a', 'ONE');
        await navigate('a', 2);
        await settle();
        await pokeFrame('a', 'TWO');
        await page.evaluate(() => {
          const f = document.getElementById('a') as HTMLElement;
          const parent = f.parentElement as HTMLElement;
          f.remove();
          parent.appendChild(f);
        });
        await settle(400);
        await pokeFrame('a', 'THREE');
        await settle();
        const events = await dump();
        expect(events).toContain('TOP_CONTROL'); // harness sees the page
        expect(events).not.toContain('CONTROL_FRAME'); // a `.bugsee-unmask` text inside the blocked iframe
        expect(leaks(events)).toEqual([]);
        await page.close();
      });

      it('an explicit .bugsee-block iframe with maskAllText:false contributes nothing', async () => {
        await open();
        await mountFrames({ id: 'a', n: 1, attrs: 'class="bugsee-block"' });
        await start(mode, { maskAllText: false });
        await settle();
        await pokeFrame('a', 'ONE');
        await navigate('a', 2);
        await settle();
        await pokeFrame('a', 'TWO');
        await settle();
        const events = await dump();
        expect(events).toContain('TOP_SECRET_TEXT'); // maskAllText:false: the page text IS recorded (control)
        expect(events).not.toContain('CONTROL_FRAME');
        expect(leaks(events).filter((s) => s !== 'TOP_SECRET')).toEqual([]);
        await page.close();
      });

      it('maskAllText:false + blockAllMedia default: a blocked iframe still contributes nothing', async () => {
        await open();
        await mountFrames({ id: 'a', n: 1 });
        await start(mode, { maskAllText: false });
        await settle();
        await pokeFrame('a', 'ONE');
        await settle();
        const events = await dump();
        expect(events).toContain('TOP_SECRET_TEXT');
        expect(events).not.toContain('CONTROL_FRAME');
        expect(leaks(events).filter((s) => s !== 'TOP_SECRET')).toEqual([]);
        await page.close();
      });

      it('an explicitly unblocked iframe is recorded, and still masked by the rules', async () => {
        await open();
        await mountFrames({ id: 'a', n: 1, attrs: 'class="bugsee-show"' }, { id: 'b', n: 3 });
        await start(mode);
        await settle(400);
        await pokeFrame('a', 'ONE');
        await settle();
        const events = await dump();
        expect(events).toContain('CONTROL_FRAME1'); // the unblocked iframe's `.bugsee-unmask` text IS recorded
        expect(events).not.toContain('CONTROL_FRAME3'); // the default-blocked neighbour is not
        expect(leaks(events)).toEqual([]); // everything else in the unblocked one is masked
        await page.close();
      });

      it('a contextual unblockSelector keeps the iframe recorded, with no guard violation (#123)', async () => {
        await open();
        await mountFrames({ id: 'a', n: 1 }, { id: 'b', n: 3 });
        await start(mode, { unblockSelector: '#mount > iframe#a' }); // matches only the first frame
        await settle(400);
        await pokeFrame('a', 'CTX');
        await settle();
        const events = await dump();
        expect(events).toContain('CONTROL_FRAME1'); // the iframe's document IS recorded
        expect(events).not.toContain('CONTROL_FRAME3'); // the non-matching neighbour stays blocked
        expect(leaks(events)).toEqual([]); // and still masked by the rules
        const errors = await page.evaluate(() => (window as unknown as { __rm: Rm }).__rm.errors);
        expect(errors).toEqual([]);
        await page.close();
      });

      it('shadow DOM: host removed and re-added, nested roots, host moved, shadow attached while detached', async () => {
        await open();
        await page.evaluate(() => {
          const mount = document.getElementById('mount') as HTMLElement;
          const host = document.createElement('div');
          host.id = 'h1';
          host.attachShadow({ mode: 'open' }).innerHTML =
            '<p>SHADOW_SECRET_ONE</p><p class="bugsee-unmask">CONTROL_SHADOW</p><input type="text">';
          mount.appendChild(host);
        });
        await start(mode);
        await settle();
        await page.evaluate(() => {
          const mount = document.getElementById('mount') as HTMLElement;
          const host = document.getElementById('h1') as HTMLElement;
          const root = host.shadowRoot as ShadowRoot;
          // removed and re-added
          host.remove();
          mount.appendChild(host);
          // changes after the re-add
          const p = document.createElement('p');
          p.textContent = 'SHADOW_SECRET_TWO';
          root.appendChild(p);
          const input = root.querySelector('input') as HTMLInputElement;
          input.value = 'TYPED_SECRET_SHADOW';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          // nested roots
          const inner = document.createElement('div');
          root.appendChild(inner);
          inner.attachShadow({ mode: 'open' }).innerHTML = '<p>SHADOW_SECRET_NESTED</p>';
          // moved between roots
          const other = document.createElement('div');
          mount.appendChild(other);
          const otherRoot = other.attachShadow({ mode: 'open' });
          otherRoot.appendChild(inner);
          (otherRoot.firstChild as HTMLElement).shadowRoot?.appendChild(
            document.createTextNode('SHADOW_SECRET_MOVED'),
          );
          // attached while detached, then connected
          const late = document.createElement('div');
          late.attachShadow({ mode: 'open' }).innerHTML = '<p>SHADOW_SECRET_LATE</p>';
          mount.appendChild(late);
        });
        await settle(400);
        const events = await dump();
        expect(events).toContain('CONTROL_SHADOW'); // the `.bugsee-unmask` text inside the shadow root is recorded
        expect(leaks(events)).toEqual([]);
        await page.close();
      });

      it('stop/start cycles and a blackout: nothing typed or changed in between is recorded in the clear', async () => {
        await open();
        await start(mode);
        await settle();
        await page.evaluate(() => (window as unknown as { __rm: Rm }).__rm.startBlackout());
        await page.evaluate(() => {
          const p = document.getElementById('tops') as HTMLElement;
          p.textContent = 'TOP_SECRET_DURING_BLACKOUT';
          const i = document.getElementById('topi') as HTMLInputElement;
          i.value = 'TYPED_SECRET_BLACKOUT';
          i.dispatchEvent(new Event('input', { bubbles: true }));
          for (let n = 0; n < 50; n++) {
            const x = document.createElement('p');
            x.textContent = `TOP_SECRET_BURST_${n}`;
            document.body.appendChild(x);
          }
        });
        await page.evaluate(() => (window as unknown as { __rm: Rm }).__rm.stopBlackout());
        await settle(400);
        await page.evaluate(() => (window as unknown as { __rm: Rm }).__rm.stop());
        await page.evaluate(() => {
          (document.getElementById('tops') as HTMLElement).textContent = 'TOP_SECRET_WHILE_STOPPED';
        });
        await start(mode);
        await settle();
        await page.evaluate(() => {
          (document.getElementById('tops') as HTMLElement).textContent = 'TOP_SECRET_AFTER_RESTART';
        });
        await settle();
        const events = await dump();
        expect(events).toContain('TOP_CONTROL');
        expect(leaks(events)).toEqual([]);
        await page.close();
      });
    });
  }

  // ---------------------------------------------------------------------------------------------------------
  // Iframes that are recorded and then REFUSED or RELEASED: an ancestor or the iframe itself becomes blocked while
  // recording. These are the scenarios a review of the first version of the fix found leaking (shadow roots and
  // adopted style sheets of a document whose iframe was blocked later, in the recorder AND past the SDK guard).
  // ---------------------------------------------------------------------------------------------------------
  const mountRecorded = async (wrapped: boolean, attrs: string, src = '/f1.html') => {
    await page.evaluate(
      async ([w, a, source]) => {
        const mount = document.getElementById('mount') as HTMLElement;
        mount.insertAdjacentHTML(
          'beforeend',
          w
            ? `<div id="wrap"><iframe id="a" ${a} src="${source}"></iframe></div>`
            : `<iframe id="a" ${a} src="${source}"></iframe>`,
        );
        const f = document.getElementById('a') as HTMLIFrameElement;
        await new Promise((resolve) => f.addEventListener('load', resolve, { once: true }));
      },
      [wrapped, attrs, src] as const,
    );
  };

  const shadowIn = (value: string) =>
    page.evaluate((v) => {
      const d = (document.getElementById('a') as HTMLIFrameElement).contentDocument as Document;
      const host = d.getElementById('ft') as HTMLElement;
      const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
      const p = d.createElement('p');
      p.textContent = v;
      root.appendChild(p);
    }, value);

  const adopt = (value: string) =>
    page.evaluate((v) => {
      const f = document.getElementById('a') as HTMLIFrameElement;
      const w = f.contentWindow as unknown as { CSSStyleSheet: typeof CSSStyleSheet };
      const sheet = new w.CSSStyleSheet();
      sheet.replaceSync(`#ft::after{content:"${v}"}`);
      (f.contentDocument as Document).adoptedStyleSheets = [sheet];
    }, value);

  const markers = async (): Promise<number> =>
    (
      JSON.parse(await dump()) as Array<{
        type: number;
        data: { source?: number; attributes?: Array<{ attributes: object }> };
      }>
    ).filter(
      (e) =>
        e.type === 3 &&
        e.data.source === 0 &&
        e.data.attributes?.length === 1 &&
        // the placeholder marker (string sizes), not the recorder's unblock signal (null values, sent with an attach)
        typeof (e.data.attributes[0]?.attributes as { rr_width?: unknown } | undefined)
          ?.rr_width === 'string',
    ).length;

  for (const mode of ['raw', 'provider'] as const) {
    describe(`mode: ${mode} — refused or released after recording`, () => {
      it('an ancestor becomes blocked, the iframe navigates, a shadow root is attached in it', async () => {
        await open();
        await mountRecorded(true, 'class="bugsee-show"');
        await start(mode, { maskAllText: false });
        await settle(400);
        const before = await dump();
        expect(before).toContain('FRAME1_SECRET_TEXT'); // recorded while allowed (control)
        await page.evaluate(() =>
          (document.getElementById('wrap') as HTMLElement).classList.add('bugsee-block'),
        );
        await settle();
        await navigate('a', 2);
        await settle(300);
        await shadowIn('SHADOW_SECRET_LATE_A');
        await settle(300);
        await shadowIn('SHADOW_SECRET_LATE_A2');
        await settle(300);
        const events = await dump();
        expect(events).not.toContain('SHADOW_SECRET_LATE');
        expect(events).not.toContain('FRAME2_SECRET');
        expect(await markers()).toBe(1);
        await page.close();
      });

      it('the same with blockAllMedia off and no class on the iframe at all', async () => {
        await open();
        await mountRecorded(true, '');
        await start(mode, { maskAllText: false, blockAllMedia: false });
        await settle(400);
        expect(await dump()).toContain('FRAME1_SECRET_TEXT'); // recorded while allowed (control)
        await page.evaluate(() =>
          (document.getElementById('wrap') as HTMLElement).classList.add('bugsee-block'),
        );
        await settle();
        await navigate('a', 2);
        await settle(300);
        await shadowIn('SHADOW_SECRET_LATE_B');
        await settle(300);
        await shadowIn('SHADOW_SECRET_LATE_B2');
        await settle(300);
        const events = await dump();
        expect(events).not.toContain('SHADOW_SECRET_LATE');
        expect(events).not.toContain('FRAME2_SECRET');
        expect(await markers()).toBe(1);
        await page.close();
      });

      // #147 (case 2 of #124): blocked, unblocked, then navigated, under the DEFAULT masking (bare `iframe` in the block
      // selector, so the recorder drops the unblock itself): the recorder's unblock signal reopens the guard.
      // Only `provider` mode (the SDK guard in the path) discriminates; `raw` has no guard and is a CONTROL for the recorder.
      it('an iframe that is blocked, unblocked and navigated is recorded again, with no guard violation (#147; raw mode is a control, provider discriminates)', async () => {
        await open();
        await mountRecorded(false, 'class="bugsee-show"');
        await start(mode);
        await settle(400);
        const count = async () => (await dump()).split('CONTROL_FRAME1').length - 1;
        expect(await count()).toBe(1); // recorded while unblocked (control)
        await page.evaluate(() =>
          (document.getElementById('a') as HTMLElement).classList.remove('bugsee-show'),
        );
        await settle();
        expect(await markers()).toBe(1);
        await page.evaluate(() =>
          (document.getElementById('a') as HTMLElement).classList.add('bugsee-show'),
        );
        await settle();
        await navigate('a', 1);
        await settle(400);
        expect(await count()).toBe(2); // the new document's content flows again
        expect(await markers()).toBe(1); // the unblock signal is not a marker
        expect(leaks(await dump())).toEqual([]);
        const errors = await page.evaluate(() => (window as unknown as { __rm: Rm }).__rm.errors);
        expect(errors).toEqual([]);
        await page.close();
      });

      it('an iframe that is blocked and navigated while still blocked stays a placeholder (#147 control)', async () => {
        await open();
        await mountRecorded(false, 'class="bugsee-show"');
        await start(mode);
        await settle(400);
        await page.evaluate(() =>
          (document.getElementById('a') as HTMLElement).classList.remove('bugsee-show'),
        );
        await settle();
        await navigate('a', 2);
        await settle(400);
        expect(await dump()).not.toContain('CONTROL_FRAME2');
        expect(await dump()).not.toContain('FRAME2_SECRET');
        await page.close();
      });

      it('an ancestor becomes blocked, then the iframe document adopts a style sheet', async () => {
        await open();
        await mountRecorded(true, 'class="bugsee-show"');
        await start(mode, { maskAllText: false });
        await settle(400);
        await adopt('STYLE_SECRET_EARLY'); // allowed so far: recorded (control)
        await settle(300);
        expect(await dump()).toContain('STYLE_SECRET_EARLY');
        await page.evaluate(() =>
          (document.getElementById('wrap') as HTMLElement).classList.add('bugsee-block'),
        );
        await settle();
        await adopt('STYLE_SECRET_LATE');
        await settle(300);
        expect(await dump()).not.toContain('STYLE_SECRET_LATE');
        await page.close();
      });

      it("the iframe's own .bugsee-show is removed, then it adopts a style sheet and its text/inputs change", async () => {
        await open();
        await mountRecorded(false, 'class="bugsee-show"');
        await start(mode, { maskAllText: false, maskAllInputs: false });
        await settle(400);
        await page.evaluate(() =>
          (document.getElementById('a') as HTMLElement).classList.remove('bugsee-show'),
        );
        await settle();
        await adopt('STYLE_SECRET_LATE_C');
        await page.evaluate(() => {
          const d = (document.getElementById('a') as HTMLIFrameElement).contentDocument as Document;
          (d.getElementById('ft') as HTMLElement).textContent = 'LATE_SECRET_TEXT';
          const i = d.getElementById('fi') as HTMLInputElement;
          i.value = 'TYPED_SECRET_LATE';
          i.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await settle(400);
        const events = await dump();
        expect(events).not.toContain('STYLE_SECRET_LATE_C');
        expect(events).not.toContain('LATE_SECRET_TEXT');
        expect(events).not.toContain('TYPED_SECRET_LATE');
        expect(await markers()).toBe(1);
        await page.close();
      });

      it('control: a stylesheet link that finishes loading while the iframe is allowed IS recorded', async () => {
        await open();
        await mountRecorded(false, 'class="bugsee-show"');
        await start(mode, { maskAllText: false });
        await settle(400);
        await page.evaluate(() => {
          const d = (document.getElementById('a') as HTMLIFrameElement).contentDocument as Document;
          const link = d.createElement('link');
          link.rel = 'stylesheet';
          link.href = '/slow.css';
          d.head.appendChild(link);
        });
        await releaseCss();
        await settle(500);
        expect(await dump()).toContain('LINK_SECRET_CSS');
        await page.close();
      });

      it('iframe becomes blocked after recording: text, input, adopted sheet, shadow DOM and a stylesheet link', async () => {
        await open();
        await mountRecorded(false, 'class="bugsee-show"');
        await start(mode, { maskAllText: false, maskAllInputs: false });
        await settle(400);
        // a stylesheet link that is still loading when the iframe becomes blocked
        await page.evaluate(() => {
          const d = (document.getElementById('a') as HTMLIFrameElement).contentDocument as Document;
          const link = d.createElement('link');
          link.rel = 'stylesheet';
          link.href = '/slow.css';
          d.head.appendChild(link);
        });
        await settle(200);
        // while it is allowed everything is recorded (the control that makes the rest meaningful)
        await page.evaluate(() => {
          const d = (document.getElementById('a') as HTMLIFrameElement).contentDocument as Document;
          (d.getElementById('ft') as HTMLElement).textContent = 'EARLY_TEXT_OK';
        });
        await adopt('STYLE_EARLY_OK');
        await settle(300);
        const early = await dump();
        expect(early).toContain('EARLY_TEXT_OK');
        expect(early).toContain('STYLE_EARLY_OK');

        await page.evaluate(() =>
          (document.getElementById('a') as HTMLElement).classList.remove('bugsee-show'),
        );
        await page.evaluate(() => {
          const d = (document.getElementById('a') as HTMLIFrameElement).contentDocument as Document;
          (d.getElementById('ft') as HTMLElement).textContent = 'LATE_SECRET_TEXT';
          const i = d.getElementById('fi') as HTMLInputElement;
          i.value = 'TYPED_SECRET_LATE';
          i.dispatchEvent(new Event('input', { bubbles: true }));
          d.dispatchEvent(new Event('scroll'));
        });
        await adopt('STYLE_SECRET_LATE_E');
        await shadowIn('SHADOW_SECRET_LATE_E');
        await releaseCss(); // the link finishes loading now, after the iframe was blocked
        await settle(500);
        const events = await dump();
        for (const secret of [
          'LATE_SECRET_TEXT',
          'TYPED_SECRET_LATE',
          'STYLE_SECRET_LATE_E',
          'SHADOW_SECRET_LATE_E',
          'LINK_SECRET_CSS',
        ]) {
          expect(events).not.toContain(secret);
        }
        expect(await markers()).toBe(1);
        await page.close();
      });
    });
  }

  // ---------------------------------------------------------------------------------------------------------
  // Secrets in every place a page keeps them: prefilled and typed input values (text, password, card, e-mail),
  // textarea, `alt`, `title`, `placeholder`, `aria-label`, `data-*`, element text; both present BEFORE recording
  // starts (the full snapshot) and ADDED / TYPED into after (the mutation path); existing nodes get typed values and a second section is inserted.
  // ---------------------------------------------------------------------------------------------------------
  const ATTR_CATEGORIES = [
    'TEXT',
    'PASSWORD',
    'CC',
    'EMAIL',
    'TEXTAREA',
    'ALT',
    'IMGTITLE',
    'TITLE',
    'DATA',
    'ARIA',
    'LINK',
    'PH',
    'DATAUSER',
    'DIVTITLE',
    'DIV',
    'TYPED',
    'PWTYPED',
    'CCTYPED',
  ];
  // the always-masked floor: never visible, whatever the options
  const FLOOR = ['PASSWORD', 'CC', 'PWTYPED', 'CCTYPED'];
  const attrSecrets = (phase: string) => ATTR_CATEGORIES.map((c) => `ATTRSMOKE_${c}_${phase}`);
  const attrLeaks = (events: string) =>
    attrSecrets('PRE')
      .concat(attrSecrets('ADDED'))
      .filter((s) => events.includes(s));

  const insertAttrFixture = (phase: string) =>
    page.evaluate((p) => {
      const mount = document.getElementById('mount') as HTMLElement;
      mount.insertAdjacentHTML(
        'beforeend',
        `<section id="smoke_${p}">
<input type="text" value="ATTRSMOKE_TEXT_${p}">
<input class="pw" type="password" value="ATTRSMOKE_PASSWORD_${p}">
<input class="cc" type="text" autocomplete="cc-number" value="ATTRSMOKE_CC_${p}">
<input type="email" value="ATTRSMOKE_EMAIL_${p}">
<textarea>ATTRSMOKE_TEXTAREA_${p}</textarea>
<img alt="ATTRSMOKE_ALT_${p}" title="ATTRSMOKE_IMGTITLE_${p}" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
<a href="#" title="ATTRSMOKE_TITLE_${p}" data-token="ATTRSMOKE_DATA_${p}" aria-label="ATTRSMOKE_ARIA_${p}">ATTRSMOKE_LINK_${p}</a>
<input type="text" placeholder="ATTRSMOKE_PH_${p}">
<div data-user="ATTRSMOKE_DATAUSER_${p}" title="ATTRSMOKE_DIVTITLE_${p}">ATTRSMOKE_DIV_${p}</div>
<input class="typed" type="text">
</section>`,
      );
    }, phase);

  const typeAttrSecret = (phase: string) =>
    page.evaluate((p) => {
      const el = document.querySelector<HTMLInputElement>(
        `#smoke_${p} input.typed`,
      ) as HTMLInputElement;
      el.value = `ATTRSMOKE_TYPED_${p}`;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      for (const [cls, tag] of [
        ['pw', 'PWTYPED'],
        ['cc', 'CCTYPED'],
      ] as const) {
        const f = document.querySelector<HTMLInputElement>(
          `#smoke_${p} input.${cls}`,
        ) as HTMLInputElement;
        f.value = `ATTRSMOKE_${tag}_${p}`;
        f.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }, phase);

  const runAttrSmoke = async (mode: Mode, options: Record<string, unknown>) => {
    await open();
    await insertAttrFixture('PRE');
    await start(mode, options);
    await settle();
    await insertAttrFixture('ADDED');
    await typeAttrSecret('PRE');
    await typeAttrSecret('ADDED');
    await settle(400);
    return dump();
  };

  for (const mode of ['raw', 'provider'] as const) {
    it(`attribute/value smoke (${mode}): no secret in values, text, alt, title, placeholder, aria, data-* at defaults`, async () => {
      const events = await runAttrSmoke(mode, {});
      expect(events).toContain('TOP_CONTROL'); // the harness sees the page (control)
      expect(events).toContain('smoke_PRE'); // ...the snapshot section (ids are not masked)
      // the password field IS in the snapshot (as masked/ignored inputs), so their absence of secrets below is a
      // statement about masking, not about the recorder never seeing them. Typed events on them are dropped by the
      // sensitive-input ignore rule, so the PWTYPED/CCTYPED checks guard that rule and have no failing control by design.
      expect(events).toContain('"type":"password"');
      expect(events).toContain('"class":"cc"'); // ...and so is the card field
      expect(events).toContain('smoke_ADDED'); // ...and the node added after start reached the events
      expect(attrLeaks(events)).toEqual([]);
      await page.close();
    });
  }

  for (const mode of ['raw', 'provider'] as const) {
    // At defaults the <img> alt/title are hidden because the image is BLOCKED; with media unblocked the
    // attribute masking itself must hide them (the control below proves they are detectable then).
    it(`attribute smoke (${mode}): with blockAllMedia off, attribute masking still hides alt/title/data-*`, async () => {
      const events = await runAttrSmoke(mode, { blockAllMedia: false });
      expect(events).toContain('smoke_ADDED');
      expect(events).toContain('smoke_PRE');
      expect(events).toContain('R0lGODlhAQABAAAAACw'); // the image IS serialized (not a blocked placeholder)
      expect(attrLeaks(events)).toEqual([]);
      await page.close();
    });
  }

  for (const mode of ['raw', 'provider'] as const) {
    it(`control (${mode}): the attribute smoke fixture DOES leak with masking off (every category, both phases)`, async () => {
      const events = await runAttrSmoke(mode, {
        maskAllText: false,
        maskAllInputs: false,
        blockAllMedia: false,
      });
      const found = attrLeaks(events);
      for (const phase of ['PRE', 'ADDED']) {
        // the always-masked sensitive inputs (password, card) must NOT appear even here: the hard floor
        for (const c of FLOOR) expect(found).not.toContain(`ATTRSMOKE_${c}_${phase}`);
        // everything else was recorded in the clear, so the harness can see each category
        for (const c of ATTR_CATEGORIES.filter((x) => !FLOOR.includes(x))) {
          expect(found, `${c} (${phase}) should be visible when masking is off`).toContain(
            `ATTRSMOKE_${c}_${phase}`,
          );
        }
      }
      await page.close();
    });
  }

  // ---------------------------------------------------------------------------------------------------------
  // document.open(): rewrites a document in place (replaces a frame's content without a navigation).
  // ---------------------------------------------------------------------------------------------------------
  const rewriteFrame = (id: string, html: string) =>
    page.evaluate(
      ([frameId, markup]) => {
        const d = (document.getElementById(frameId as string) as HTMLIFrameElement)
          .contentDocument as Document;
        d.open();
        d.write(markup as string);
        d.close();
      },
      [id, html] as const,
    );

  const REWRITTEN =
    '<!doctype html><html><body><p id="ft">FRAME4_SECRET_REWRITTEN</p><input id="fi" type="text" value="TYPED_SECRET_REWRITTEN"><p class="bugsee-unmask">CONTROL_REWRITTEN</p></body></html>';

  for (const mode of ['raw', 'provider'] as const) {
    it(`document.open (${mode}): a blocked iframe rewritten in place contributes nothing`, async () => {
      await open();
      await mountFrames({ id: 'a', n: 1 });
      await start(mode);
      await settle();
      await rewriteFrame('a', REWRITTEN);
      await settle(400);
      await pokeFrame('a', 'AFTEROPEN');
      await settle();
      const events = await dump();
      expect(events).toContain('TOP_CONTROL');
      expect(events).not.toContain('CONTROL_REWRITTEN');
      expect(events).not.toContain('FRAME4_SECRET');
      expect(events).not.toContain('TYPED_SECRET_REWRITTEN');
      expect(leaks(events)).toEqual([]);
      await page.close();
    });

    it(`document.open (${mode}): an unblocked iframe rewritten in place stays masked`, async () => {
      await open();
      await mountFrames({ id: 'a', n: 1, attrs: 'class="bugsee-show"' });
      await start(mode);
      await settle(400);
      await rewriteFrame('a', REWRITTEN);
      await settle(400);
      await pokeFrame('a', 'AFTEROPEN');
      await settle();
      const events = await dump();
      expect(events).toContain('CONTROL_FRAME1'); // the unblocked frame was recorded before the rewrite (control)
      expect(events).toContain('CONTROL_REWRITTEN'); // ...and the rewritten document is still being recorded
      expect(events).not.toContain('FRAME4_SECRET');
      expect(events).not.toContain('TYPED_SECRET_REWRITTEN');
      expect(leaks(events)).toEqual([]);
      await page.close();
    });
  }

  for (const mode of ['raw', 'provider'] as const) {
    it(`control (${mode}): document.open content and later edits DO leak with masking off; a blocked iframe still does not`, async () => {
      await open();
      await mountFrames({ id: 'a', n: 1, attrs: 'class="bugsee-show"' }, { id: 'b', n: 3 });
      await start(mode, { maskAllText: false, maskAllInputs: false });
      await settle(400);
      // distinct markers per frame, so a leak can be attributed to the frame it came from
      await rewriteFrame('a', REWRITTEN.replaceAll('REWRITTEN', 'REWRITTEN_UNBLOCKED'));
      await rewriteFrame('b', REWRITTEN.replaceAll('REWRITTEN', 'REWRITTEN_BLOCKED'));
      await settle(500);
      await pokeFrame('a', 'AFTEROPEN_UNBLOCKED');
      await pokeFrame('b', 'AFTEROPEN_BLOCKED');
      await settle(500);
      const events = await dump();
      // visible in the unblocked frame: the harness can fail, for the rewrite and for what changes after it
      for (const marker of [
        'FRAME4_SECRET_REWRITTEN_UNBLOCKED',
        'TYPED_SECRET_REWRITTEN_UNBLOCKED',
        'CONTROL_REWRITTEN_UNBLOCKED',
        'IFB_SECRET_EDIT_AFTEROPEN_UNBLOCKED',
        'IFB_SECRET_ADDED_AFTEROPEN_UNBLOCKED',
        'TYPED_SECRET_AFTEROPEN_UNBLOCKED',
        'IFB_SECRET_PH_AFTEROPEN_UNBLOCKED',
      ]) {
        expect(events, marker).toContain(marker);
      }
      // ...but nothing at all from the blocked one
      expect(events).not.toContain('REWRITTEN_BLOCKED');
      expect(events).not.toContain('AFTEROPEN_BLOCKED');
      await page.close();
    });
  }

  // ---------------------------------------------------------------------------------------------------------
  // Issue #119: the options must keep applying to documents and shadow roots the recorder OBSERVES AGAIN. An
  // iframe document that unloads (navigation, removal) is re-observed when the next one loads, and a shadow
  // host that is removed and re-added gets a fresh root observer. `document.open` keeps the SAME Document (no
  // unload), so that variant checks the original observer survives and the second load is not observed twice.
  // The iframe scenarios assert the MASKED form (stars of the right length) and a visible CONTROL.
  // ---------------------------------------------------------------------------------------------------------
  const GIF_A = 'R0lGODlhAQABAAAAACw='; // plain image: blocked by blockAllMedia
  const GIF_B = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'; // `.bugsee-show`: unblocked
  const countOf = (events: string, needle: string): number => events.split(needle).length - 1;

  /** Replace the document of frame `a`: two ways that unload it (navigate, remove+re-add) and `document.open` (same Document). */
  const reobserve = {
    navigate: () => navigate('a', 2),
    readd: () =>
      page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            document.getElementById('a')?.remove();
            (document.getElementById('mount') as HTMLElement).insertAdjacentHTML(
              'beforeend',
              '<iframe id="a" src="/f2.html" class="bugsee-show"></iframe>',
            );
            (document.getElementById('a') as HTMLIFrameElement).addEventListener(
              'load',
              () => resolve(),
              { once: true },
            );
          }),
      ),
    open: () =>
      rewriteFrame(
        'a',
        `<!doctype html><html><body><p id="ft">FRAME2_SECRET_TEXT</p><p class="bugsee-unmask" id="fc">CONTROL_FRAME2</p><input id="fi" type="text"></body></html>`,
      ),
  } as const;

  /** Every option-driven path inside the (re-observed) frame `a`: text, attributes, blocked, ignored, counted. */
  const exerciseFrame = () =>
    page.evaluate(
      ([gifA, gifB]) => {
        const f = document.getElementById('a') as HTMLIFrameElement;
        const d = f.contentDocument as Document;
        (d.getElementById('ft') as HTMLElement).textContent = 'IFB_SECRET_EDIT_R';
        const ft = d.getElementById('ft') as HTMLElement;
        ft.setAttribute('title', 'IFB_SECRET_TITLE_R');
        ft.setAttribute('aria-label', 'IFB_SECRET_ARIA_R');
        ft.setAttribute('data-secret', 'IFB_SECRET_DATA_R');
        const once = d.createElement('p');
        once.className = 'bugsee-unmask';
        once.textContent = 'ONCE_MARK';
        d.body.appendChild(once);
        const blocked = d.createElement('div');
        blocked.className = 'cb';
        blocked.textContent = 'IFB_BLOCKED_TEXT_R';
        blocked.setAttribute('title', 'IFB_BLOCKED_TITLE_R');
        d.body.appendChild(blocked);
        for (const [src, cls] of [
          [gifA, ''],
          [gifB, 'bugsee-show'],
        ] as const) {
          const img = d.createElement('img');
          img.className = cls;
          img.src = `data:image/gif;base64,${src}`;
          d.body.appendChild(img);
        }
        for (const id of ['ign', 'ctl']) {
          const i = d.createElement('input');
          i.id = id;
          i.type = 'text';
          d.body.appendChild(i);
        }
      },
      [GIF_A, GIF_B] as const,
    );

  /** Type into the two inputs of `exerciseFrame` once they are recorded (their added value would be serialized). */
  const typeIntoFrame = () =>
    page.evaluate(() => {
      const d = (document.getElementById('a') as HTMLIFrameElement).contentDocument as Document;
      for (const [id, value] of [
        ['ign', 'IGN_TYPED_R'],
        ['ctl', 'CTL_TYPED_R'],
      ] as const) {
        const i = d.getElementById(id) as HTMLInputElement;
        i.value = value;
        i.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });

  for (const mode of ['raw', 'provider'] as const) {
    for (const kind of ['navigate', 'readd', 'open'] as const) {
      it(`${kind === 'open' ? 'iframe rewritten in place' : 're-observed iframe'} (${mode}, ${kind}): maskAllText, maskAttributeFn, blockSelector, ignoreSelector still apply and it is observed once`, async () => {
        await open();
        await mountFrames({ id: 'a', n: 1, attrs: 'class="bugsee-show"' });
        await start(mode, {
          maskAllInputs: false, // so the ignored input is the ONLY thing keeping its value out
          ignoreSelector: '#ign',
          blockSelector: '.cb',
        });
        await settle(400);
        await reobserve[kind]();
        await settle(500);
        await exerciseFrame();
        await settle(500);
        await typeIntoFrame();
        await settle(500);
        const events = await dump();
        // controls: the new document IS recorded, and a non-ignored input's value IS visible (maskAllInputs off)
        expect(events).toContain('CONTROL_FRAME2');
        expect(events).toContain('CTL_TYPED_R');
        // maskAllText: the new document's text and the later edit are present, but only masked
        // (frame 1's snapshot already has one such node: the new document must add a second)
        expect(
          countOf(events, `"textContent":"${'*'.repeat('FRAME2_SECRET_TEXT'.length)}"`),
        ).toBeGreaterThanOrEqual(2);
        expect(events).toContain(`"textContent":"${'*'.repeat('IFB_SECRET_EDIT_R'.length)}"`);
        expect(events).not.toContain('FRAME2_SECRET'); // text, title, placeholder, blocked text of the new document
        expect(events).not.toContain('IFB_SECRET_EDIT_R');
        // maskAttributeFn: the attributes set after the re-observe never appear in the clear
        for (const [name, secret] of [
          ['title', 'IFB_SECRET_TITLE_R'],
          ['aria-label', 'IFB_SECRET_ARIA_R'],
          ['data-secret', 'IFB_SECRET_DATA_R'],
        ] as const) {
          expect(events, secret).not.toContain(secret);
          // ...and the masked form IS there (the attribute reached the events, so this cannot pass on silence)
          expect(events, secret).toContain(`"${name}":"${'*'.repeat(secret.length)}"`);
        }
        // blockSelector: the added element is a placeholder, nothing of it leaks
        expect(events).toContain('"class":"cb","rr_width"'); // the placeholder: it IS blocked, not merely masked
        expect(events).not.toContain('IFB_BLOCKED_TEXT_R');
        expect(events).not.toContain('IFB_BLOCKED_TITLE_R');
        // unblockSelector: the `.bugsee-show` image is serialized, the plain one is blocked (blockAllMedia)
        expect(events).toContain(GIF_B);
        expect(events).not.toContain(GIF_A);
        if (kind !== 'open') {
          // ...the same for the new document's own snapshot (the rewritten document has none of this markup)
          expect(events).toContain(GIF_D);
          expect(events).not.toContain(GIF_C);
          expect(countOf(events, '"class":"cb","rr_width"')).toBeGreaterThanOrEqual(2); // snapshot + added
        }
        // ignoreSelector: the typed value of the ignored input is not an event
        expect(events).not.toContain('IGN_TYPED_R');
        // observed once: a second observer of the same document would double every mutation
        expect(countOf(events, 'ONCE_MARK')).toBe(1);
        expect(countOf(events, 'CTL_TYPED_R')).toBe(1);
        await page.close();
      });
    }

    it(`re-observed shadow root (${mode}): maskAllText, attributes, blockSelector and unblockSelector keep applying after the host is removed and re-added`, async () => {
      await open();
      await start(mode, { blockSelector: '.cb' });
      await settle();
      // each step in its own turn, so the changes at the end are seen by the SHADOW ROOT observer rather than
      // folded into the main document's serialization of the re-added host
      await page.evaluate(() => {
        const host = document.createElement('div');
        host.id = 'sh';
        (window as unknown as { __sh: HTMLElement }).__sh = host; // kept: it is detached below
        (document.getElementById('mount') as HTMLElement).appendChild(host);
        host.attachShadow({ mode: 'open' }).innerHTML =
          '<p class="bugsee-unmask">CONTROL_SHADOW1</p>';
      });
      await settle(400);
      await page.evaluate(() => (window as unknown as { __sh: HTMLElement }).__sh.remove());
      await settle(400);
      await page.evaluate(() =>
        (document.getElementById('mount') as HTMLElement).appendChild(
          (window as unknown as { __sh: HTMLElement }).__sh,
        ),
      );
      await settle(400);
      await page.evaluate(
        ([a, b]) => {
          const root = (document.getElementById('sh') as HTMLElement).shadowRoot as ShadowRoot;
          const p = document.createElement('p');
          p.className = 'bugsee-unmask';
          p.textContent = 'SHADOW_ONCE_MARK';
          p.setAttribute('title', 'SHADOW_SECRET_TITLE_R');
          p.setAttribute('data-secret', 'SHADOW_SECRET_DATA_R');
          root.appendChild(p);
          const plain = document.createElement('p');
          plain.textContent = 'SHADOW_SECRET_TEXT_R';
          root.appendChild(plain);
          const blocked = document.createElement('div');
          blocked.className = 'cb';
          blocked.textContent = 'SHADOW_SECRET_BLOCKED_R';
          root.appendChild(blocked);
          for (const [src, cls] of [
            [a, ''],
            [b, 'bugsee-show'],
          ] as const) {
            const img = document.createElement('img');
            img.className = cls;
            img.src = `data:image/gif;base64,${src}`;
            root.appendChild(img);
          }
        },
        [GIF_A, GIF_B] as const,
      );
      await settle(500);
      const events = await dump();
      expect(countOf(events, 'CONTROL_SHADOW1')).toBe(2); // control: recorded when attached AND again when re-added
      expect(events).toContain(GIF_B); // unblockSelector: the `.bugsee-show` image is serialized...
      expect(events).not.toContain(GIF_A); // ...the plain one stays blocked (blockAllMedia)
      expect(events).toContain('"class":"cb","rr_width"'); // blockSelector: a placeholder, not merely masked
      expect(events).not.toContain('SHADOW_SECRET_BLOCKED_R');
      expect(events).not.toContain('SHADOW_SECRET_TEXT_R'); // maskAllText: plain text in the re-observed root...
      expect(events).toContain(`"textContent":"${'*'.repeat('SHADOW_SECRET_TEXT_R'.length)}"`); // ...is present, masked
      expect(events).not.toContain('SHADOW_SECRET_TITLE_R'); // maskAttributeFn
      expect(events).not.toContain('SHADOW_SECRET_DATA_R');
      expect(countOf(events, 'SHADOW_ONCE_MARK')).toBe(1); // observed once
      await page.close();
    });
  }

  // Issue #352: with `blockAllCanvas` the canvas the app opted in (`data-bugsee-show` / `.bugsee-show`) must
  // still produce frames, and every other canvas must not. rrweb's canvas observer tests `blockSelector` alone.
  describe('blockAllCanvas + canvas recording', () => {
    const CANVAS = {
      recordCanvas: true,
      sampling: { canvas: 15 },
      dataURLOptions: { type: 'image/jpeg' },
    };

    type Node = {
      id: number;
      tagName?: string;
      attributes?: Record<string, unknown>;
      childNodes?: Node[];
    };
    type Ev = { type: number; data: { node?: Node; source?: number; id?: number } };

    /** Node ids (from the snapshot) by canvas element id, and the node ids that produced canvas mutations. */
    async function canvasReport(): Promise<{
      serialized: Record<string, number>;
      recorded: Set<number>;
    }> {
      const events = JSON.parse(await dump()) as Ev[];
      const serialized: Record<string, number> = {};
      const walk = (n: Node | undefined): void => {
        if (!n) return;
        if (n.tagName === 'canvas') serialized[String(n.attributes?.id)] = n.id;
        n.childNodes?.forEach(walk);
      };
      for (const e of events) if (e.type === 2) walk(e.data.node);
      const recorded = new Set<number>();
      for (const e of events)
        if (e.type === 3 && e.data.source === 9 && e.data.id !== undefined) recorded.add(e.data.id);
      return { serialized, recorded };
    }

    const mountCanvases = (attrs: Record<string, string>) =>
      page.evaluate((a) => {
        const mount = document.getElementById('mount') as HTMLElement;
        for (const [id, extra] of Object.entries(a)) {
          mount.insertAdjacentHTML(
            'beforeend',
            `<canvas id="${id}" width="40" height="40" ${extra}></canvas>`,
          );
        }
      }, attrs);

    const draw = () =>
      page.evaluate(async () => {
        for (let i = 0; i < 6; i++) {
          for (const c of Array.from(document.querySelectorAll('canvas'))) {
            const ctx = c.getContext('2d');
            if (ctx) {
              ctx.fillStyle = i % 2 ? '#f00' : '#00f';
              ctx.fillRect(0, 0, 40, 40);
            }
          }
          await new Promise((r) => setTimeout(r, 120));
        }
      });

    for (const [label, shown] of [
      ['data-bugsee-show', 'data-bugsee-show'],
      ['.bugsee-show', 'class="bugsee-show"'],
    ] as const) {
      it(`records ONLY the ${label} canvas`, async () => {
        await open();
        await mountCanvases({ plain: '', shown });
        await start('raw', { blockAllCanvas: true, __record: CANVAS });
        await settle(400);
        await draw();
        await settle(600);
        const { serialized, recorded } = await canvasReport();
        expect(serialized.shown).toBeDefined(); // serialized, not a placeholder
        expect(serialized.plain).toBeUndefined(); // blocked: replaced by a placeholder
        expect(recorded.has(serialized.shown as number)).toBe(true);
        expect(recorded.size).toBe(1); // nothing from the blocked one
        await page.close();
      });
    }

    // A browser auto-closes an unclosed `(` at the end of a selector, so a malformed caller `unblockSelector`
    // used to swallow the caller's `blockSelector` that was joined after it (jsdom does not do this).
    it('a malformed unblockSelector cannot swallow the caller blockSelector; it is reported', async () => {
      await open();
      await page.evaluate(() => {
        (document.getElementById('mount') as HTMLElement).insertAdjacentHTML(
          'beforeend',
          '<div class="secret">SECRET_SWALLOWED</div><canvas id="plain" width="4" height="4"></canvas>',
        );
      });
      await start('raw', {
        maskAllText: false, // else an unblocked .secret would still be masked and the assertion below vacuous
        blockAllCanvas: true,
        unblockSelector: '.x:not(.y',
        blockSelector: '.secret',
        __record: CANVAS,
      });
      await settle(400);
      expect(await dump()).not.toContain('SECRET_SWALLOWED');
      const errors = await page.evaluate(() => (window as unknown as { __rm: Rm }).__rm.errors);
      expect(errors.some((e) => e.includes('unblockSelector'))).toBe(true);
      await page.close();
    });

    // The browser auto-closes this selector, and it blocked both elements before the canvas fix. Rejecting it
    // would FAIL OPEN (both recorded), so caller selectors are only parsed, never probed, outside the canvas.
    it('a blockSelector malformed only at its end still blocks its elements', async () => {
      await open();
      await page.evaluate(() => {
        (document.getElementById('mount') as HTMLElement).insertAdjacentHTML(
          'beforeend',
          '<div class="card">CARD_SECRET_E</div><div data-pii>PII_SECRET_E</div>',
        );
      });
      await start('raw', { maskAllText: false, blockSelector: '.card, [data-pii' });
      await settle(400);
      const events = await dump();
      expect(events).not.toContain('CARD_SECRET_E');
      expect(events).not.toContain('PII_SECRET_E');
      await page.close();
    });

    it('control: without blockAllCanvas both canvases are recorded (the harness can see frames)', async () => {
      await open();
      await mountCanvases({ plain: '', shown: 'data-bugsee-show' });
      await start('raw', { __record: CANVAS });
      await settle(400);
      await draw();
      await settle(600);
      const { serialized, recorded } = await canvasReport();
      expect(recorded.has(serialized.plain as number)).toBe(true);
      expect(recorded.has(serialized.shown as number)).toBe(true);
      await page.close();
    });
  });

  // ---------------------------------------------------------------------------------------------------------
  // bugsee-javascript#699 (rrweb 2.4.2, #2103). An iframe's `srcdoc` attribute holds its WHOLE document as one
  // string, so recording the attribute would bypass blocking and masking inside it. The recorder never records
  // `srcdoc`; the document the iframe shows is recorded through the iframe path, where the rules apply.
  // ---------------------------------------------------------------------------------------------------------
  const SRCDOC =
    '<p id="ft">SRCDOC_SECRET_TEXT</p><p class="bugsee-unmask">CONTROL_SRCDOC</p>' +
    '<div class="cb">SRCDOC_SECRET_BLOCKED</div>' +
    '<input id="fi" type="text" value="SRCDOC_SECRET_VALUE" placeholder="SRCDOC_SECRET_PH" title="SRCDOC_SECRET_TITLE">';

  /** An unblocked iframe with a `srcdoc` (and a `src` next to it, which the browser ignores), waited until loaded. */
  const mountSrcdocFrame = () =>
    page.evaluate(async (doc) => {
      const mount = document.getElementById('mount') as HTMLElement;
      const f = document.createElement('iframe');
      f.id = 'sd';
      f.className = 'bugsee-show';
      f.setAttribute('src', '/f1.html');
      f.setAttribute('srcdoc', doc);
      const loaded = new Promise<void>((resolve) =>
        f.addEventListener('load', () => resolve(), { once: true }),
      );
      mount.appendChild(f);
      await loaded;
    }, SRCDOC);

  for (const mode of ['raw', 'provider'] as const) {
    it(`an iframe with srcdoc (${mode}): its document is recorded masked and blocked, the srcdoc attribute never is`, async () => {
      await open();
      await mountSrcdocFrame();
      await start(mode, { blockSelector: '.cb' });
      await settle(500);
      // the srcdoc changes: the iframe loads the new document
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            const f = document.getElementById('sd') as HTMLIFrameElement;
            f.addEventListener('load', () => resolve(), { once: true });
            f.setAttribute(
              'srcdoc',
              '<p>SRCDOC_SECRET_LATE</p><p class="bugsee-unmask">CONTROL_SRCDOC_LATE</p>',
            );
          }),
      );
      await settle(500);
      const events = await dump();
      // controls: the document the iframe shows IS recorded (an unmasked mark), so a harness that sees nothing fails
      expect(events).toContain('CONTROL_SRCDOC');
      // ... and so is the document it was changed to (its unmasked mark), whose text is masked
      expect(events).toContain('CONTROL_SRCDOC_LATE');
      // no text, value, attribute or blocked element of the srcdoc reaches the recording, and no srcdoc attribute
      expect(events.match(/SRCDOC_SECRET[A-Z_]*/g) ?? []).toEqual([]);
      expect(events).not.toContain('"srcdoc"');
      // the src next to the srcdoc is not recorded (replay would load a page the browser never showed)
      expect(events).not.toContain('/f1.html');
    });
  }

  // rrweb 2.4.2 (#2088) reads a CSS `url()` with CSS whitespace inside the parentheses and a quoted file name that holds
  // parentheses: the recorder now makes those absolute, so they reach the SDK's URL sanitizer (the provider's emit path; `raw` mode has none) in the form it scrubs.
  // On the rrweb 2.4.1 bundle this fails (the old grammar cut `url( "/img/p(1).png?..." )` at the first `)`).
  {
    it(`a CSS url() with whitespace or parentheses (provider): a style attribute and a style element are scrubbed of their query secrets`, async () => {
      await open();
      await page.evaluate(() => {
        const mount = document.getElementById('mount') as HTMLElement;
        mount.insertAdjacentHTML(
          'beforeend',
          '<div id="u1" class="bugsee-unmask" style="background: url( &quot;/img/p(1).png?key=URLWS_SECRET_ATTR&quot; )">URL_CONTROL</div>' +
            '<style id="u2">.x { background: url(\n\t\'/img/q(2).png?token=URLWS_SECRET_STYLE\'\n) }</style>',
        );
      });
      await start('provider', {});
      await settle(500);
      await page.evaluate(() => {
        (document.getElementById('u1') as HTMLElement).setAttribute(
          'style',
          'background: url(\f"/img/r(3).png?key=URLWS_SECRET_LATE"\f)',
        );
      });
      await settle(500);
      const events = await dump();
      expect(events).toContain('URL_CONTROL');
      // controls: the urls of the style attribute (both versions) and of the style element ARE recorded (made absolute, their
      // query scrubbed), the harness sees them
      expect(events).toContain('/img/p(1).png');
      expect(events).toContain('/img/r(3).png');
      expect(events).toContain('/img/q(2).png');
      expect(events.match(/URLWS_SECRET[A-Z_]*/g) ?? []).toEqual([]);
    });
  }

  // The SDK's own default refuses every iframe `src` (rrweb's `keepIframeSrcFn` default), so the `src` next to a `srcdoc` is
  // only visible when a host keeps `src` values: with `keepIframeSrcFn: () => true` the 2.4.2 recorder (#2103) still leaves the
  // inactive `src` of an iframe whose `srcdoc` document is recorded out of the recording (replay would load a page the browser
  // never showed). Raw mode: the option goes straight to `record()`.
  it('an iframe with srcdoc and a src, with every src kept (raw): the inactive src is not recorded', async () => {
    await open();
    await mountSrcdocFrame();
    // control: an ordinary iframe (no srcdoc) keeps its src under the same option, so the switch does reach the recorder
    await mountFrames({ id: 'plain', n: 2, attrs: 'class="bugsee-show"' });
    await start('raw', { blockSelector: '.cb', __keepIframeSrc: true });
    await settle(500);
    const events = await dump();
    expect(events).toContain('/f2.html');
    expect(events).toContain('CONTROL_SRCDOC');
    expect(events).not.toContain('"srcdoc"');
    expect(events).not.toContain('/f1.html');
  });

  it('control: an iframe with srcdoc and masking switched off: the document is recorded in the clear, still never the attribute, the blocked element still blocked', async () => {
    await open();
    await mountSrcdocFrame();
    await start('raw', { maskAllText: false, maskAllInputs: false, blockSelector: '.cb' });
    await settle(500);
    const events = await dump();
    // the harness can fail: the text IS visible once nothing masks it
    expect(events).toContain('SRCDOC_SECRET_TEXT');
    expect(events).not.toContain('"srcdoc"');
    expect(events).not.toContain('SRCDOC_SECRET_BLOCKED');
  });

  it('control: with maskAllText and maskAllInputs switched off the same page DOES leak (the harness can fail)', async () => {
    await open();
    await mountFrames({ id: 'a', n: 3, attrs: 'class="bugsee-show"' });
    await start('raw', { maskAllText: false, maskAllInputs: false, blockAllMedia: false });
    await settle(400);
    await pokeFrame('a', 'ONE');
    await page.evaluate(() => {
      const i = document.getElementById('topi') as HTMLInputElement;
      i.value = 'TYPED_SECRET_TOP';
      i.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle();
    const found = leaks(await dump());
    expect(found).toContain('TOP_SECRET');
    expect(found).toContain('TYPED_SECRET');
    expect(found).toContain('FRAME3_SECRET');
    await page.close();
  });
});
