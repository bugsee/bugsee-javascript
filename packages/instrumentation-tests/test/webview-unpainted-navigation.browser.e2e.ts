// REAL-BROWSER e2e for #965: while an iframe navigates, the engine keeps the OLD document's pixels on screen until the NEW one has painted, so the
// frame stays masked whole until then. A document existing, parsed or reporting is not enough. Chromium, Firefox and WebKit (headless).
//
// The new document is held unpainted by a render-blocking stylesheet the server answers only when the test says so: what `snapshot()` answers
// (what native masks) is read all through that time, then the stylesheet is released and the mask must narrow to the new document's field.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, firefox, type Page, webkit } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
] as const;

const FIELD = (top: number) =>
  `<input type="password" style="position:absolute;left:20px;top:${top}px;width:100px;height:30px;box-sizing:border-box;border:0;padding:0">`;
const BODY_OPEN = '<!doctype html><body style="margin:0">';
/** Red all over: a picture of it left on screen can be told from the new one. */
const OLD = `<!doctype html><body style="margin:0;background:#f00">${FIELD(20)}`;
/** A new document that never finishes loading: a field and nothing to count as paint, then an image that never comes, or a response that never ends. */
const HANGING = `${BODY_OPEN}${FIELD(180)}<img src="/hang" style="display:none">`;
const STREAM = `${BODY_OPEN}${FIELD(180)}${' '.repeat(4096)}`;
/** The new document: parsed to the end, its field in another place, and nothing painted while `/held.css` is unanswered. */
const NEW = `<!doctype html><link rel="stylesheet" href="/held.css"><body style="margin:0">${FIELD(180)}`;
const STYLE = 'position:absolute;left:50px;top:80px;width:300px;height:300px;border:0';

/** The iframe sits at (50, 80), border-free. */
const WHOLE = expect.objectContaining({ top: 80, left: 50, bottom: 380, right: 350 });
const OLD_FIELD = expect.objectContaining({ top: 100, left: 70, bottom: 130, right: 170 });
const NEW_FIELD = expect.objectContaining({ top: 260, left: 70, bottom: 290, right: 170 });

/**
 * The page is at `127.0.0.1`; "other" is `localhost`, another SITE. `script` says whether the frame runs the sub-frame script (as native injects
 * it into every frame) or the parent reads it itself, which it can only do for its own origin.
 */
const CASES = [
  { name: 'A: scripted frame, same origin', from: 'own', to: 'own', script: true },
  { name: 'B: scripted frame, to another site', from: 'own', to: 'other', script: true },
  { name: 'C: scripted frame, inside another site', from: 'other', to: 'other', script: true },
  { name: 'a frame the parent reads itself, same origin', from: 'own', to: 'own', script: false },
] as const;

