// REAL-BROWSER e2e for issue #379: with canvas recorded at every-draw-call fidelity (`sampling.canvas: 'all'`)
// the recorder must not emit ANY canvas mutation for a BLOCKED canvas, property SETTERS included
// (`ctx.fillStyle = …`, `ctx.font = …`; the draw METHODS were always suppressed). The block can come from
// `blockSelector` (which `blockAllCanvas` becomes), from `blockClass`, or from a blocked ANCESTOR. An unblocked
// canvas is the CONTROL: it must still record both its setters and its draw calls, so a harness that sees
// nothing cannot pass vacuously. Runs on Chromium, Firefox and WebKit.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { JSONStringify, ObjectValues } from '@bugsee/util';
import { build } from 'esbuild';
import { type Browser, chromium, firefox, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const scenarioPath = fileURLToPath(
  new URL('../app/replay-canvas-blocked-scenario.ts', import.meta.url),
);

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }), webglOptional: false },
  // Linux CI's headless Firefox has no usable WebGL (getContext('webgl') is null): that one engine may skip the
  // WebGL case. Chromium and WebKit must provide it, so a missing context fails loudly there.
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }), webglOptional: true },
  { name: 'WebKit', launch: () => webkit.launch(), webglOptional: false }, // headless by default
];

// Test a CANDIDATE rrweb record bundle (e.g. the pre-fix one, to prove this suite fails on it) without touching the
// install: `E2E_RRWEB_RECORD_BUNDLE=/path/to/record.js pnpm test:e2e replay-canvas-blocked`.
const recordBundleOverride = process.env.E2E_RRWEB_RECORD_BUNDLE;

