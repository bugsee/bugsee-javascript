// REAL-BROWSER gate for the lifetime of the show-password latch (#803 item 3). The browser SDK's document watch (the same code the
// launched SDK runs) is bundled into a real Chromium page; each scenario toggles a password field the way real apps do and asks the
// SHARED latch (`isSensitiveInput`, what every consumer asks) about the field that is on screen. A revealed secret must stay masked
// for as long as it is one, and an unrelated field that took a login form's place must be released once the 2 s window is over.
//
// HEADLESS ONLY (no window, no focus stealing); the 2 s window is real time, so the waits are real.
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const watchPath = fileURLToPath(
  new URL('../../browser/src/sensitive-latch-watch.ts', import.meta.url),
);
const corePath = fileURLToPath(new URL('../../core/src/index.ts', import.meta.url));

const entry = `
import { isSensitiveInput } from ${JSON.stringify(corePath)};
import { watchSensitiveTypeFlips } from ${JSON.stringify(watchPath)};
watchSensitiveTypeFlips();
window.__secret = (el) => isSensitiveInput(el);
`;

async function bundle(): Promise<string> {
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
  const out = result.outputFiles[0];
  if (out === undefined) throw new Error('esbuild produced no output');
  return out.text;
}

const PAGE = '<!doctype html><html><body><div id="root"></div></body></html>';
const SECRET = 'hunter2';

let browser: Browser;
let script: string;
let page: Page;

beforeAll(async () => {
  script = await bundle();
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

/** Let the mutation observers deliver. */
const settle = (): Promise<void> => page.evaluate(() => new Promise((r) => setTimeout(r, 60)));
const wait = (ms: number): Promise<void> => page.waitForTimeout(ms);
/** Is the input with this DOM id masked as a secret right now, by the question every consumer asks? */
const masked = (id: string): Promise<boolean> =>
  page.evaluate(
    (i) =>
      (window as unknown as { __secret(el: Element): boolean }).__secret(
        document.getElementById(i) as Element,
      ),
    id,
  );

/** A login form: a password field holding the secret, inside a wrapper, inside #root. */
const mountPassword = (): Promise<void> =>
  page.evaluate((secret) => {
    document.getElementById('root')!.innerHTML =
      `<form id="f"><label>Password <span id="slot"><input id="pw" name="pw" type="password" value="${secret}"></span></label></form>`;
  }, SECRET);

const TOGGLES: Record<string, string> = {
  'type flip on the same element': `document.getElementById('pw').type='text'`,
  'element swap (same parent, no keys)': `const o=document.getElementById('pw');const n=document.createElement('input');n.id='shown';n.type='text';n.value=o.value;o.replaceWith(n)`,
  'swap inside a wrapper': `const s=document.getElementById('slot');const w=document.createElement('span');w.innerHTML='<input id="shown" type="text">';w.firstChild.value=document.getElementById('pw').value;s.replaceChildren(w)`,
  'React-style re-render of the input': `const s=document.getElementById('slot');const v=document.getElementById('pw').value;s.innerHTML='';const n=document.createElement('input');n.id='shown';n.setAttribute('type','text');s.appendChild(n);n.value=v`,
  'swap with an id and name change': `const o=document.getElementById('pw');const n=document.createElement('input');n.id='shown';n.name='pw-visible';n.type='text';n.value=o.value;o.replaceWith(n)`,
  'cloneNode with a new type': `const o=document.getElementById('pw');const n=o.cloneNode(true);n.removeAttribute('id');n.id='shown';n.type='text';o.replaceWith(n)`,
};

/** The id of the input on screen after a toggle (`pw` when it was flipped in place). */
const shownId = (name: string): string => (name.startsWith('type flip') ? 'pw' : 'shown');

describe('a revealed secret stays masked for as long as it is one (#803 item 3)', () => {
  for (const [name, op] of Object.entries(TOGGLES)) {
    it(`${name}: masked at once, and still masked well after the 2 s window`, async () => {
      await mountPassword();
      expect(await masked('pw')).toBe(true); // the control: the live secret
      await page.evaluate(op);
      await settle();
      expect(await masked(shownId(name))).toBe(true);
      await wait(2600);
      expect(await masked(shownId(name))).toBe(true);
    }, 30_000);
  }

  it('a toggle repeated several times, forth and back by swapping elements, is masked every time', async () => {
    await mountPassword();
    for (let round = 0; round < 5; round += 1) {
      await page.evaluate((secret) => {
        const slot = document.getElementById('slot')!;
        const cur = slot.querySelector('input')!;
        const next = document.createElement('input');
        next.id = 'cur';
        next.type = cur.type === 'password' ? 'text' : 'password';
        next.value = cur.value || secret;
        cur.id = '';
        slot.replaceChildren(next);
      }, SECRET);
      await settle();
      expect(await masked('cur'), `round ${round}`).toBe(true);
    }
  }, 30_000);

  it('toggling again after the window of the first toggle is masked too', async () => {
    await mountPassword();
    await page.evaluate(TOGGLES['element swap (same parent, no keys)'] as string);
    await settle();
    expect(await masked('shown')).toBe(true);
    await wait(2600);
    // back to password, then show again by a new swap: a new window of its own
    await page.evaluate((secret) => {
      const slot = document.getElementById('slot')!;
      const back = document.createElement('input');
      back.id = 'pw';
      back.type = 'password';
      back.value = secret;
      slot.replaceChildren(back);
    }, SECRET);
    await settle();
    await page.evaluate(TOGGLES['element swap (same parent, no keys)'] as string);
    await settle();
    expect(await masked('shown')).toBe(true);
    await wait(2600);
    expect(await masked('shown')).toBe(true);
  }, 30_000);

  it('a swap that holds no value of its own yet (filled right after) is masked inside the window', async () => {
    await mountPassword();
    await page.evaluate(() => {
      const o = document.getElementById('pw') as HTMLInputElement;
      const n = document.createElement('input');
      n.id = 'shown';
      n.type = 'text';
      o.replaceWith(n); // no value, no keys: held by position
    });
    await settle();
    expect(await masked('shown')).toBe(true);
  });
});

describe('a login to app transition does not keep the app masked (#803 item 3)', () => {
  it("app inputs that took the login form's place are masked inside the window and released after it", async () => {
    await mountPassword();
    await page.evaluate(() => {
      const root = document.getElementById('root')!;
      root.innerHTML =
        '<main><input id="search" type="text" placeholder="Search"><input id="note" type="text" value="hello"></main>';
    });
    await settle();
    expect(await masked('search')).toBe(true); // within the window: held by position
    await wait(2600);
    expect(await masked('search')).toBe(false);
    expect(await masked('note')).toBe(false);
    // typing in them later stays unmasked
    await page.evaluate(() => {
      (document.getElementById('search') as HTMLInputElement).value = 'query';
    });
    await settle();
    expect(await masked('search')).toBe(false);
  }, 30_000);

  it('an app input added long after the login left was never a replacement', async () => {
    await mountPassword();
    await page.evaluate(() => {
      document.getElementById('root')!.innerHTML = '';
    });
    await settle();
    await wait(2600);
    await page.evaluate(() => {
      document.getElementById('root')!.innerHTML = '<input id="search" type="text">';
    });
    await settle();
    expect(await masked('search')).toBe(false);
  }, 30_000);
});
