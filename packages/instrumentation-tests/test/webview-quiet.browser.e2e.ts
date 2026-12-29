// REAL-BROWSER differential for the shortcut a page on which nothing is known takes: the shipped script reads no further than what a
// change brought, so after ANY change what native is left holding must still cover every area a full query finds. Random changes, with
// shadow roots, sandboxed frames, replaced bodies and `document.open`, and native pulling as it does: once for each `secure` message.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
] as const;
const SEEDS = 6;
const STEPS = 40;

/** Runs in the page: one random change per call, and what of the page a capture must cover. */
const DRIVER = `(() => {
  let state = 1;
  const random = (below) => { state = (state * 48271) % 2147483647; return state % below; };
  const pick = (list) => list[random(list.length)];
  const made = [], roots = [], latched = new Set();
  const element = (depth) => {
    const name = pick(['div', 'div', 'div', 'span', 'input', 'input', 'input', 'iframe']);
    const el = document.createElement(name === 'iframe' && random(3) !== 0 ? 'div' : name);
    made.push(el);
    if (el.localName === 'iframe') el.setAttribute('sandbox', '');
    if (el.localName === 'input' && random(2)) el.setAttribute('type', pick(['password', 'password', 'tel', 'text']));
    if (random(12) === 0) el.className = 'bugsee-hide';
    el.style.cssText = 'display:block;width:40px;height:4px;margin:0;padding:0;border:0';
    if (el.localName === 'div') { el.style.height = 'auto'; el.style.minHeight = '4px'; if (depth < 2 && random(3) === 0) el.append(element(depth + 1)); }
    return el;
  };
  const containers = () => [document.body, document.body, document.head, document.documentElement, ...roots, ...made.filter((e) => e.localName === 'div')];
  const put = (into, el) => { try { into.append(el); } catch {} };
  const secret = (el) => el.localName === 'input' && (el.type === 'password' || el.type === 'tel');
  let changes = 0;
  /** Take everything that is masked or holds a frame out of the page: the script knows of nothing again, and the changes that
   *  follow are the ones it takes its shortcut for. */
  const clear = () => {
    for (const tree of [document, ...roots]) {
      for (const el of tree.querySelectorAll('input, .bugsee-hide, iframe')) el.remove();
    }
  };
  const change = () => {
    changes += 1;
    if (changes % 4 === 1) return clear();
    const target = made.length ? pick(made) : undefined;
    const kind = random(18);
    if (kind < 4) put(pick(containers()), element(0));
    else if (kind === 4) target?.remove();
    else if (kind === 5) { if (target) put(pick(containers()), target); }
    else if (kind === 6) target?.setAttribute('class', pick(['bugsee-hide', 'theme', '']));
    else if (kind === 7) { if (target) { if (secret(target)) latched.add(target); target.setAttribute('type', pick(['password', 'text', 'tel'])); } }
    else if (kind === 8) { if (target?.localName === 'div' && !target.shadowRoot) { try { roots.push(target.attachShadow({ mode: pick(['open', 'closed']) })); } catch {} } }
    else if (kind === 9) pick(containers()).append(document.createTextNode('t'));
    else if (kind === 10) { const holder = pick(containers()); if (holder !== document.documentElement) holder.replaceChildren(); }
    else if (kind === 11) document.documentElement.replaceChild(document.createElement('body'), document.body);
    else put(pick(containers()), element(0));
  };
  const needed = () => {
    const out = [];
    for (const tree of [document, ...roots.filter((r) => r.host.isConnected)]) {
      for (const el of tree.querySelectorAll('input, .bugsee-hide, iframe[sandbox]')) {
        if (!(secret(el) || latched.has(el) || el.matches('.bugsee-hide, iframe'))) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) out.push({ top: r.top + scrollY, left: r.left + scrollX, bottom: r.bottom + scrollY, right: r.right + scrollX });
      }
    }
    return out;
  };
  window.__quiet = {
    seed(n) { state = n * 7919 + 1; },
    change,
    reopen() { document.open(); document.write('<!doctype html><body style="margin:0">'); document.close(); roots.length = 0; made.length = 0; },
    count: () => needed().length,
    bare() {
      const held = JSON.parse(window.__view || '[]');
      return needed().filter((n) => !held.some((h) => h.top <= n.top + 1 && h.left <= n.left + 1 && h.bottom >= n.bottom - 1 && h.right >= n.right - 1));
    },
  };
})()`;

describe.each(ENGINES)('what native holds after any change - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let browser: Browser;
  let server: Server;
  let origin = '';

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-quiet-'));
    full = await buildShipped(outDir);
    server = createServer((_req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end('<!doctype html><body style="margin:0">'); // a fixed document: nothing of the request is reflected
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  it('covers every area a full query finds', async () => {
    let compared = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const page = await browser.newPage();
      // Native: one pull for each `secure` message.
      await page.addInitScript({
        content: `if (window === window.top) {
          window.BugseeBridge = { post: (s) => { if (s.indexOf('"k":"secure"') >= 0) setTimeout(() => { window.__view = window.__bugsee_bridge.snapshot(); }, 0); } };
          ${full.code};
          BugseeWebView.launch('app-token', { transport: 'android', controlNonce: 'quiet-control-nonce', captureNonce: 'quiet-capture-nonce', captureNetwork: false });
        }`,
      });
      await page.goto(origin);
      await page.evaluate(DRIVER);
      await page.evaluate(
        (n) => (window as unknown as { __quiet: { seed(n: number): void } }).__quiet.seed(n),
        seed,
      );
      const bare = () =>
        page.evaluate(() =>
          (window as unknown as { __quiet: { bare(): unknown[] } }).__quiet.bare(),
        );
      for (let step = 0; step < STEPS; step += 1) {
        await page.evaluate(
          (reopen) => {
            const quiet = (window as unknown as { __quiet: { change(): void; reopen(): void } })
              .__quiet;
            if (reopen) quiet.reopen();
            else quiet.change();
          },
          step === STEPS - 8,
        );
        await expect
          .poll(bare, { timeout: 5000, message: `seed ${seed}, step ${step}` })
          .toEqual([]);
        compared += await page.evaluate(() =>
          (window as unknown as { __quiet: { count(): number } }).__quiet.count(),
        );
      }
      await page.close();
    }
    expect(compared).toBeGreaterThan(SEEDS * STEPS); // or the comparisons held nothing
  }, 180_000);
});
