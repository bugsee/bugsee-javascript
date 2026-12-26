// REAL-BROWSER gate (#803 item 8): a show-password toggle whose replacement sits inside a wrapper the SDK cannot read (its
// `querySelectorAll` throws) must still be obscured by the WebView source. The shared latch can then name only the wrapper, and the
// WebView asks about each input, so an input inside a latched wrapper has to count as latched. Without that the revealed secret is
// posted to the host as NOT secure: a fail-OPEN, found by this test on main.
//
// HEADLESS ONLY (no window, no focus stealing).
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const sourcePath = fileURLToPath(new URL('../../webview/src/obscuring-source.ts', import.meta.url));

const corePath = fileURLToPath(new URL('../../core/src/index.ts', import.meta.url));

const entry = `
import { isSensitiveInput } from ${JSON.stringify(corePath)};
import { createObscuringSource } from ${JSON.stringify(sourcePath)};
const source = createObscuringSource({ document, window, onChange: () => {} });
source.start();
window.__secret = (id) => isSensitiveInput(document.getElementById(id));
window.__areas = () => JSON.stringify(source.snapshot());
`;

const PAGE =
  '<!doctype html><html><body style="margin:0"><div id="slot"><input id="pw" type="password" value="hunter2" style="position:absolute;left:10px;top:10px;width:100px;height:30px;box-sizing:border-box;border:0;padding:0"></div></body></html>';

let browser: Browser;
let script: string;
let page: Page;

beforeAll(async () => {
  const result = await build({
    stdin: {
      contents: entry,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      loader: 'ts',
    },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome110',
    write: false,
  });
  script = result.outputFiles[0]?.text ?? '';
  browser = await chromium.launch({ headless: true });
}, 120_000);
afterAll(async () => {
  await browser?.close();
});
beforeEach(async () => {
  page?.isClosed() === false && (await page.close());
  page = await browser.newPage();
  await page.setContent(PAGE);
  await page.addScriptTag({ content: script });
}, 30_000);

/** Swap the password field for an input inside a wrapper whose own querySelectorAll throws. */
const swapIntoUnreadableWrapper = (): Promise<void> =>
  page.evaluate(() => {
    const wrapper = document.createElement('span');
    wrapper.innerHTML =
      '<input id="shown" type="text" value="hunter2" style="position:absolute;left:10px;top:10px;width:100px;height:30px;box-sizing:border-box;border:0;padding:0">';
    Object.defineProperty(wrapper, 'querySelectorAll', {
      value: () => {
        throw new Error('unreadable');
      },
    });
    document.getElementById('slot')!.replaceChildren(wrapper);
  });
/**
 * A wrapper (own querySelectorAll throws) holding a FORM whose `parentNode` is clobbered: a control OUTSIDE the wrapper, associated
 * with the form by its `form` attribute, is named `parentNode`, so `form.parentNode` (the property) answers that control, whose own
 * ancestry (body, html, document) holds no latch. Only the platform getter leads from the form to the latched wrapper.
 */
const swapIntoClobberedForm = (): Promise<void> =>
  page.evaluate(() => {
    const outside = document.createElement('button');
    outside.setAttribute('form', 'f');
    outside.name = 'parentNode';
    outside.type = 'button';
    document.body.appendChild(outside);
    const wrapper = document.createElement('span');
    wrapper.innerHTML =
      '<form id="f"><input id="shown" type="text" value="hunter2" style="position:absolute;left:10px;top:10px;width:100px;height:30px;box-sizing:border-box;border:0;padding:0"></form>';
    Object.defineProperty(wrapper, 'querySelectorAll', {
      value: () => {
        throw new Error('unreadable');
      },
    });
    document.getElementById('slot')!.replaceChildren(wrapper);
  });
const settle = (): Promise<void> => page.evaluate(() => new Promise((r) => setTimeout(r, 60)));
interface Area {
  type: string;
  top: number;
  left: number;
}
const areas = async (): Promise<Area[]> =>
  JSON.parse(await page.evaluate(() => (window as unknown as { __areas(): string }).__areas()));

