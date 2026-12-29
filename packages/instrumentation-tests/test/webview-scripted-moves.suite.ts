// REAL-BROWSER e2e for a secure field moved with no DOM record (#913): a stylesheet edited by script leaves no mutation and, for an
// out-of-flow field, resizes nothing. The PUSHED rects (`secure`) must follow, in the top frame, a shadow root and a cross-origin
// sub-frame; so must `snapshot()`, which answers from the sub-frame's last push. Chromium and WebKit only.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, firefox, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sliceOfFile } from './slice';
import { buildShipped, FRAME_NAME, NATIVE_PULLS, type Shipped } from './webview-shipped';

const ENGINES = sliceOfFile(
  [
    { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
    { name: 'WebKit', launch: () => webkit.launch() },
    { name: 'Firefox', launch: () => firefox.launch() },
  ] as const,
  expect.getState().testPath,
);

const FIELD = '<input type="password" id="f">';
const BASE =
  '#f{position:absolute;top:10px;left:10px;width:100px;height:30px;box-sizing:border-box}';
const CLIP = '#c{position:absolute;top:0;left:0;width:300px;height:100px;overflow:hidden}';

interface Case {
  name: string;
  /** The first rule of `<style id=s>`; further markup around the field. */
  css?: string;
  wrap?: (field: string) => string;
  setup?: string;
  act: string;
}
/** `R` is the document or the shadow root that holds the field, `s` its `<style id=s>`. */
const CASES: Case[] = [
  { name: 'insertRule', act: "s.sheet.insertRule('#f{top:200px}', s.sheet.cssRules.length)" },
  {
    name: 'deleteRule',
    setup: "s.sheet.insertRule('#f{top:200px}', 1)",
    act: 's.sheet.deleteRule(1)',
  },
  { name: "a rule's style", act: "s.sheet.cssRules[0].style.top = '200px'" },
  { name: 'a 3px move', act: "s.sheet.cssRules[0].style.top = '13px'" },
  {
    name: 'adoptedStyleSheets',
    act: "const c = new CSSStyleSheet(); c.replaceSync('#f{top:200px !important}'); R.adoptedStyleSheets = [c]",
  },
  {
    name: 'replaceSync',
    setup: 'window.__sheet = new CSSStyleSheet(); R.adoptedStyleSheets = [window.__sheet]',
    act: "window.__sheet.replaceSync('#f{top:200px !important}')",
  },
  { name: 'a size change', act: "s.sheet.cssRules[0].style.width = '250px'" },
  { name: 'a transform', act: "s.sheet.cssRules[0].style.transform = 'translateY(120px)'" },
  {
    name: 'a reveal from display:none',
    setup: "s.sheet.cssRules[0].style.display = 'none'",
    act: "s.sheet.cssRules[0].style.display = 'block'",
  },
  {
    name: 'a clipped field moved into view',
    css: `#f{position:absolute;top:400px;left:10px} ${CLIP}`,
    // the field's own rule stays first: the act edits `cssRules[0]`
    wrap: (field) => `<div id="c">${field}</div>`,
    act: "s.sheet.cssRules[0].style.top = '20px'",
  },
];

const markup = (test: Case, shadow: boolean): string => {
  const body = `<style id="s">${test.css ?? BASE}</style>${(test.wrap ?? ((f) => f))(FIELD)}`;
  return shadow
    ? `<div id="host"></div><script>document.getElementById('host').attachShadow({mode:'open'}).innerHTML='${body}'</script>`
    : body;
};
const attribute = (html: string): string => html.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

interface Area {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

/** How late a moved field's post may be: a collection arms its observers ARM_MS (100) later, a hold lasts HOLD_MS (100) and a frame is
 *  waited for at most 100 ms. What the page itself stood still is added: nothing was painted then either. Counted from the first
 *  rendering update after the move: an observer, ours too, reports only in one, and a WebKit runner once ran none for a second (#979). */
const LATE_MS = 300;
/** A page that renders nothing for this long after the move fails the case: nothing can be judged then. */
const NO_RENDER_MS = 10_000;

/** A narrower set is posted this long after two frames have followed the change (#1021). */
const NARROW_MS = 500;
/** The wait after which a move's last post has arrived. */
const SETTLE_MS = 600 + NARROW_MS;
/** An old place this close to the new one is not worth a message: the posted area may stay that much larger. */
const SLACK_PX = 8;

/** Does `area` cover `target`, to a pixel (WebKit rounds a sub-frame's rect by a fraction of one)? */
const covers = (area: Area, target: Area): boolean =>
  area.top < target.top + 1 &&
  area.left < target.left + 1 &&
  area.bottom > target.bottom - 1 &&
  area.right > target.right - 1;

/** Does `area` reach no more than `slack` px beyond `expected` on any side? */
const near = (area: Area, expected: Area, slack: number): boolean =>
  area.top > expected.top - slack - 1 &&
  area.left > expected.left - slack - 1 &&
  area.bottom < expected.bottom + slack + 1 &&
  area.right < expected.right + slack + 1;

/**
 * Is the mask on `expected`: it is covered, and no area reaches more than `slack` px beyond it? Without slack that is one area. With it,
 * the old place of a move within the slack may still be listed beside the new one: no message is sent to give that back (#1021).
 */
const isOn = (areas: Area[], expected: Area, slack = 0): boolean =>
  (slack > 0 || areas.length === 1) &&
  areas.some((area) => covers(area, expected)) &&
  areas.every((area) => near(area, expected, slack));

function follows(areas: Area[], expected: Area, slack = 0): void {
  expect(isOn(areas, expected, slack), JSON.stringify({ areas, expected, slack })).toBe(true);
}

describe.each(ENGINES)('a secure field moved by a stylesheet edit - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let frameShipped: Shipped;
  let browser: Browser;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-moves-'));
    full = await buildShipped(outDir);
    frameShipped = await buildShipped(outDir, FRAME_NAME);
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  async function boot(page: Page, html?: string, frameScript = true): Promise<void> {
    if (html !== undefined) await page.setContent(html);
    await page.evaluate(NATIVE_PULLS);
    await page.evaluate(() => {
      const w = window as unknown as {
        __posts: string[];
        __observers: number;
        __observing: Set<unknown>;
        __trace: [number, string][];
        BugseeBridge: { post(s: string): void };
      };
      w.__posts = [];
      // what a failed wait prints: every post and every observer step, on the clock all frames of the page share
      w.__trace = [];
      const note = (what: string): void => {
        w.__trace.push([performance.timeOrigin + performance.now(), what]);
      };
      w.BugseeBridge = {
        post: (s) => {
          w.__posts.push(s);
          if (s.includes('"k":"secure"')) note(`post ${s}`);
        },
      };
      const Real = window.IntersectionObserver;
      // the harness's own, out of the bundle's reach and of the wrapper below
      (window as unknown as { __NativeIO: unknown }).__NativeIO = Real;
      w.__observers = 0;
      w.__observing = new Set();
      // the layout reads are counted by a wrapper the bundle takes at load (it keeps the method it found, #907)
      const counted = window as unknown as { __reads: number };
      counted.__reads = 0;
      const read = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function () {
        counted.__reads += 1;
        return read.call(this);
      };
      window.IntersectionObserver = class extends Real {
        readonly id: number;
        constructor(...[callback, options]: ConstructorParameters<typeof Real>) {
          super((entries, observer) => {
            const tops = entries.map((e) => `${e.boundingClientRect.top}:${e.intersectionRatio}`);
            note(`observer ${this.id} reports ${tops.join()}`);
            callback(entries, observer);
          }, options);
          w.__observers += 1;
          this.id = w.__observers;
        }
        override observe(target: Element): void {
          w.__observing.add(this);
          note(`observer ${this.id} observes ${target.id || target.tagName}`);
          super.observe(target);
        }
        override disconnect(): void {
          if (w.__observing.has(this)) note(`observer ${this.id} off`);
          w.__observing.delete(this);
          super.disconnect();
        }
      };
    });
    await page.addScriptTag({ content: full.code });
    await page.evaluate(() =>
      (window as unknown as { BugseeWebView: { launch(t: string): void } }).BugseeWebView.launch(
        't',
      ),
    );
    for (const child of frameScript ? page.frames().slice(1) : []) {
      await child.evaluate('window.__NativeIO = window.IntersectionObserver');
      await child.addScriptTag({ content: frameShipped.code });
      await child.evaluate(() =>
        (
          window as unknown as { BugseeWebViewFrame: { launch(): void } }
        ).BugseeWebViewFrame.launch(),
      );
    }
    await page.waitForTimeout(400);
  }
  const pushed = (page: Page): Promise<Area[]> =>
    page.evaluate(() => {
      let last: unknown = [];
      for (const raw of (window as unknown as { __posts: string[] }).__posts) {
        const message = JSON.parse(raw) as { k?: string; p?: unknown };
        if (message.k === 'secure') {
          last = typeof message.p === 'string' ? JSON.parse(message.p) : message.p;
        }
      }
      // Linux WebKit answers 13.999999 for a rect set to 14: to a hundredth, for the exact comparisons below
      const round = (v: number): number => Math.round(v * 100) / 100;
      return (last as Area[]).map((a) => ({
        ...a,
        top: round(a.top),
        left: round(a.left),
        right: round(a.right),
        bottom: round(a.bottom),
      }));
    });
  // to a hundredth, as `pushed`
  const pulled = async (page: Page): Promise<Area[]> => {
    const areas = await page.evaluate(
      () =>
        JSON.parse(
          (
            window as unknown as { __bugsee_bridge: { snapshot(): string } }
          ).__bugsee_bridge.snapshot(),
        ) as Area[],
    );
    const round = (v: number): number => Math.round(v * 100) / 100;
    return areas.map((a) => ({
      ...a,
      top: round(a.top),
      left: round(a.left),
      bottom: round(a.bottom),
      right: round(a.right),
    }));
  };

  /** Runs `act` in `target` and holds the pushed and pulled masks to the field's new place, and the push to its time. */
  async function followsMove(
    page: Page,
    target: ReturnType<Page['mainFrame']>,
    run: (code: string) => Promise<unknown>,
    label: string,
    act: string,
    framed: boolean,
  ): Promise<void> {
    const rect =
      "const r = R.getElementById('f').getBoundingClientRect(); return { top: r.top, left: r.left, right: r.right, bottom: r.bottom }";
    const before = (await run(rect)) as Area;
    // a timer, not a frame loop: asking for frames would itself make the engine render, and could hide a missed move
    await page.evaluate(() => {
      const w = window as unknown as {
        __stall: number;
        __gaps: [number, number][];
        __ticker: number;
      };
      let last = performance.now();
      w.__stall = 0;
      w.__gaps = [];
      window.clearInterval(w.__ticker);
      w.__ticker = window.setInterval(() => {
        const gap = performance.now() - last - 10;
        w.__stall = Math.max(w.__stall, gap);
        if (gap > 0) w.__gaps.push([performance.timeOrigin + performance.now(), gap]);
        last = performance.now();
      }, 10);
    });
    // what may be on screen when the move is made
    const prior = await pulled(page);
    const from = await page.evaluate(
      () => (window as unknown as { __posts: string[] }).__posts.length,
    );
    const acted = (await run(
      `const at = performance.timeOrigin + performance.now(); ${act};
        window.__firstRender = new Promise((done) => {
          // the entry's time is the rendering update's; the callback runs in a task queued after it
          const sentinel = new window.__NativeIO((entries) => { sentinel.disconnect(); done(performance.timeOrigin + entries[0].time); });
          sentinel.observe(document.documentElement);
        });
        return at`,
    )) as number;
    const [x, y] = framed ? [50, 80] : [0, 0]; // where the sub-frame sits
    let expected: Area | undefined;
    try {
      const rendered = (await target.evaluate(`Promise.race([window.__firstRender,
          new Promise((done) => setTimeout(() => done(null), ${NO_RENDER_MS}))])`)) as
        | number
        | null;
      // the race's clock starts after the move, so the limit is also held from the move itself
      if (rendered === null || rendered - acted > NO_RENDER_MS) {
        throw new Error(
          `no rendering update within ${NO_RENDER_MS} ms of the move: the engine drew nothing, so the case cannot judge`,
        );
      }
      const unrendered = rendered - acted;
      process.stdout.write(
        `[scripted-moves] ${engine.name}, ${label}: first rendering update ${Math.round(unrendered)} ms after the move\n`,
      );
      await page.waitForFunction(
        (n) => (window as unknown as { __posts: string[] }).__posts.length > n,
        from,
        { timeout: 5000 },
      );
      const now = (await run(rect)) as Area;
      expect(now).not.toEqual(before); // the act really moves or resizes the field
      expected = {
        top: now.top + y,
        left: now.left + x,
        right: now.right + x,
        bottom: now.bottom + y,
      };
      const newPlace = expected;
      // a move within the slack need not be told apart from the old place
      const moved = [now.top - before.top, now.left - before.left]
        .concat([now.right - before.right, now.bottom - before.bottom])
        .some((by) => Math.abs(by) > SLACK_PX);
      const slack = moved ? 0 : SLACK_PX;
      /** The first `secure` posted since the act that `wanted` accepts: when, and what. */
      const posted = async (wanted: (areas: Area[]) => boolean): Promise<[number, Area[]]> => {
        const trace = await page.evaluate(
          () => (window as unknown as { __trace: [number, string][] }).__trace,
        );
        for (const [time, what] of trace) {
          if (time < acted || !what.startsWith('post ')) continue;
          const message = JSON.parse(what.slice(5)) as { k?: string; p?: unknown };
          if (message.k !== 'secure') continue;
          const p = typeof message.p === 'string' ? JSON.parse(message.p) : message.p;
          if (wanted(p as Area[])) return [time - acted, p as Area[]];
        }
        return [Number.POSITIVE_INFINITY, []];
      };
      const coversNew = (areas: Area[]): boolean => areas.some((area) => covers(area, newPlace));
      const exact = (areas: Area[]): boolean => isOn(areas, newPlace, slack);
      await expect
        .poll(async () => (await posted(exact))[0], {
          timeout: 5000,
          interval: 25,
          message: 'the moved field was never posted',
        })
        .toBeLessThan(Number.POSITIVE_INFINITY);
      const [firstAt, first] = await posted(coversNew);
      const [exactAt] = await posted(exact);
      // of each stall of the page's thread, what fell between that update and a post: the rest could not delay it
      const stalled = (at: number): Promise<number> =>
        page.evaluate(
          ([since, until]) =>
            Math.max(
              0,
              ...(window as unknown as { __gaps: [number, number][] }).__gaps.map(
                ([time, gap]) => Math.min(time, until) - Math.max(since, time - gap),
              ),
            ),
          [rendered, acted + at] as const,
        );
      expect(
        firstAt - unrendered,
        'ms from the first rendering update after the move to the post that covers it',
      ).toBeLessThan(LATE_MS + (await stalled(firstAt)));
      // until two frames have run, the old place is still covered (#1021)
      for (const old of prior) {
        expect(
          first.some((area) => covers(area, old)),
          `old place ${JSON.stringify(old)} in ${JSON.stringify(first)}`,
        ).toBe(true);
      }
      expect(
        exactAt - unrendered,
        'ms from the first rendering update after the move to the post of it alone',
      ).toBeLessThan(LATE_MS + NARROW_MS + (await stalled(exactAt)));
      follows(await pushed(page), expected, slack);
      // a pull once two frames have run answers it alone, the old place given up
      await expect
        .poll(async () => isOn(await pulled(page), newPlace), { timeout: 1000 })
        .toBe(true);
    } catch (error) {
      const state = await page.evaluate(() => {
        const w = window as unknown as {
          __trace: [number, string][];
          __observing: Set<unknown>;
          __stall: number;
        };
        return new Promise<object>((resolve) => {
          let frames = 0;
          const count = (): void => {
            frames += 1;
            requestAnimationFrame(count);
          };
          requestAnimationFrame(count);
          setTimeout(
            () =>
              resolve({
                observing: w.__observing.size,
                longestStall: w.__stall,
                framesIn200ms: frames,
                trace: w.__trace,
              }),
            200,
          );
        });
      });
      const trace = (state as { trace: [number, string][] }).trace.map(
        ([time, what]) => `${Math.round(time - acted)} ${what}`,
      );
      throw new Error(
        `${(error as Error).message}\nexpected ${JSON.stringify(expected)}, pulled ${JSON.stringify(await pulled(page))}\n${JSON.stringify({ ...state, trace: undefined })}\n${trace.join('\n')}`,
        { cause: error },
      );
    }
  }

  describe.each([
    'the top frame',
    'a shadow root',
    'a cross-origin sub-frame',
  ])('in %s', (where) => {
    it.each(CASES)('$name: the mask follows', async (test) => {
      const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
      await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
      const shadow = where === 'a shadow root';
      const framed = where === 'a cross-origin sub-frame';
      const inner = `<body style="margin:0">${markup(test, shadow)}`;
      await boot(
        page,
        framed
          ? `<!doctype html><body style="margin:0"><iframe sandbox="allow-scripts" srcdoc="${attribute(inner)}" style="position:absolute;left:50px;top:80px;width:300px;height:500px;border:0"></iframe>`
          : `<!doctype html>${inner}`,
      );
      const target = framed
        ? (page.frames()[1] as ReturnType<Page['mainFrame']>)
        : page.mainFrame();
      const root = shadow ? "document.getElementById('host').shadowRoot" : 'document';
      const run = (code: string) =>
        target.evaluate(
          `(() => { const R = ${root}; const s = R.getElementById('s'); ${code} })()`,
        );
      if (test.setup !== undefined) {
        await run(test.setup);
        // the start must be what was pushed, or a move back to the old place would pass by accident
        await target.evaluate(() => window.dispatchEvent(new Event('resize')));
        await page.waitForTimeout(400);
      }
      await followsMove(page, target, run, `${where}, ${test.name}`, test.act, framed);
      await page.close();
    });

    // The first move leaves the field outside what its observer was armed on: only observers armed anew see it move on from there.
    it('a second move: the mask follows it too', async () => {
      const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
      await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
      const shadow = where === 'a shadow root';
      const framed = where === 'a cross-origin sub-frame';
      const inner = `<body style="margin:0">${markup(CASES[0] as Case, shadow)}`;
      await boot(
        page,
        framed
          ? `<!doctype html><body style="margin:0"><iframe sandbox="allow-scripts" srcdoc="${attribute(inner)}" style="position:absolute;left:50px;top:80px;width:300px;height:500px;border:0"></iframe>`
          : `<!doctype html>${inner}`,
      );
      const target = framed
        ? (page.frames()[1] as ReturnType<Page['mainFrame']>)
        : page.mainFrame();
      const root = shadow ? "document.getElementById('host').shadowRoot" : 'document';
      const run = (code: string) =>
        target.evaluate(
          `(() => { const R = ${root}; const s = R.getElementById('s'); ${code} })()`,
        );
      for (const top of [200, 320]) {
        const act = `s.sheet.insertRule('#f{top:${top}px}', s.sheet.cssRules.length)`;
        await followsMove(page, target, run, `${where}, a move to ${top}`, act, framed);
        await page.waitForTimeout(400); // the observers are armed on the new place
      }
      await page.close();
    });
  });

  // #921: an iframe added after start is masked whole until its report. Its own script then posts its fields, and watches them.
  it('follows a move of a field in a frame that was pending', async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('https://**/*', async (route) => {
      const url = route.request().url();
      if (url.endsWith('/held.png')) {
        await held; // the child's `load` waits, so it stays pending until its script reports
        await route.fulfill({ body: '' });
        return;
      }
      await route.fulfill({
        contentType: 'text/html',
        body: url.includes('child.test')
          ? `<!doctype html><body style="margin:0"><style id="s">${BASE}</style>${FIELD}<img src="/held.png">`
          : '<!doctype html><body style="margin:0">',
      });
    });
    await page.goto('https://top.test/');
    await boot(page);
    await page.evaluate(() => {
      const frame = document.createElement('iframe');
      frame.style.cssText =
        'position:absolute;left:50px;top:80px;width:300px;height:500px;border:0';
      frame.src = 'https://child.test/';
      document.body.append(frame);
    });
    await expect.poll(() => page.frames().length).toBe(2);
    const child = page.frames()[1] as ReturnType<Page['mainFrame']>;
    await child.waitForSelector('#f', { state: 'attached' });
    await page.waitForTimeout(400);
    follows(await pushed(page), { top: 80, left: 50, right: 350, bottom: 580 }); // pending: the whole frame
    await child.addScriptTag({ content: frameShipped.code });
    await child.evaluate(() =>
      (window as unknown as { BugseeWebViewFrame: { launch(): void } }).BugseeWebViewFrame.launch(),
    );
    await page.waitForTimeout(600);
    follows(await pushed(page), { top: 90, left: 60, right: 160, bottom: 120 });
    await child.evaluate("document.getElementById('s').sheet.cssRules[0].style.top = '200px'");
    await page.waitForTimeout(SETTLE_MS);
    follows(await pushed(page), { top: 280, left: 60, right: 160, bottom: 310 });
    follows(await pulled(page), { top: 280, left: 60, right: 160, bottom: 310 });
    release();
    await page.close();
  });

  // #953: observers rebuilt under a scrolling document delay the mask, and each scroll event collects anyway.
  describe("while a sub-frame's own document scrolls", () => {
    const inner = `<body style="margin:0;height:1500px"><style id="s">${BASE}#f{top:150px}</style>${FIELD}`;
    const HOST = `<!doctype html><body style="margin:0"><iframe sandbox="allow-scripts" srcdoc="${attribute(inner)}" style="position:absolute;left:50px;top:80px;width:300px;height:200px;border:0"></iframe>`;
    /** The frame script booted with its observers and frame requests counted. */
    async function open(): Promise<{ page: Page; child: ReturnType<Page['mainFrame']> }> {
      const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
      await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
      await boot(page, HOST, false);
      const child = page.frames()[1] as ReturnType<Page['mainFrame']>;
      await child.evaluate(() => {
        const w = window as unknown as { __live: Set<unknown>; __asked: Set<number> };
        w.__live = new Set();
        const Real = window.IntersectionObserver;
        window.IntersectionObserver = class extends Real {
          override observe(target: Element): void {
            w.__live.add(this);
            super.observe(target);
          }
          override disconnect(): void {
            w.__live.delete(this);
            super.disconnect();
          }
        };
        w.__asked = new Set();
        const raf = window.requestAnimationFrame.bind(window);
        const cancel = window.cancelAnimationFrame.bind(window);
        window.requestAnimationFrame = (run) => {
          const id = raf((time) => {
            w.__asked.delete(id);
            run(time);
          });
          w.__asked.add(id);
          return id;
        };
        window.cancelAnimationFrame = (id) => {
          w.__asked.delete(id);
          cancel(id);
        };
      });
      await child.addScriptTag({ content: frameShipped.code });
      await child.evaluate(() =>
        (
          window as unknown as { BugseeWebViewFrame: { launch(): void } }
        ).BugseeWebViewFrame.launch(),
      );
      await page.waitForTimeout(600);
      return { page, child };
    }
    const live = (child: ReturnType<Page['mainFrame']>): Promise<number> =>
      child.evaluate(() => (window as unknown as { __live: Set<unknown> }).__live.size);
    const asked = (child: ReturnType<Page['mainFrame']>): Promise<number> =>
      child.evaluate(() => (window as unknown as { __asked: Set<number> }).__asked.size);
    /** `steps` scroll events 16 ms apart; answers the observers connected as seen from inside each. */
    const scroll = (child: ReturnType<Page['mainFrame']>, steps = 15, by = 2): Promise<number[]> =>
      child.evaluate(
        ({ count, px }) =>
          new Promise<number[]>((done) => {
            const seen: number[] = [];
            const look = (): void => {
              seen.push((window as unknown as { __live: Set<unknown> }).__live.size);
            };
            window.addEventListener('scroll', look);
            let n = 0;
            const step = (): void => {
              window.scrollBy(0, px);
              n += 1;
              if (n < count) {
                setTimeout(step, 16);
              } else {
                setTimeout(() => {
                  window.removeEventListener('scroll', look);
                  done(seen);
                }, 20);
              }
            };
            step();
          }),
        { count: steps, px: by },
      );
    const move = (child: ReturnType<Page['mainFrame']>): Promise<unknown> =>
      child.evaluate("document.getElementById('s').sheet.cssRules[0].style.left = '150px'");
    const fieldAt = async (child: ReturnType<Page['mainFrame']>): Promise<Area> => {
      const r = await child.evaluate(() => {
        const box = (document.getElementById('f') as HTMLElement).getBoundingClientRect();
        return { top: box.top, left: box.left, right: box.right, bottom: box.bottom };
      });
      return {
        top: r.top + 80,
        left: r.left + 50,
        right: r.right + 50,
        bottom: r.bottom + 80,
      };
    };
    const covered = async (page: Page, child: ReturnType<Page['mainFrame']>): Promise<void> => {
      const at = await fieldAt(child);
      // the last steps of a scroll are within the slack: they are told apart by a pull
      follows(await pushed(page), at, SLACK_PX);
      follows(await pulled(page), at);
    };

    it('observes nothing from the first event to the last, and observes again after it', async () => {
      const { page, child } = await open();
      const before = await live(child);
      expect(before).toBeGreaterThanOrEqual(2);
      const seen = await scroll(child);
      expect(seen.length).toBeGreaterThan(5);
      expect(seen.filter((n) => n !== 0).length).toBeLessThan(3); // (a stalled runner may end a hold)
      await page.waitForTimeout(400);
      expect(await live(child)).toBe(before);
      expect(await asked(child)).toBe(0);
      await move(child); // and it is watching: a later rule move
      await page.waitForTimeout(SETTLE_MS);
      await covered(page, child);
      await page.close();
    });

    it.each([
      ['during it', 'during', 100],
      ['right after it', 'after', 300],
      ['well after it', 'late', 400],
    ])('follows a rule move made %s', async (_name, when, within) => {
      const { page, child } = await open();
      if (when === 'during') {
        let over = false;
        const scrolling = scroll(child, 100, 1).then(() => {
          over = true;
        });
        await page.waitForTimeout(200);
        await move(child);
        // still scrolling, so only the edge the rule moved is compared: 50 (the frame) + 150
        await expect
          .poll(async () => Math.round((await pushed(page))[0]?.left ?? -1), {
            timeout: within * 10,
          })
          .toBe(200);
        expect(over).toBe(false);
        await scrolling;
      } else {
        await scroll(child);
        if (when === 'late') {
          await page.waitForTimeout(600);
        }
        await move(child);
        await page.waitForTimeout(within);
        const now = await fieldAt(child);
        expect((await pushed(page)).some((area) => covers(area, now))).toBe(true);
        await page.waitForTimeout(NARROW_MS);
        await covered(page, child);
      }
      await page.close();
    });

    it('posts at every step of a long scroll, observing nothing', async () => {
      const { page, child } = await open();
      const count = () =>
        page.evaluate(
          () =>
            (window as unknown as { __posts: string[] }).__posts.filter(
              (raw) => (JSON.parse(raw) as { k?: string }).k === 'secure',
            ).length,
        );
      const before = await count();
      const seen = await scroll(child, 100, 1); // the field stays inside the frame
      expect(seen.length).toBeGreaterThan(20);
      // a runner that stalls past the hold legitimately re-arms: a few such samples, not the run
      expect(seen.filter((n) => n !== 0).length).toBeLessThan(seen.length / 4);
      expect((await count()) - before).toBeGreaterThan(20);
      await page.waitForTimeout(SETTLE_MS);
      await covered(page, child);
      expect(await live(child)).toBeGreaterThanOrEqual(2);
      expect(await asked(child)).toBe(0);
      await page.close();
    });
  });

  // Step 2 (#913): the rule moves the frame element itself. The child's own watch is rooted at its document and sees nothing.
  describe('a frame element moved by a stylesheet edit', () => {
    const inner = (body: string) => attribute(`<body style="margin:0">${body}`);
    const RULE = '#i{position:absolute;left:50px;top:80px;width:300px;height:200px;border:0}';
    const host = (body: string, sandbox = 'allow-scripts') =>
      `<!doctype html><body style="margin:0"><style id="s">${RULE}</style><iframe id="i" sandbox="${sandbox}" srcdoc="${inner(body)}"></iframe>`;
    const move = "document.getElementById('s').sheet.cssRules[0].style.top = '300px'";
    const secure = (page: Page): Promise<number> =>
      page.evaluate(
        () =>
          (window as unknown as { __posts: string[] }).__posts.filter(
            (raw) => (JSON.parse(raw) as { k?: string }).k === 'secure',
          ).length,
      );

    it('posts its field once, where it went, with nothing from the child', async () => {
      const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
      await boot(page, host(`<style>${BASE}</style>${FIELD}`));
      await page.waitForTimeout(600);
      follows(await pushed(page), { top: 90, left: 60, right: 160, bottom: 120 });
      await page.evaluate(() => {
        const w = window as unknown as { __bubbles: number };
        w.__bubbles = 0;
        window.addEventListener('message', () => {
          w.__bubbles += 1;
        });
      });
      const before = await secure(page);
      await page.evaluate(move);
      await page.waitForTimeout(800);
      follows(await pushed(page), { top: 310, left: 60, right: 160, bottom: 340 });
      follows(await pulled(page), { top: 310, left: 60, right: 160, bottom: 340 });
      // old and new place, then the new alone once two frames have run (#1021)
      expect((await secure(page)) - before).toBe(2);
      expect(await page.evaluate('window.__bubbles')).toBe(0);
      await page.close();
    });

    // #962: while a `secure` is unanswered nothing more is posted; a late pull must still see the frame where it now is.
    it('answers a late pull with where it went under an unanswered signal, and posts its way back', async () => {
      const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
      await boot(page, host(`<style>${BASE}</style>${FIELD}`));
      await page.waitForTimeout(600);
      const before = await secure(page);
      const to = (top: number) =>
        `document.getElementById('s').sheet.cssRules[0].style.top = '${top}px'`;
      await page.evaluate(`window.__noNativePull = true; ${move}`);
      await page.waitForFunction(
        (n) =>
          (window as unknown as { __posts: string[] }).__posts.filter((raw) =>
            raw.includes('"k":"secure"'),
          ).length > n,
        before,
      );
      const sentAt = await page.evaluate(() => performance.now());
      await page.waitForTimeout(150); // the watch arms on the new place
      await page.evaluate(to(200));
      await page.waitForTimeout(100);
      const held = (await secure(page)) - before;
      const waited = (await page.evaluate(() => performance.now())) - sentAt;
      // past 500 ms the message is rightly sent again, so only a runner that stood still sees more than one
      if (waited < 400) expect(held).toBe(1);
      // where it now is, beside what was last known painted (#1021)
      expect((await pulled(page)).some((area) => Math.abs(area.top - 210) < 1)).toBe(true);
      await page.evaluate('window.__noNativePull = false');
      await page.waitForTimeout(200);
      const answered = await secure(page);
      await page.evaluate(move); // back to where the last message was sent from, not to what native holds
      await page.waitForTimeout(600);
      expect(await secure(page)).toBeGreaterThan(answered);
      await page.waitForTimeout(NARROW_MS);
      follows(await pushed(page), { top: 310, left: 60, right: 160, bottom: 340 });
      await page.close();
    });

    it('follows one masked whole, with no script in it', async () => {
      const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
      await boot(page, host(FIELD, ''), false);
      await page.waitForTimeout(600);
      follows(await pushed(page), { top: 80, left: 50, right: 350, bottom: 280 });
      await page.evaluate(move);
      await page.waitForTimeout(800);
      follows(await pushed(page), { top: 300, left: 50, right: 350, bottom: 500 });
      await page.close();
    });

    // #953: the frame watch is held while its own document scrolls, like the fields'.
    it('observes nothing while its document scrolls, and follows a move made after', async () => {
      const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
      await boot(
        page,
        `${host(`<style>${BASE}</style>${FIELD}`)}<div style="height:2000px"></div>`,
      );
      await page.waitForTimeout(600);
      const seen = await page.evaluate(
        () =>
          new Promise<number[]>((done) => {
            const w = window as unknown as { __observing: Set<unknown> };
            const counts: number[] = [];
            const look = (): void => {
              counts.push(w.__observing.size);
            };
            window.addEventListener('scroll', look);
            let n = 0;
            const step = (): void => {
              window.scrollBy(0, 1);
              n += 1;
              if (n < 30) {
                setTimeout(step, 16);
              } else {
                setTimeout(() => done(counts), 20);
              }
            };
            step();
          }),
      );
      expect(seen.length).toBeGreaterThan(10);
      expect(seen.filter((n) => n !== 0).length).toBeLessThan(3); // (a stalled runner may end a hold)
      await page.waitForTimeout(400);
      expect(
        await page.evaluate(
          () => (window as unknown as { __observing: Set<unknown> }).__observing.size,
        ),
      ).toBeGreaterThanOrEqual(2);
      await page.evaluate(move);
      await page.waitForTimeout(800);
      expect(await page.evaluate(() => window.scrollY)).toBe(30);
      // document coordinates: the same however far it scrolled
      follows(await pushed(page), { top: 310, left: 60, right: 160, bottom: 340 });
      await page.close();
    });

    it('observes no frame element without secure areas', async () => {
      const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
      await boot(page, host('<p>nothing here</p>'));
      await page.waitForTimeout(600);
      expect(
        await page.evaluate(() => (window as unknown as { __observers: number }).__observers),
      ).toBe(0);
      await page.close();
    });
  });

  it('follows a move in a quirks-mode page', async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await boot(page, `<body style="margin:0"><style id="s">${BASE}</style>${FIELD}`);
    expect(await page.evaluate(() => document.compatMode)).toBe('BackCompat');
    await page.evaluate("document.getElementById('s').sheet.cssRules[0].style.top = '200px'");
    await page.waitForTimeout(SETTLE_MS);
    expect(await pushed(page)).toEqual([expect.objectContaining({ top: 200 })]);
    await page.close();
  });

  it('posts a field moved by a rule while another field animates without end, during and after the sampling window', async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await boot(
      page,
      `<!doctype html><body style="margin:0"><style id="s">${BASE}@keyframes slide{to{transform:translateX(100px)}}#g{position:absolute;top:400px;left:10px}</style>${FIELD}<input type="password" id="g">`,
    );
    const run = (code: string) =>
      page.evaluate(`(() => { const s = document.getElementById('s'); ${code} })()`);
    await run("s.sheet.insertRule('#g{animation:slide 0.7s infinite alternate linear}', 0)");
    const moved = async (top: number) => {
      await run(`s.sheet.insertRule('#f{top:${top}px}', s.sheet.cssRules.length)`);
      await page.waitForTimeout(SETTLE_MS);
      const areas = await pushed(page);
      // the still field alone on its new place; the sliding one (top 400) may be listed where it just was too (#1021)
      expect(areas.filter((area) => area.top !== 400).map((area) => area.top)).toEqual([top]);
      expect(areas.filter((area) => area.top === 400).length).toBeGreaterThan(0);
    };
    await moved(200); // inside the motion window the animation opened
    await page.waitForTimeout(5500); // past its cap: the sampler has stopped, the animation has not
    await moved(300);
    await page.close();
  }, 30_000);

  it.each([
    1, 1.5, 3,
  ])('a still page goes quiet: no post and no layout read, at fractional positions, scale %s', async (deviceScaleFactor) => {
    const page = await browser.newPage({
      viewport: { width: 400, height: 600 },
      deviceScaleFactor,
    });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    const fields = [
      'top:10.3px;left:7.7px;width:100.5px;height:30.25px',
      'top:80.6px;left:20.4px;transform:scale(1.33) rotate(7deg)',
      'top:150.1px;left:380.9px;width:90.3px', // partly past the viewport
      'top:900.7px;left:10.2px', // below the fold
      'top:220.5px;left:30.5px;transform:translate(0.333px,0.667px)',
    ]
      .map((style) => `<input type="password" style="position:absolute;${style}">`)
      .join('');
    await boot(
      page,
      `<!doctype html><body style="margin:0">${fields}<div style="zoom:1.5;position:absolute;top:200px;left:3.3px"><input type="password" style="margin:5.5px"></div><div style="position:absolute;top:400px;left:11.7px;width:80.5px;height:20.5px;overflow:hidden;transform:scale(0.77)"><input type="password" style="margin-top:7.3px"></div>`,
    );
    await page.waitForTimeout(600);
    const idle = async () => {
      await page.evaluate(() => {
        const w = window as unknown as { __posts: string[]; __reads: number };
        w.__posts.length = 0;
        w.__reads = 0;
      });
      await page.waitForTimeout(1500);
      return page.evaluate(() => {
        const w = window as unknown as { __posts: string[]; __reads: number };
        // only the rects: other message kinds (logs, the SDK's own events) are not what is measured
        const rects = w.__posts.filter((raw) => (JSON.parse(raw) as { k?: string }).k === 'secure');
        return { posts: rects.length, reads: w.__reads };
      });
    };
    expect(await idle()).toEqual({ posts: 0, reads: 0 });
    // the plain observer, one a field, and one rebuild of the clipped one with its second: nothing rebuilding back and forth
    expect(
      await page.evaluate(() => (window as unknown as { __observers: number }).__observers),
    ).toBeLessThanOrEqual(12);
    // and the counters do count: a scroll reads and posts
    await page.evaluate(() => window.scrollTo(0, 37.5));
    await page.waitForTimeout(600);
    expect(
      await page.evaluate(() => (window as unknown as { __reads: number }).__reads),
    ).toBeGreaterThan(0);
    // the seven fields, each covered, and nothing else: a place a sub-pixel off may still be listed beside one (#1021)
    const pushedAreas = await pushed(page);
    const exact = await pulled(page);
    expect(exact).toHaveLength(7);
    for (const field of exact) {
      expect(pushedAreas.some((area) => covers(area, field))).toBe(true);
    }
    for (const area of pushedAreas) {
      expect(exact.some((field) => near(area, field, SLACK_PX))).toBe(true);
    }
    expect(await idle()).toEqual({ posts: 0, reads: 0 });
    if (engine.name === 'Chromium') {
      // a pinch zoom: the visual viewport moves, the layout does not
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2.3 });
      await page.waitForTimeout(600);
      expect(await idle()).toEqual({ posts: 0, reads: 0 });
    }
    await page.close();
  }, 30_000);

  const secureCount = (page: Page) =>
    page.evaluate(
      () =>
        (window as unknown as { __posts: string[] }).__posts.filter(
          (raw) => (JSON.parse(raw) as { k?: string }).k === 'secure',
        ).length,
    );
  const setTop = (page: Page, top: number) =>
    page.evaluate(`document.getElementById('s').sheet.cssRules[0].style.top = '${top}px'`);
  const tops = async (page: Page) => (await pushed(page)).map((area) => area.top);
  /** The last post is on `top`, or no more than `slack` px above it, and a pull answers it exactly. */
  const atTop = async (page: Page, top: number, slack = 0): Promise<void> => {
    const posted = await tops(page);
    // within the slack the old place may still be listed beside the new one (#1021)
    if (slack === 0) {
      expect(posted).toHaveLength(1);
    }
    expect(Math.min(...posted)).toBeGreaterThanOrEqual(top - slack);
    expect(Math.max(...posted)).toBeLessThanOrEqual(top);
    expect(posted).toContain(top);
    expect((await pulled(page)).map((area) => area.top)).toEqual([top]);
  };

  const WIDE = '<div style="width:900px;height:1px"></div>';
  it.skipIf(engine.name === 'Firefox').each([
    [
      'a mobile page wider than the screen',
      '<meta name="viewport" content="width=device-width,initial-scale=1">',
      WIDE,
      '',
    ],
    ['a mobile page with no viewport meta', '', '<div style="width:2000px;height:1px"></div>', ''],
    [
      'a mobile page that grows wider after the launch',
      '<meta name="viewport" content="width=device-width,initial-scale=1">',
      '',
      WIDE,
    ],
  ])(
    'follows small and large moves in %s',
    async (_name, meta, content, later) => {
      const context = await browser.newContext({
        viewport: { width: 400, height: 600 },
        isMobile: true,
        hasTouch: true,
      });
      const page = await context.newPage();
      await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
      await boot(
        page,
        `<!doctype html>${meta}<body style="margin:0"><style id="s">${BASE}</style>${FIELD}${content}`,
      );
      if (later !== '') {
        await page.evaluate((html) => document.body.insertAdjacentHTML('beforeend', html), later);
        await page.waitForTimeout(600);
      }
      for (const top of [14, 200]) {
        await setTop(page, top);
        await page.waitForTimeout(SETTLE_MS);
        await atTop(page, top, top === 14 ? SLACK_PX : 0);
      }
      await context.close();
    },
    30_000,
  );

  it.each([
    [400, 300, 400, 600],
    [400, 600, 600, 400],
    [400, 600, 400, 300],
  ])('follows a move after the viewport went from %sx%s to %sx%s', async (w1, h1, w2, h2) => {
    const page = await browser.newPage({ viewport: { width: w1, height: h1 } });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await boot(page, `<!doctype html><body style="margin:0"><style id="s">${BASE}</style>${FIELD}`);
    await page.setViewportSize({ width: w2, height: h2 });
    await page.waitForTimeout(500);
    for (const top of [14, 200]) {
      await setTop(page, top);
      await page.waitForTimeout(SETTLE_MS);
      await atTop(page, top, top === 14 ? SLACK_PX : 0);
    }
    await page.close();
  });

  it('follows a move in a quirks-mode page whose html and body both scroll', async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await boot(
      page,
      `<style>html,body{overflow:auto;margin:0}</style><body><style id="s">${BASE}</style>${FIELD}<div style="height:3000px"></div>`,
    );
    await setTop(page, 200);
    await page.waitForTimeout(SETTLE_MS);
    expect(await tops(page)).toEqual([200]);
    await page.close();
  });

  // a 100px field in a 100px box, 40% visible: a move that shows less of it, or more, crosses no fixed threshold
  it.each([95, 25, -35, -10])('follows a partly clipped field moved by %spx', async (by) => {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await boot(
      page,
      `<!doctype html><body style="margin:0"><style id="s">#f{position:absolute;top:60px;left:10px;width:100px;height:100px;box-sizing:border-box}#c{position:absolute;top:200px;left:0;width:300px;height:100px;overflow:hidden}</style><div id="c">${FIELD}</div>`,
    );
    await setTop(page, 60 + by);
    await page.waitForTimeout(SETTLE_MS);
    expect(await tops(page)).toEqual([260 + by]);
    await page.close();
  });

  // moves that stay on one side of half visible: no threshold but the field's own share sees them
  it.each([
    [60, -5],
    [80, -29],
    [90, -35],
    [40, -35],
  ])('follows a clipped field at %spx sliding into view by %spx', async (from, by) => {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await boot(
      page,
      `<!doctype html><body style="margin:0"><style id="s">#f{position:absolute;top:${from}px;left:10px;width:100px;height:100px;box-sizing:border-box}#c{position:absolute;top:200px;left:0;width:300px;height:100px;overflow:hidden}</style><div id="c">${FIELD}</div>`,
    );
    await setTop(page, from + by);
    await page.waitForTimeout(SETTLE_MS);
    const now = 200 + from + by;
    const posted = await tops(page);
    // a move within the slack may leave the old place listed beside the new one (#1021); what shows of the field starts at the box's top
    // every case slides up, so an old place lies below the new one
    expect(Math.min(...posted)).toBe(now);
    expect(Math.max(...posted)).toBeLessThanOrEqual(now + (Math.abs(by) > SLACK_PX ? 0 : SLACK_PX));
    expect((await pulled(page)).map((area) => area.top)).toEqual([now]);
    await page.close();
  });

  it('follows a move after the clip around a field grew', async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await boot(
      page,
      `<!doctype html><body style="margin:0"><style id="s">#f{position:absolute;top:60px;left:10px;width:100px;height:100px;box-sizing:border-box}#c{position:absolute;top:200px;left:0;width:300px;height:100px;overflow:hidden}</style><div id="c">${FIELD}</div>`,
    );
    await page.evaluate("document.getElementById('s').sheet.cssRules[1].style.height = '130px'");
    await page.waitForTimeout(600);
    await setTop(page, 70);
    await page.waitForTimeout(SETTLE_MS);
    expect(await tops(page)).toEqual([270]);
    await page.close();
  });

  it('follows a clipped field moved along the edge that clips it', async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await boot(
      page,
      `<!doctype html><body style="margin:0"><style id="s">#f{position:absolute;top:60px;left:10px;width:100px;height:100px;box-sizing:border-box}#c{position:absolute;top:200px;left:0;width:300px;height:100px;overflow:hidden}</style><div id="c">${FIELD}</div>`,
    );
    await page.evaluate("document.getElementById('s').sheet.cssRules[0].style.left = '60px'");
    await page.waitForTimeout(SETTLE_MS);
    expect((await pushed(page))[0]?.left).toBe(60);
    await page.close();
  });

  it('builds a bounded number of observers for a clip that changes on every frame', async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await boot(
      page,
      `<!doctype html><body style="margin:0"><style id="s">#f{position:absolute;top:60px;left:10px;width:100px;height:100px;box-sizing:border-box}#c{position:absolute;top:200px;left:0;width:300px;height:100px;overflow:hidden}</style><div id="c">${FIELD}</div>`,
    );
    const built = () =>
      page.evaluate(() => (window as unknown as { __observers: number }).__observers);
    const before = await built();
    const posts = await secureCount(page);
    // 2 s of frames, the clip going between 70% and 100% of the field's visible part; the field stays
    await page.evaluate(
      () =>
        new Promise<void>((done) => {
          const rule = (document.getElementById('s') as HTMLStyleElement).sheet
            ?.cssRules[1] as CSSStyleRule;
          let frame = 0;
          const step = (): void => {
            rule.style.height = `${71 + (frame % 29)}px`;
            if (++frame < 120) requestAnimationFrame(step);
            else done();
          };
          requestAnimationFrame(step);
        }),
    );
    await page.waitForTimeout(600);
    // four corrections of the rect, two observers each
    expect((await built()) - before).toBeLessThanOrEqual(8);
    expect((await secureCount(page)) - posts).toBe(0);
    await page.close();
  }, 30_000);

  // A page that sizes a field from its own ResizeObserver must not get "loop completed with undelivered notifications" because of us.
  it.each([
    [
      'pads the field when a button beside it grows',
      "new ResizeObserver(() => { f.style.paddingRight = a.offsetWidth + 'px'; }).observe(a)",
      "a.textContent = 'Hide the password'",
    ],
    [
      'widens the field from a deeper element',
      "new ResizeObserver(() => { f.style.width = 100 + a.offsetWidth + 'px'; }).observe(deep)",
      "deep.style.height = '7px'",
    ],
    [
      'adds a field from the callback',
      "new ResizeObserver(() => { if (a.offsetWidth > 60) box.append(Object.assign(document.createElement('input'), { type: 'password' })); }).observe(a)",
      "a.textContent = 'Hide the password'",
    ],
  ])('raises no error on a page whose ResizeObserver %s', async (_name, setup, act) => {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await boot(
      page,
      `<!doctype html><body style="margin:0"><div id="box" style="position:relative;height:200px"><input id="f" type="password" style="box-sizing:border-box;width:200px;height:30px"><button id="a" style="position:absolute;left:250px">Show</button><div><div><div id="deep" style="height:5px"></div></div></div></div>`,
    );
    const ids =
      "const [f, a, box, deep] = ['f','a','box','deep'].map((id) => document.getElementById(id));";
    await page.evaluate(
      `window.__errors = []; addEventListener('error', (e) => window.__errors.push(e.message)); { ${ids} ${setup} }`,
    );
    await page.waitForTimeout(500);
    await page.evaluate(`{ ${ids} ${act} }`);
    await page.waitForTimeout(600);
    expect(await page.evaluate('window.__errors')).toEqual([]);
    await page.close();
  });

  it('adds no post and no read to a scroll driven by script, frame by frame', async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await boot(
      page,
      `<!doctype html><body style="margin:0"><style id="s">${BASE}</style>${FIELD}<div style="height:3000px"></div>`,
    );
    const before = await secureCount(page);
    await page.evaluate(
      () =>
        new Promise<void>((done) => {
          let left = 60;
          const step = (): void => {
            window.scrollBy(0, 7);
            if (--left > 0) requestAnimationFrame(step);
            else done();
          };
          requestAnimationFrame(step);
        }),
    );
    await page.waitForTimeout(500);
    // one per scroll event: at most one a step
    expect((await secureCount(page)) - before).toBeLessThanOrEqual(60);
    // and a move right after the scroll is still seen
    await setTop(page, 900);
    await page.waitForTimeout(SETTLE_MS);
    expect(await tops(page)).toEqual([900]); // document coordinates
    await page.close();
  });

  const MOBILE = '<meta name="viewport" content="width=device-width,initial-scale=1">';
  // Firefox has no mobile emulation
  it.skipIf(engine.name === 'Firefox').each([
    ['a rotation', { width: 600, height: 400 }],
    ['a keyboard opening', { width: 400, height: 320 }],
  ])(
    'follows a move on a phone after %s, and after it is undone',
    async (_name, size) => {
      const context = await browser.newContext({
        viewport: { width: 400, height: 600 },
        isMobile: true,
        hasTouch: true,
      });
      const page = await context.newPage();
      await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
      await boot(
        page,
        `<!doctype html>${MOBILE}<body style="margin:0"><style id="s">${BASE}</style>${FIELD}`,
      );
      let top = 10;
      for (const viewport of [size, { width: 400, height: 600 }]) {
        await page.setViewportSize(viewport);
        await page.waitForTimeout(500);
        for (const by of [4, 100]) {
          top += by;
          await setTop(page, top);
          await page.waitForTimeout(SETTLE_MS);
          await atTop(page, top, by === 4 ? SLACK_PX : 0);
        }
      }
      await context.close();
    },
    30_000,
  );

  it.each([0.75, 1.5])('follows a move in a page zoomed to %s', async (zoom) => {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await boot(
      page,
      `<!doctype html><html style="zoom:${zoom}"><body style="margin:0"><style id="s">${BASE}</style>${FIELD}`,
    );
    for (const top of [14, 200]) {
      await setTop(page, top);
      await page.waitForTimeout(SETTLE_MS);
      const rect = await page.evaluate(
        () => document.getElementById('f')?.getBoundingClientRect().top,
      );
      // the large move gives its old place back
      if (top === 200) {
        expect(await tops(page)).toHaveLength(1);
      }
      const above = (rect as number) - ((await tops(page))[0] as number);
      expect(above).toBeGreaterThan(-1);
      expect(above).toBeLessThan(top === 14 ? SLACK_PX + 1 : 1);
      expect(
        Math.abs(((await pulled(page))[0]?.top ?? Number.NaN) - (rect as number)),
      ).toBeLessThan(1);
    }
    await page.close();
  });

  it.runIf(engine.name === 'Chromium')('follows a move while pinch zoomed', async () => {
    const context = await browser.newContext({
      viewport: { width: 400, height: 600 },
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await boot(
      page,
      `<!doctype html>${MOBILE}<body style="margin:0"><style id="s">${BASE}</style>${FIELD}`,
    );
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2.3 });
    await page.waitForTimeout(500);
    for (const top of [14, 200]) {
      await setTop(page, top);
      await page.waitForTimeout(SETTLE_MS);
      await atTop(page, top, top === 14 ? SLACK_PX : 0);
    }
    await context.close();
  });

  it('pays nothing for an endless animation elsewhere on the page, past the sampling window', async () => {
    const page = await browser.newPage({ viewport: { width: 400, height: 600 } });
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await boot(
      page,
      `<!doctype html><body style="margin:0"><style id="s">${BASE}@keyframes slide{to{transform:translateX(100px)}}#g{position:absolute;top:400px;left:10px;width:50px;height:50px}</style>${FIELD}<div id="g">x</div>`,
    );
    await page.evaluate(
      "document.getElementById('s').sheet.insertRule('#g{animation:slide 0.7s infinite alternate linear}', 0)",
    );
    await page.waitForTimeout(6000);
    const before = await secureCount(page);
    await page.evaluate(() => {
      (window as unknown as { __reads: number }).__reads = 0;
    });
    await page.waitForTimeout(1500);
    expect((await secureCount(page)) - before).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __reads: number }).__reads)).toBe(0);
    await page.close();
  }, 30_000);

  it('creates no IntersectionObserver on a page without secure fields', async () => {
    const page = await browser.newPage();
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await boot(page, '<!doctype html><body><input type="text"><div style="height:2000px">x</div>');
    await page.evaluate(() => window.scrollTo(0, 100));
    await page.waitForTimeout(400);
    // The launch pins the constructor, so the count is of the wrapper the bundle saw at load.
    expect(
      await page.evaluate(() => (window as unknown as { __observers: number }).__observers),
    ).toBe(0);
    await page.evaluate(() =>
      document.body.append(Object.assign(document.createElement('input'), { type: 'password' })),
    );
    await page.waitForTimeout(400);
    expect(
      await page.evaluate(() => (window as unknown as { __observers: number }).__observers),
    ).toBeGreaterThan(0);
    await page.close();
  });
});
