// REAL-BROWSER e2e for what a page does to the platform AFTER the SDK is loaded (#907): a global of the page's own, a named
// element, a replaced built-in, a polyfill. The masked rects, pushed (`secure`) and pulled (`snapshot()`), must be the ones
// the platform gives; what makes the push path THROW must mask the whole frame instead of leaving native's list stale.
// Built-ins replaced BEFORE the SDK's script runs are out of reach and not covered.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, firefox, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sliceOfFile } from './slice';
import { buildShipped, NATIVE_PULLS, type Shipped } from './webview-shipped';

const ENGINES = sliceOfFile(
  [
    { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
    { name: 'WebKit', launch: () => webkit.launch() },
    { name: 'Firefox', launch: () => firefox.launch() },
  ] as const,
  expect.getState().testPath,
);

const require = createRequire(import.meta.url);
const library = (path: string): string => readFileSync(require.resolve(path), 'utf8');
/** Libraries that replace built-ins, as an ordinary page loads them after the injected script. */
const LIBRARIES: Array<[string, () => string]> = [
  ['core-js', () => library('core-js-bundle/minified.js')],
  [
    'zone.js',
    () => readFileSync(join(require.resolve('zone.js'), '../../bundles/zone.umd.js'), 'utf8'),
  ],
  // the build production pages carry: there a replaced `Function.prototype.toString` goes by another name
  [
    'zone.js, minified',
    () => readFileSync(join(require.resolve('zone.js'), '../../bundles/zone.umd.min.js'), 'utf8'),
  ],
  ['Prototype.js', () => library('prototype-js-core/prototype.js')],
  [
    'ShadyDOM',
    () =>
      `window.ShadyDOM = { force: true, noPatch: false };\n${library('@webcomponents/shadydom/shadydom.min.js')}`,
  ],
];

// every element a mask depends on: fields, a `.bugsee-hide` block, a field in a shadow root and one in a same-origin frame
const PAGE = `<!doctype html><style>body{margin:0;height:3000px}input,.bugsee-hide,iframe{display:block;margin:10px;width:200px;height:30px;border:0}iframe{width:260px;height:80px}</style>
<input type="password"><input type="password"><div class="bugsee-hide">secret</div><div id="host"></div>
<iframe srcdoc="<body style='margin:0'><input type='password' style='width:150px;height:25px'>"></iframe>
<script>document.getElementById('host').attachShadow({mode:'open'}).innerHTML='<input type="password" style="display:block;margin:10px;width:180px;height:20px">';</script>`;

/** Page script, run after the SDK has launched: each made a mask vanish or move, with nothing thrown. */
const TAMPERING: Array<[string, string]> = [
  ['a page global `var scrollX = 0; var scrollY = 0`', 'var scrollX = 0; var scrollY = 0;'],
  ['an assignment to window.scrollY', 'window.scrollX = 500; window.scrollY = 5000;'],
  ['Array.prototype.push', 'Array.prototype.push = function () { return this.length; };'],
  ['Array.prototype.map', 'Array.prototype.map = function () { return []; };'],
  [
    'Document.prototype.querySelectorAll',
    'const none = document.createDocumentFragment().querySelectorAll("*"); Document.prototype.querySelectorAll = () => none;',
  ],
  [
    'DocumentFragment.prototype.querySelectorAll',
    'const none = document.createDocumentFragment().querySelectorAll("*"); DocumentFragment.prototype.querySelectorAll = () => none;',
  ],
  [
    'NodeList.prototype.length',
    "Object.defineProperty(NodeList.prototype, 'length', { get: () => 0 });",
  ],
  ['Set.prototype.has', 'Set.prototype.has = () => true;'],
  [
    'the array iterator',
    'Object.getPrototypeOf([][Symbol.iterator]()).next = () => ({ done: true });',
  ],
  [
    'Element.prototype.getBoundingClientRect',
    'Element.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 0, right: 0 });',
  ],
  ['Array.prototype.some', 'Array.prototype.some = () => { throw new Error("page"); };'],
  ['Array.prototype.filter', 'Array.prototype.filter = () => [];'],
  ['Map.prototype.has', 'Map.prototype.has = () => false;'],
  [
    'the DOMRect edge getters',
    "for (const k of ['top', 'left', 'bottom', 'right']) Object.defineProperty(DOMRectReadOnly.prototype, k, { get: () => 0 });",
  ],
  [
    'HTMLIFrameElement.prototype.contentWindow',
    "Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', { get: () => null });",
  ],
  [
    'Node.prototype.isConnected',
    "Object.defineProperty(Node.prototype, 'isConnected', { get: () => false });",
  ],
  ['WeakRef.prototype.deref', 'if (window.WeakRef) WeakRef.prototype.deref = () => undefined;'],
];

/** Markup whose element names override members of the document and of forms: no script at all. */
const CLOBBERING: Array<[string, string]> = [
  ['<img name="querySelectorAll">', '<img name="querySelectorAll">'],
  ['<form name="querySelectorAll">', '<form name="querySelectorAll"></form>'],
  [
    'a field in a form with inputs named after element members',
    // the form holds a field and a host of its own, so the masking code walks through it
    '<form class="x"><input name="parentElement"><input name="isConnected"><input name="querySelectorAll"><input name="getRootNode"><input name="contentWindow"><div class="bugsee-hide">in the form</div></form>',
  ],
  ['<img name="body">', '<img name="body"><img name="documentElement">'],
];

interface Area {
  type: string;
  top: number;
  left: number;
  right: number;
  bottom: number;
}
const rounded = (areas: Area[]): Area[] =>
  areas
    .map(({ type, top, left, right, bottom }) => ({
      type,
      top: Math.round(top),
      left: Math.round(left),
      right: Math.round(right),
      bottom: Math.round(bottom),
    }))
    .sort((a, b) => a.top - b.top || a.left - b.left);

describe.each(ENGINES)('a page that tampers with the platform - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let browser: Browser;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-tampering-'));
    full = await buildShipped(outDir);
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  /** The page, the SDK launched in it, scrolled by 100 so that a document-absolute answer differs from a viewport one. */
  async function boot(markup = ''): Promise<Page> {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await page.setContent(PAGE + markup);
    await page.evaluate(NATIVE_PULLS);
    // injected as a WebView injects it, through nothing the page's markup can have overridden
    await page.evaluate((code) => {
      const w = window as unknown as { __posts: string[]; BugseeBridge: unknown };
      w.__posts = [];
      w.BugseeBridge = {
        post: (s: string) => {
          w.__posts[w.__posts.length] = s;
        },
      };
      // injected as the native side injects it: in the global scope
      // biome-ignore lint/security/noGlobalEval: the bundle under test
      // biome-ignore lint/complexity/noCommaOperator: an indirect eval
      (0, eval)(code);
      // biome-ignore lint/security/noGlobalEval: the same
      // biome-ignore lint/complexity/noCommaOperator: an indirect eval
      (0, eval)("BugseeWebView.launch('t')");
      window.scrollTo(0, 100);
    }, full.code);
    await page.waitForTimeout(500);
    return page;
  }
  /** A string from the page, over the console: the automation's own return serializer reads built-ins these cases replace. */
  const read = async (page: Page, expression: string): Promise<string> => {
    const message = page.waitForEvent('console', (m) => m.text().startsWith('read:'));
    await page.evaluate(`console.log('read:' + (${expression}))`);
    return (await message).text().slice('read:'.length);
  };
  const pulled = async (page: Page): Promise<Area[]> =>
    JSON.parse(await read(page, 'window.__bugsee_bridge.snapshot()'));
  /** What a focus event posts (it collects afresh and always posts): `[]` when nothing was posted at all. */
  const pushed = async (page: Page): Promise<Area[]> => {
    await page.evaluate("window.__posts.length = 0; document.dispatchEvent(new Event('focus'))");
    await page.waitForTimeout(400);
    // by index: a case replaces the array iterator
    const last = await read(
      page,
      `(() => { let last = []; for (let i = 0; i < window.__posts.length; i += 1) { const m = JSON.parse(window.__posts[i]); if (m.k === 'secure') last = typeof m.p === 'string' ? JSON.parse(m.p) : m.p; } return JSON.stringify(last); })()`,
    );
    return JSON.parse(last) as Area[];
  };
  /** Page script, run as the page's own. */
  const run = (page: Page, code: string) =>
    page.evaluate((source) => {
      // biome-ignore lint/security/noGlobalEval: page script of this test
      // biome-ignore lint/complexity/noCommaOperator: an indirect eval
      (0, eval)(source);
    }, code);

  it('the control: five areas, the same pushed and pulled', async () => {
    const page = await boot();
    const before = rounded(await pulled(page));
    expect(before).toHaveLength(5);
    expect(rounded(await pushed(page))).toHaveLength(5);
    await page.close();
  });

  it.each(TAMPERING)('%s changes neither answer', async (_name, code) => {
    const page = await boot();
    const before = { pull: rounded(await pulled(page)), push: rounded(await pushed(page)) };
    await run(page, code);
    expect(rounded(await pushed(page))).toEqual(before.push);
    expect(rounded(await pulled(page))).toEqual(before.pull);
    await page.close();
  });

  it.each(CLOBBERING)('%s: the fields are still masked where they are', async (_name, markup) => {
    const inForm = markup.includes('class="x"');
    // the form's own block is one more masked element: compare with the same form without the hostile names
    const clean = await boot(
      inForm ? '<form><div class="bugsee-hide">in the form</div></form>' : '',
    );
    let expected = rounded(await pulled(clean));
    await clean.close();
    const page = await boot(markup);
    const areas = rounded(await pulled(page));
    if (inForm) {
      // the inputs sit above the block: the same areas, the last one lower
      expect(areas).toHaveLength(expected.length);
      expected = expected.slice(0, -1);
      expect(areas.slice(0, -1)).toEqual(expected);
    } else {
      expect(areas).toEqual(expected); // (the added markup is below the fields: it moves none)
    }
    expect(rounded(await pushed(page))).toHaveLength(areas.length);
    await page.close();
  });

  it.each(
    LIBRARIES,
  )('%s loaded after the SDK: the same rects, nothing more masked', async (_name, source) => {
    const page = await boot();
    const before = { pull: rounded(await pulled(page)), push: rounded(await pushed(page)) };
    await run(page, source());
    expect(rounded(await pushed(page))).toEqual(before.push);
    expect(rounded(await pulled(page))).toEqual(before.pull);
    // ... and a field added afterwards is found
    await run(
      page,
      "const f = document.createElement('input'); f.type = 'password'; f.style.cssText = 'display:block;margin:10px;width:200px;height:30px'; document.body.appendChild(f);",
    );
    expect(await pushed(page)).toHaveLength(6);
    expect(await pulled(page)).toHaveLength(6);
    await page.close();
  });

  it('a no-op Array.prototype.push does not lose a shadow root attached afterwards', async () => {
    const page = await boot();
    await run(
      page,
      "Array.prototype.push = function () { return this.length; }; const h = document.body.appendChild(document.createElement('div')); h.attachShadow({ mode: 'open' }).innerHTML = '<input type=password style=\"display:block;margin:10px;width:200px;height:30px\">';",
    );
    await page.waitForTimeout(400);
    expect(await pulled(page)).toHaveLength(6);
    expect(await pushed(page)).toHaveLength(6);
    await page.close();
  });

  /** A classic script of the page's: its top-level `class` shadows the built-in for every script, ours included. */
  const SHADOWING: Array<[string, string]> = [
    [
      'class Map / class Set of the page',
      'class Map { constructor(c) { this.w = c.width; } } class Set { constructor(c) { this.w = c.width; } }',
    ],
    [
      'a Set whose `add` returns a new one (Immutable)',
      'const Set = function () { return { add() { return new Set(); }, has: () => false, [Symbol.iterator]: () => [][Symbol.iterator]() }; };',
    ],
  ];
  it.each(SHADOWING)('%s: the same rects, nothing more masked', async (_name, code) => {
    const page = await boot();
    const before = { pull: rounded(await pulled(page)), push: rounded(await pushed(page)) };
    // cleared first: adding the script is itself a DOM change
    await page.evaluate('window.__posts.length = 0');
    await page.addScriptTag({ content: code });
    await page.evaluate("document.querySelector('body').appendChild(document.createElement('p'))");
    await page.waitForTimeout(300);
    // what the DOM change itself posted: never the whole frame
    expect(
      await read(
        page,
        `(() => { let n = 0; for (let i = 0; i < window.__posts.length; i += 1) { const m = JSON.parse(window.__posts[i]); if (m.k !== 'secure') continue; const p = typeof m.p === 'string' ? JSON.parse(m.p) : m.p; for (let j = 0; j < p.length; j += 1) if (p[j].right > 10000) n += 1; } return n; })()`,
      ),
    ).toBe('0');
    expect(rounded(await pushed(page))).toEqual(before.push);
    expect(rounded(await pulled(page))).toEqual(before.pull);
    await page.close();
  });

  // a child realm's shadow tracker is made when the frame is attached to, which is after the page's script ran
  it.each(
    SHADOWING,
  )('%s: a frame added afterwards, then a shadow root in it', async (_name, code) => {
    const page = await boot();
    await page.addScriptTag({ content: code });
    const fields = async (): Promise<number> => (await pushed(page)).length;
    const before = await fields();
    await page.evaluate(
      `document.querySelector('body').insertAdjacentHTML('beforeend', '<iframe srcdoc="<div style=width:200px;height:60px;overflow:hidden></div>"></iframe>')`,
    );
    await page.waitForTimeout(500);
    expect(await fields()).toBe(before);
    await page.evaluate('window.__posts.length = 0');
    // (no record in any observed tree: only the tracker's own notice can find this root)
    await page.evaluate(
      `(() => { const d = document.querySelectorAll('iframe')[1].contentDocument; d.querySelector('div').attachShadow({ mode: 'open' }).innerHTML = '<input type="password" style="display:block;width:100px;height:20px">'; })()`,
    );
    await page.waitForTimeout(400);
    expect(
      await read(page, 'window.__posts.filter((p) => p.indexOf(\'"secure"\') >= 0).length > 0'),
    ).toBe('true');
    expect(await fields()).toBe(before + 1);
    await page.close();
  });

  it.each([
    ['<iframe name="body">', '<iframe name="body"></iframe>'],
    ['<iframe name="head" sandbox>', '<iframe name="head" sandbox></iframe>'],
  ])('%s: a DOM change posts the field rects, not the whole frame', async (_name, markup) => {
    const page = await boot(markup);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const before = rounded(await pushed(page));
    await page.evaluate(() => {
      (window as unknown as { __posts: string[] }).__posts.length = 0;
      const field = document.createElement('input');
      field.type = 'password';
      field.style.cssText = 'display:block;margin:10px;width:200px;height:30px';
      document.querySelector('#host')?.before(field);
    });
    // past the 500 ms after which the places the new field pushed the others from are given back (#1021)
    await page.waitForTimeout(1200);
    // what the change posted by itself, with no focus or pull
    const posted = await page.evaluate(() =>
      (window as unknown as { __posts: string[] }).__posts
        .map((raw) => JSON.parse(raw) as { k?: string; p?: unknown })
        .filter((m) => m.k === 'secure')
        .map((m) => (typeof m.p === 'string' ? JSON.parse(m.p) : m.p) as Area[]),
    );
    expect(posted.length).toBeGreaterThan(0);
    expect(posted.flat().filter((a) => a.right > 10_000)).toEqual([]);
    expect(errors).toEqual([]);
    const after = rounded(await pulled(page));
    expect(after).toHaveLength(before.length + 1);
    // the last post has each of them; a place left within 8 px of one may still be listed beside them (#1021)
    const last = rounded(posted.at(-1) as Area[]);
    expect(last).toEqual(expect.arrayContaining(after));
    for (const area of last) {
      expect(
        // nowhere more than 8 px past a field
        after.some(
          (now) =>
            area.top >= now.top - 8 &&
            area.left >= now.left - 8 &&
            area.bottom <= now.bottom + 8 &&
            area.right <= now.right + 8,
        ),
        JSON.stringify({ area, after }),
      ).toBe(true);
    }
    expect(after.filter((a) => a.right > 10_000)).toEqual(before.filter((a) => a.right > 10_000));
    await page.close();
  });

  // the parent collects a script-less same-origin child with OUR realm's getters on the CHILD's document
  it('a same-origin child with frames named body and head: its field rects, not the whole frame', async () => {
    const child = (named: string): string =>
      `<iframe srcdoc="<body style='margin:0'>${named}<input type='password' style='display:block;width:150px;height:20px'>"></iframe>`;
    const sizes = async (page: Page): Promise<string[]> => {
      // pulled and pushed agree; what is returned is the pushed set, as sizes
      const push = rounded(await pushed(page));
      expect(rounded(await pulled(page))).toEqual(push);
      return push.map((a) => `${a.right - a.left}x${a.bottom - a.top}`).sort();
    };
    const added = (page: Page) =>
      page.evaluate(() => {
        const doc = (document.querySelectorAll('iframe')[1] as HTMLIFrameElement)
          .contentDocument as Document;
        const field = doc.createElement('input');
        field.type = 'password';
        field.style.cssText = 'display:block;width:120px;height:20px';
        doc.querySelector('input')?.after(field);
      });
    const clean = await boot(child(''));
    const before = await sizes(clean);
    await added(clean);
    await clean.waitForTimeout(400);
    const expected = await sizes(clean);
    await clean.close();
    expect(expected).toHaveLength(before.length + 1);

    const page = await boot(
      child(
        "<iframe name='body' style='display:none'></iframe><iframe name='head' style='display:none'></iframe>",
      ),
    );
    expect(await sizes(page)).toEqual(before);
    await added(page);
    await page.waitForTimeout(400);
    expect(await sizes(page)).toEqual(expected);
    await page.close();
  });

  it('a child frame with its own `var parent` still reports up', async () => {
    const page = await boot();
    const child = page.frames()[1];
    if (child === undefined) throw new Error('no child frame');
    await child.evaluate((code) => {
      // biome-ignore lint/security/noGlobalEval: the bundle under test, in the frame
      // biome-ignore lint/complexity/noCommaOperator: an indirect eval
      (0, eval)(`${code};BugseeWebView.launch('t')`);
    }, full.code);
    await page.waitForTimeout(400);
    expect(await pushed(page)).toHaveLength(5);
    await child.evaluate(() => {
      // biome-ignore lint/security/noGlobalEval: page script of this test
      // biome-ignore lint/complexity/noCommaOperator: an indirect eval
      (0, eval)(
        "var parent = document.body; const f = document.createElement('input'); f.type = 'password'; f.style.cssText = 'display:block;width:100px;height:20px'; document.body.appendChild(f);",
      );
    });
    await page.waitForTimeout(400);
    expect(await pushed(page)).toHaveLength(6);
    expect(await pulled(page)).toHaveLength(6);
    await page.close();
  });

  // the parent asks `child.parent` to know a sender whose frame element it cannot find (here: in a closed root older than
  // the SDK), and then masks itself whole
  it('a child with its own `var parent` whose frame element cannot be found still counts as a child', async () => {
    const page = await boot(
      `<div id="closed"></div><script>document.getElementById('closed').attachShadow({mode:'closed'}).innerHTML='<iframe srcdoc="<input type=password>"></iframe>';</script>`,
    );
    const child = page.frames().at(-1);
    if (child === undefined) throw new Error('no child frame');
    await child.evaluate((code) => {
      // biome-ignore lint/security/noGlobalEval: the bundle under test, in the frame
      // biome-ignore lint/complexity/noCommaOperator: an indirect eval
      (0, eval)(`${code};BugseeWebView.launch('t')`);
    }, full.code);
    await page.waitForTimeout(400);
    // the page's variable, declared after our script
    await child.evaluate(() => {
      // biome-ignore lint/security/noGlobalEval: page script of this test
      // biome-ignore lint/complexity/noCommaOperator: an indirect eval
      (0, eval)('var parent = 1');
    });
    expect((await pushed(page)).filter((a) => a.right > 10_000)).toHaveLength(1);
    await page.close();
  });

  it('a push path that throws masks the whole frame once, and the next good collection lifts it', async () => {
    const page = await boot();
    const secure = (): Promise<Area[][]> =>
      page.evaluate(() =>
        (window as unknown as { __posts: string[] }).__posts
          .map((raw) => JSON.parse(raw) as { k?: string; p?: unknown })
          .filter((m) => m.k === 'secure')
          .map((m) => (typeof m.p === 'string' ? JSON.parse(m.p) : m.p) as Area[]),
      );
    // the posts are counted here: a pull after each would let the next change post again
    await run(page, 'window.__noNativePull = true');
    const posted = (await secure()).length;
    await run(
      page,
      "window.__added = Object.getOwnPropertyDescriptor(MutationRecord.prototype, 'addedNodes'); Object.defineProperty(MutationRecord.prototype, 'addedNodes', { configurable: true, get: () => { throw new Error('page'); } });",
    );
    for (let i = 0; i < 3; i += 1) {
      await run(page, "document.body.appendChild(document.createElement('p'));");
      await page.waitForTimeout(100);
    }
    const during = (await secure()).slice(posted);
    expect(during).toHaveLength(1);
    // the whole-frame area (beside it, what a same-origin child itself reported)
    expect(during[0]?.some((a) => a.right > 10_000 && a.bottom > 10_000)).toBe(true);
    await run(
      page,
      "Object.defineProperty(MutationRecord.prototype, 'addedNodes', window.__added); document.body.appendChild(document.createElement('p'));",
    );
    await page.waitForTimeout(300);
    // the next good collection is posted, the five fields in it and, until two frames have run, the whole-frame area with them (#1021)
    const good = (await secure()).slice(posted + during.length)[0] as Area[];
    expect(good.filter((area) => area.right < 10_000)).toHaveLength(5);
    expect(good.some((area) => area.right > 10_000 && area.bottom > 10_000)).toBe(true);
    // then the five alone, told 500 ms later
    await page.waitForTimeout(900);
    expect((await secure()).at(-1)).toHaveLength(5);
    await page.close();
  });
});