describe('an input inside an unreadable replacement wrapper is obscured (#803 item 8)', () => {
  it('control: the live password field is a secure area', async () => {
    expect((await areas()).length).toBe(1);
  });

  it('the revealed field inside a wrapper whose querySelectorAll throws stays a secure area', async () => {
    await swapIntoUnreadableWrapper();
    await settle();
    const found = await areas();
    expect(found.length).toBe(1);
    expect(found[0]?.type).toBe('text');
  }, 30_000);

  it('the input itself is latched (read through the platform method), not only its wrapper', async () => {
    await swapIntoUnreadableWrapper();
    await settle();
    expect(
      await page.evaluate(() =>
        (window as unknown as { __secret(id: string): boolean }).__secret('shown'),
      ),
    ).toBe(true);
  }, 30_000);

  it('still a secure area when the platform read is unusable too (only the ancestor check can see it)', async () => {
    await page.close();
    page = await browser.newPage();
    await page.setContent(PAGE);
    // the platform method broken BEFORE the SDK loads, so it binds the broken one
    await page.addScriptTag({
      content: `Element.prototype.querySelectorAll = function () { throw new Error('broken'); };`,
    });
    await page.addScriptTag({ content: script });
    await swapIntoUnreadableWrapper();
    await settle();
    const found = await areas();
    expect(found.length).toBe(1);
    expect(found[0]?.type).toBe('text');
    expect(
      await page.evaluate(() =>
        (window as unknown as { __secret(id: string): boolean }).__secret('shown'),
      ),
    ).toBe(false); // the input alone is NOT named: the per-input latch cannot see it, the walk does
  }, 30_000);

  it('a field named parentNode inside the wrapper cannot clobber the ancestor walk', async () => {
    await page.close();
    page = await browser.newPage();
    await page.setContent(PAGE);
    await page.addScriptTag({
      content: `Element.prototype.querySelectorAll = function () { throw new Error('broken'); };`,
    });
    await page.addScriptTag({ content: script });
    await swapIntoClobberedForm();
    await settle();
    const found = await areas();
    expect(found.length).toBe(1);
  }, 30_000);

  it('an ordinary readable wrapper still works (control)', async () => {
    await page.evaluate(() => {
      const wrapper = document.createElement('span');
      wrapper.innerHTML =
        '<input id="shown" type="text" value="hunter2" style="position:absolute;left:10px;top:10px;width:100px;height:30px;box-sizing:border-box;border:0;padding:0">';
      document.getElementById('slot')!.replaceChildren(wrapper);
    });
    await settle();
    expect((await areas()).length).toBe(1);
  }, 30_000);

  it('an unrelated input elsewhere is not obscured (the latch stays local)', async () => {
    await page.evaluate(() => {
      const other = document.createElement('input');
      other.type = 'text';
      document.body.appendChild(other);
    });
    await settle();
    expect((await areas()).length).toBe(1); // only the password field
  }, 30_000);

  // #803 item 4: a custom element with a password in its OPEN shadow root, replaced by one whose inner input is type=text.
  it('a custom element swapped for another: the revealed field in the new open shadow root stays a secure area', async () => {
    await page.evaluate(() => {
      class PwField extends HTMLElement {
        constructor() {
          super();
          this.attachShadow({ mode: 'open' });
        }
        connectedCallback() {
          if (this.shadowRoot!.firstChild === null) {
            this.shadowRoot!.innerHTML =
              `<input id="inner" type="${this.getAttribute('kind') ?? 'password'}" value="hunter2" style="position:absolute;left:10px;top:10px;width:100px;height:30px;box-sizing:border-box;border:0;padding:0">`;
          }
        }
      }
      customElements.define('pw-field', PwField);
      document.getElementById('slot')!.replaceChildren(document.createElement('pw-field'));
    });
    await settle();
    expect((await areas()).length).toBe(1); // the control: the live secret in the shadow root
    // let the light field's own loss (the fixture's `#pw`) lapse, so only the shadow root's secret can carry the latch
    await page.evaluate(() => new Promise((r) => setTimeout(r, 1300)));
    await page.evaluate(() => {
      const next = document.createElement('pw-field');
      next.setAttribute('kind', 'text');
      document.getElementById('slot')!.replaceChildren(next);
    });
    await settle();
    const found = await areas();
    expect(found.length).toBe(1);
    expect(found[0]?.type).toBe('text');
  }, 30_000);
});