describe.each(ENGINES)('a navigating frame stays masked until painted - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let frameCode: Shipped;
  let browser: Browser;
  let page: Page;
  let server: Server;
  const origins = { own: '', other: '' };
  let held: ServerResponse[] = [];

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-unpainted-'));
    full = await buildShipped(outDir);
    frameCode = await buildShipped(outDir, FRAME_NAME);
    server = createServer((req, res) => {
      const path = (req.url as string).split('?')[0];
      if (path === '/hang') {
        held.push(res);
        return;
      }
      if (path === '/held.css') {
        held.push(res);
        return;
      }
      res.setHeader('content-type', 'text/html');
      res.setHeader('cache-control', 'no-store');
      // fixed documents only (never reflect the request)
      if (path === '/stream') {
        res.write(STREAM);
        held.push(res);
        return;
      }
      res.end(
        path === '/old' || path === '/plain'
          ? OLD
          : path === '/new' || path === '/late'
            ? NEW
            : path === '/hanging'
              ? HANGING
              : BODY_OPEN,
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    origins.own = `http://127.0.0.1:${port}`;
    origins.other = `http://localhost:${port}`;
    browser = await engine.launch();
  }, 180_000);
  afterEach(async () => {
    await page?.close();
    for (const r of held.splice(0)) r.destroy();
  });
  afterAll(async () => {
    await browser?.close();
    server?.closeAllConnections();
    await new Promise((r) => server?.close(r));
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  const pulled = async (): Promise<unknown[]> =>
    JSON.parse(
      await page.evaluate(() =>
        (
          window as unknown as { __bugsee_bridge: { snapshot(): string } }
        ).__bugsee_bridge.snapshot(),
      ),
    ) as unknown[];

  /** A page with the bundle launched and one iframe on the old document, its field masked. */
  const open = async (from: 'own' | 'other', script: boolean): Promise<void> => {
    held = [];
    page = await browser.newPage({ viewport: { width: 420, height: 420 } });
    if (script) {
      await page.addInitScript(
        // `/late` gets its script from the test, after the document is there; `/plain` never has one
        `if (window !== window.top && location.protocol !== 'about:' && location.pathname !== '/late' && location.pathname !== '/plain') {\n${frameCode.code}\n;BugseeWebViewFrame.launch();\nwindow.__frameScript = true;\n}`,
      );
    }
    await page.goto(`${origins.own}/`);
    await page.evaluate(() => {
      (window as unknown as { BugseeBridge: unknown }).BugseeBridge = { post: () => {} };
    });
    await page.addScriptTag({ content: full.code });
    await page.evaluate(
      ([src, style]) => {
        (
          window as unknown as { BugseeWebView: { launch(t: string, o: unknown): void } }
        ).BugseeWebView.launch('app-token', {
          transport: 'android',
          controlNonce: 'control-nonce-1234567890',
          captureNonce: 'capture-nonce-1234567890',
          captureNetwork: false,
        });
        const frame = document.createElement('iframe');
        frame.id = 'f';
        frame.style.cssText = style as string;
        frame.src = src as string;
        document.body.appendChild(frame);
      },
      [`${origins[from]}/old`, STYLE],
    );
    await expect.poll(pulled, { timeout: 10_000 }).toEqual([OLD_FIELD]);
  };

  const newScript = async (): Promise<unknown> =>
    page
      .frames()
      .find((frame) => frame.url().endsWith('/new'))
      ?.evaluate('window.__frameScript === true');

  it.each(CASES)('$name', async ({ from, to, script }) => {
    await open(from, script);
    await page.evaluate((src) => {
      (document.getElementById('f') as HTMLIFrameElement).src = src;
    }, `${origins[to]}/new`);
    // the new document has been parsed this far: it asked for its stylesheet, and cannot paint until it gets it
    await expect.poll(() => held.length, { timeout: 10_000 }).toBeGreaterThan(0);

    // ...and has painted nothing: the precondition of every answer below
    const paints = async (): Promise<number> =>
      (await page
        .frames()
        .find((frame) => frame.url().endsWith('/new'))
        ?.evaluate(() => performance.getEntriesByType('paint').length)) ?? -1;
    await expect.poll(paints, { timeout: 10_000 }).toBe(0); // (Playwright learns the new URL a little later)
    // ...and its script, where it has one, is running: without its report the old mask alone would pass
    if (script) await expect.poll(newScript, { timeout: 10_000 }).toBe(true);

    // every answer native could read while the old document may still be on screen
    const answers: unknown[][] = [];
    // (past the bound of a document that never loads: it must not end one whose rendering is blocked, where no frame runs)
    for (let i = 0; i < 35; i++) {
      await page.waitForTimeout(100);
      answers.push(await pulled());
    }
    expect(await paints()).toBe(0);
    for (const answer of answers) {
      expect(answer).toContainEqual(WHOLE);
    }

    // painted: the mask narrows to the new document's field
    for (const response of held.splice(0)) {
      response.writeHead(200, { 'content-type': 'text/css' }).end('html{}');
    }
    await expect.poll(pulled, { timeout: 10_000 }).toEqual([NEW_FIELD]);
  });

  /** Recorded on an Android 14 phone: the old field whole and unmasked in two pictures this far apart, the frame leaving for an empty page. */
  const RECORDED_GAP_MS = 79;

  it.each([
    { name: 'an empty page, scripted frame', target: 'empty', script: true },
    { name: 'an empty page, read by the parent', target: 'empty', script: false },
    { name: 'about:blank', target: 'blank', script: true },
  ])('a reused frame leaving for $name stays masked longer than the gap recorded on a phone', async ({
    target,
    script,
  }) => {
    await open('own', script);
    // pulled inside the page, every few ms, from the moment the navigation is asked for
    const samples = await page.evaluate(
      (src) =>
        new Promise<Array<[number, string]>>((resolve) => {
          const bridge = (window as unknown as { __bugsee_bridge: { snapshot(): string } })
            .__bugsee_bridge;
          const out: Array<[number, string]> = [];
          const start = performance.now();
          (document.getElementById('f') as HTMLIFrameElement).src = src;
          const timer = setInterval(() => {
            const at = performance.now() - start;
            out.push([at, bridge.snapshot()]);
            if (at > 2000) {
              clearInterval(timer);
              resolve(out);
            }
          }, 5);
        }),
      target === 'blank' ? 'about:blank' : `${origins.own}/empty`,
    );
    /** The old field is covered by the whole frame or by its own rectangle. */
    const covers = (raw: string): boolean => {
      const areas = JSON.parse(raw) as unknown[];
      return [WHOLE, OLD_FIELD].some((area) =>
        areas.some((a) => (area as { asymmetricMatch(v: unknown): boolean }).asymmetricMatch(a)),
      );
    };
    // counted from the first answer that shows the old document leaving, not from the request: a slow navigation must not pass by itself
    const isOldField = (raw: string): boolean => {
      const areas = JSON.parse(raw) as unknown[];
      return (
        areas.length === 1 &&
        (OLD_FIELD as unknown as { asymmetricMatch(v: unknown): boolean }).asymmetricMatch(areas[0])
      );
    };
    const left = samples.find(([, raw]) => !isOldField(raw)) as [number, string];
    const lifted = samples.find(([, raw]) => !covers(raw)) as [number, string];
    expect(lifted[0] - left[0]).toBeGreaterThan(RECORDED_GAP_MS);
    expect(JSON.parse((samples.at(-1) as [number, string])[1])).toEqual([]);
  });

  /** Whether the picture shows the old, red document inside the frame. */
  const oldPicture = async (): Promise<boolean> => {
    const png = (await page.screenshot()).toString('base64');
    return page.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d') as CanvasRenderingContext2D;
      context.drawImage(image, 0, 0);
      const [red, green] = context.getImageData(250, 200, 1, 1).data as unknown as number[];
      return (red as number) > 200 && (green as number) < 50;
    }, png);
  };

  // A hanging image, a long poll, a stream: `load` never comes, and no engine need make a paint entry for a field alone.
  describe.each(['/hanging', '/stream'])('a new document at %s', (path) => {
    it.each(CASES)('$name is masked by field again, some 2 s after its frames ran', async ({
      from,
      to,
      script,
    }) => {
      await open(from, script);
      expect(await oldPicture()).toBe(true); // the measure sees the old document
      const samples = await page.evaluate(
        (src) =>
          new Promise<Array<[number, string]>>((resolve) => {
            const bridge = (window as unknown as { __bugsee_bridge: { snapshot(): string } })
              .__bugsee_bridge;
            const out: Array<[number, string]> = [];
            const start = performance.now();
            (document.getElementById('f') as HTMLIFrameElement).src = src;
            const timer = setInterval(() => {
              const at = performance.now() - start;
              const answer = bridge.snapshot();
              out.push([at, answer]);
              // ends as soon as the frame is narrowed, so the picture is taken then
              const areas = JSON.parse(answer) as Array<{ top: number; bottom: number }>;
              const done = areas.length === 1 && areas[0]?.top === 260;
              if (done || at > 6000) {
                clearInterval(timer);
                resolve(out);
              }
            }, 20);
          }),
        `${origins[to]}${path}`,
      );
      expect(await oldPicture()).toBe(false);
      const has = (raw: string, area: unknown): boolean =>
        (JSON.parse(raw) as unknown[]).some((a) =>
          (area as { asymmetricMatch(v: unknown): boolean }).asymmetricMatch(a),
        );
      // every answer masks the old field's place or the whole frame, until the one that masks the new field
      const narrowed = samples.findIndex(([, raw]) => has(raw, NEW_FIELD) && !has(raw, WHOLE));
      expect(narrowed, 'the frame did not stay whole').toBeGreaterThan(-1);
      for (const [, raw] of samples.slice(0, narrowed)) {
        expect(has(raw, WHOLE) || has(raw, OLD_FIELD)).toBe(true);
      }
      const [at] = samples[narrowed] as [number, string];
      // Chromium makes a paint entry for a field alone, and is narrowed as soon as it has; the others only through the bound
      if (engine.name !== 'Chromium') expect(at).toBeGreaterThan(2000);
      expect(at).toBeLessThan(4500);
      expect(await pulled()).toEqual([NEW_FIELD]);
    });
  });

  it('a parent that looks before the new script has reported does not lift the cover', async () => {
    await open('own', true);
    await page.evaluate((src) => {
      (document.getElementById('f') as HTMLIFrameElement).src = src;
    }, `${origins.own}/late`);
    await expect.poll(() => held.length, { timeout: 10_000 }).toBeGreaterThan(0);
    const newFrame = () => page.frames().find((frame) => frame.url().endsWith('/late'));
    await expect.poll(() => newFrame() !== undefined, { timeout: 10_000 }).toBe(true);

    // the parent reconciles its frames (another one loads) while the new document has said nothing
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const other = document.createElement('iframe');
          other.style.cssText = 'position:absolute;left:0;top:0;width:10px;height:10px;border:0';
          other.onload = () => resolve();
          other.src = '/other';
          document.body.appendChild(other);
        }),
    );
    const before: unknown[][] = [];
    for (let i = 0; i < 5; i++) {
      await page.waitForTimeout(100);
      before.push(await pulled());
    }
    for (const answer of before.splice(0)) {
      expect(answer, 'before the new script has reported').toContainEqual(WHOLE);
    }
    // ...then its script starts and reports, still unpainted
    await newFrame()?.evaluate(`${frameCode.code}\n;BugseeWebViewFrame.launch();`);
    for (let i = 0; i < 5; i++) {
      await page.waitForTimeout(100);
      before.push(await pulled());
    }
    expect(await newFrame()?.evaluate(() => performance.getEntriesByType('paint').length)).toBe(0);
    for (const answer of before) {
      expect(answer).toContainEqual(WHOLE);
    }
    for (const response of held.splice(0)) {
      response.writeHead(200, { 'content-type': 'text/css' }).end('html{}');
    }
    await expect.poll(pulled, { timeout: 10_000 }).toContainEqual(NEW_FIELD);
    await expect.poll(async () => (await pulled()).length, { timeout: 10_000 }).toBe(1);
  });

  // The old document was never heard from (another origin, no script of ours): the frame is masked whole for it, and must stay so.
  it.each([
    { name: 'a script-less frame', sandbox: null, silent: false, early: false },
    { name: 'a sandboxed frame', sandbox: '', silent: false, early: false },
    {
      name: 'a frame that was there before the SDK, under maskSilentFrames',
      sandbox: null,
      silent: true,
      early: true,
    },
  ])('$name leaving for a document with the script stays masked until that one painted', async ({
    sandbox,
    silent,
    early,
  }) => {
    held = [];
    page = await browser.newPage({ viewport: { width: 420, height: 420 } });
    await page.addInitScript(
      `if (window !== window.top && location.protocol !== 'about:' && location.pathname !== '/plain') {\n${frameCode.code}\n;BugseeWebViewFrame.launch();\nwindow.__frameScript = true;\n}`,
    );
    await page.goto(`${origins.own}/`);
    const add = () =>
      page.evaluate(
        ([src, style, box]) =>
          new Promise<void>((resolve) => {
            const frame = document.createElement('iframe');
            frame.id = 'f';
            frame.style.cssText = style as string;
            if (box !== null) frame.setAttribute('sandbox', box as string);
            frame.onload = () => resolve();
            frame.src = src as string;
            document.body.appendChild(frame);
          }),
        [`${origins.other}/plain`, STYLE, sandbox],
      );
    if (early) await add();
    await page.evaluate(() => {
      (window as unknown as { BugseeBridge: unknown }).BugseeBridge = { post: () => {} };
    });
    await page.addScriptTag({ content: full.code });
    await page.evaluate((maskSilentFrames) => {
      (
        window as unknown as { BugseeWebView: { launch(t: string, o: unknown): void } }
      ).BugseeWebView.launch('app-token', {
        transport: 'android',
        controlNonce: 'control-nonce-1234567890',
        captureNonce: 'capture-nonce-1234567890',
        captureNetwork: false,
        maskSilentFrames,
      });
    }, silent);
    if (!early) await add();
    await expect.poll(pulled, { timeout: 10_000 }).toEqual([WHOLE]);

    await page.evaluate((src) => {
      const frame = document.getElementById('f') as HTMLIFrameElement;
      if (frame.hasAttribute('sandbox'))
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
      frame.src = src;
    }, `${origins.other}/new`);
    await expect.poll(() => held.length, { timeout: 10_000 }).toBeGreaterThan(0);
    await expect.poll(newScript, { timeout: 10_000 }).toBe(true);
    expect(
      await page
        .frames()
        .find((frame) => frame.url().endsWith('/new'))
        ?.evaluate(() => performance.getEntriesByType('paint').length),
    ).toBe(0);
    for (let i = 0; i < 10; i++) {
      await page.waitForTimeout(100);
      expect(await pulled()).toContainEqual(WHOLE);
    }
    for (const response of held.splice(0)) {
      response.writeHead(200, { 'content-type': 'text/css' }).end('html{}');
    }
    await expect.poll(pulled, { timeout: 10_000 }).toEqual([NEW_FIELD]);
  });
});