async function bundleScenario(): Promise<string> {
  const result = await build({
    ...(recordBundleOverride ? { alias: { '@bugsee/rrweb-record': recordBundleOverride } } : {}),
    entryPoints: [scenarioPath],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    write: false,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const out = result.outputFiles[0];
  if (out === undefined) throw new Error('esbuild produced no output');
  return out.text;
}

const INDEX = `<!doctype html><html><head><title>replay canvas blocked e2e</title></head><body>
<canvas id="open" width="40" height="40"></canvas>
<canvas id="bySelector" class="sel" width="40" height="40"></canvas>
<canvas id="byClass" class="blk" width="40" height="40"></canvas>
<div id="wrap"><canvas id="byAncestor" width="40" height="40"></canvas></div>
<canvas id="glOpen" width="40" height="40"></canvas>
<canvas id="glBlocked" class="sel" width="40" height="40"></canvas>
<script src="/scenario.js"></script></body></html>`;

async function startPageServer(
  script: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    if ((req.url ?? '/').startsWith('/scenario.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(script);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(INDEX);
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

interface Rc {
  events: unknown[];
  start(options: Record<string, unknown>): void;
}

// Each 2D canvas gets its OWN colour and font family, so what reached the events is attributable to a canvas
// by VALUE (a blocked element is serialized without its attributes, so node ids cannot be matched back to a
// canvas). `byAncestor` sits under a wrapper that is UNBLOCKED when recording starts and gets the block class
// only afterwards: a canvas under an ALREADY-blocked ancestor is never serialized (no mirror id), so it could
// never leak and would prove nothing. Here it keeps its mirror id and only the ancestor check can stop it.
const MARKS: Record<string, { color: string; family: string }> = {
  open: { color: '#c0ffee', family: 'FaceOpen' },
  bySelector: { color: '#5e1ec7', family: 'FaceBySelector' },
  byClass: { color: '#c1a550', family: 'FaceByClass' },
  byAncestor: { color: '#a9ce57', family: 'FaceByAncestor' },
};

describe.each(ENGINES)('blocked canvas setters (#379) - real $name', (engine) => {
  let browser: Browser;
  let server: { url: string; close: () => Promise<void> };
  let page: Page;

  beforeAll(async () => {
    server = await startPageServer(await bundleScenario());
    browser = await engine.launch();
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  /**
   * Record with `sampling.canvas: 'all'`, draw on every canvas, and return the emitted events as JSON text.
   * `control: false` when the options block every canvas, so no canvas event is due to arrive.
   */
  async function recordAndDraw(
    options: Record<string, unknown>,
    { control = true } = {},
  ): Promise<{ dump: string; glOpen: boolean; glBlocked: boolean }> {
    page = await browser.newPage();
    await page.goto(server.url);
    await page.evaluate((o) => (window as unknown as { __rc: Rc }).__rc.start(o), {
      recordCanvas: true,
      sampling: { canvas: 'all' },
      ...options,
    });
    // let rrweb finish the full snapshot and hook the canvases before the page draws
    await page.waitForTimeout(300);
    // block the wrapper only now (see MARKS)
    await page.evaluate(() => document.getElementById('wrap')?.classList.add('blk'));
    await page.waitForTimeout(100);
    const gl = await page.evaluate((marks) => {
      for (const [id, m] of Object.entries(marks)) {
        const ctx = (document.getElementById(id) as HTMLCanvasElement).getContext('2d')!;
        ctx.fillStyle = m.color;
        ctx.font = `13px ${m.family}`;
        ctx.fillRect(0, 0, 20, 20);
      }
      // the SAME setter on both WebGL canvases with different values, so a recorded one is attributable
      const set = (id: string, value: string): boolean => {
        const ctx = (document.getElementById(id) as HTMLCanvasElement).getContext('webgl');
        if (!ctx || !('drawingBufferColorSpace' in ctx)) return false;
        (ctx as unknown as Record<string, string>).drawingBufferColorSpace = value;
        ctx.clearColor(0.1, 0.2, 0.3, 1);
        return true;
      };
      return { glOpen: set('glOpen', 'display-p3'), glBlocked: set('glBlocked', 'srgb') };
    }, MARKS);
    // A draw reaches `emit` a timer and then an animation frame later (rrweb's 2D observer and its flusher), and a busy runner can be
    // late with either: wait, up to 20 s, for the unblocked canvas's event. A missing one fails in the test that wants it.
    if (control)
      await page
        .waitForFunction(
          (color) =>
            JSON.stringify((window as unknown as { __rc: Rc }).__rc.events).includes(color),
          MARKS.open!.color,
          { timeout: 20_000, polling: 100 },
        )
        .catch(() => {});
    // The window for a blocked canvas's leak, counted from there: a timer and two frames queued after the draws' own (so any
    // flush they are owed has run, with or without a control), then time to spare.
    await page.evaluate(
      () =>
        new Promise((done) =>
          setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(done)), 0),
        ),
    );
    await page.waitForTimeout(500);
    const dump = JSONStringify(
      await page.evaluate(() => (window as unknown as { __rc: Rc }).__rc.events),
    );
    await page.close();
    return { dump, ...gl };
  }

  const BLOCKING = { blockSelector: 'canvas.sel', blockClass: 'blk' };

  it('control: an UNBLOCKED canvas records its setters and its draw call', async () => {
    const { dump } = await recordAndDraw(BLOCKING);
    expect(dump).toContain(MARKS.open!.color);
    expect(dump).toContain(MARKS.open!.family);
    expect(dump).toContain('"fillRect"');
  });

  it.each([
    'bySelector',
    'byClass',
    'byAncestor',
  ])('a canvas blocked via %s records NO canvas mutation, setters included', async (id) => {
    const { dump } = await recordAndDraw(BLOCKING);
    expect(dump).toContain(MARKS.open!.color); // the harness does see canvas events
    expect(dump).not.toContain(MARKS[id]!.color);
    expect(dump).not.toContain(MARKS[id]!.family);
  });

  it('blockAllCanvas-style selector: no canvas value of any canvas appears in the events', async () => {
    const { dump } = await recordAndDraw({ blockSelector: 'canvas' }, { control: false });
    for (const m of ObjectValues(MARKS)) {
      expect(dump).not.toContain(m.color);
      expect(dump).not.toContain(m.family);
    }
    expect(dump).not.toContain('"fillRect"');
  });

  it('WebGL: a blocked canvas records no setter, an unblocked one still does', async (ctx) => {
    const { dump, glOpen, glBlocked } = await recordAndDraw(BLOCKING);
    if (engine.webglOptional && !(glOpen && glBlocked)) return ctx.skip('no WebGL in this engine');
    // fail loudly if the engine has no WebGL / drawingBufferColorSpace: nothing would be asserted otherwise
    expect(glOpen).toBe(true);
    expect(glBlocked).toBe(true);
    expect(dump).toContain('"args":["display-p3"]'); // the control: the unblocked canvas's setter
    expect(dump).not.toContain('"args":["srgb"]'); // the blocked canvas's setter
  });
});
