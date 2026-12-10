// A cold ESM load, end to end in a REAL Chromium, down to what the viewer does with the replay (#356).
//
// The lazy `@bugsee/replay` chunk is held by the server until the page has logged an exception, so the report is built before the
// recorder exists: the report must still carry the replay (the SDK waits for the chunk), and that replay must be one the viewer can
// SHOW. The viewer (read from its source) drives an rrweb `Replayer` with `startTime = events[0].timestamp` and
// `replayer.pause(max(0, position - startTime))`, its position never passing `manifest.time.end`; rrweb applies only the events
// stamped BEFORE `startTime + offset`. A recorder opening stamped after the window's end therefore rendered a blank pane. This test
// mimics that call on the uploaded events and asserts the page's content is in the replay's DOM.
//
// HEADLESS ONLY (`headless: true` explicitly): the harness never needs a visible browser.

import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  type MockCollector,
  type ParsedBundle,
  parseBundles,
  readJson,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { strFromU8 } from '@bugsee/util';
import { build } from 'esbuild';
import { gunzipSync } from 'fflate';
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bridgeSettled } from './support/browser-harness';

const scenarioPath = fileURLToPath(new URL('../app/replay-cold-scenario.ts', import.meta.url));
const CONTENT = 'COLD_LOAD_VISIBLE_CONTENT';

// The Replayer the viewer runs is rrweb 2.2.x (`viewer/package.json`: "rrweb": "^2.2.0"); this repo carries rrweb 2.4.0 (the
// recorder wrapper's dev dependency). `E2E_VIEWER_RRWEB` points the test at another UMD build (e.g. the viewer's own install).
const replayerBundle =
  process.env.E2E_VIEWER_RRWEB ??
  fileURLToPath(new URL('../../rrweb/node_modules/rrweb/dist/rrweb.umd.min.cjs', import.meta.url));

/** Code-split ESM, as Vite emits it: the replay is its own chunk, fetched over the network when `launch()` asks for it. */
async function bundleSplit(): Promise<Map<string, string>> {
  const result = await build({
    entryPoints: { entry: scenarioPath },
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome110',
    outdir: '/out',
    write: false,
    entryNames: '[name]',
    chunkNames: 'chunk-[name]-[hash]',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const files = new Map<string, string>();
  for (const out of result.outputFiles) {
    files.set(out.path.replace(/^\/out\//, ''), out.text);
  }
  return files;
}

interface ColdPages {
  url: string;
  /** Let the held chunk requests through. */
  releaseChunks(): void;
  close(): Promise<void>;
}

/** Serve the page; the request for the replay chunk is HELD until `releaseChunks()`: a cold cache, without a clock. */
async function startColdPages(files: Map<string, string>): Promise<ColdPages> {
  const held: Array<() => void> = [];
  let released = false;
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    const name = path.replace(/^\//, '');
    const body = files.get(`${name}.js`) ?? files.get(name);
    if (body === undefined) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>cold</title></head><body></body></html>');
      return;
    }
    const send = (): void => {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(body);
    };
    // Only the chunk that holds the recorder: the others are static imports of the entry, which the page needs to start.
    if (!released && body.includes('createReplayCaptureProvider')) {
      held.push(send);
    } else {
      send();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    releaseChunks: () => {
      released = true;
      for (const send of held.splice(0)) send();
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

interface RrwebEvent {
  type: number;
  timestamp: number;
}

describe('a cold ESM load: the early report carries a replay the viewer can show', () => {
  let browser: Browser;
  let collector: MockCollector;
  let bundle: ParsedBundle;

  beforeAll(async () => {
    expect(existsSync(replayerBundle), `rrweb Replayer bundle at ${replayerBundle}`).toBe(true);
    browser = await chromium.launch({ headless: true });
    collector = await startMockCollector();
    const pages = await startColdPages(await bundleSplit());
    try {
      const page = await (await browser.newContext()).newPage();
      await page.goto(pages.url, { waitUntil: 'domcontentloaded' });
      await page.addInitScript(() => {});
      // The scenario reads the collector from a global set before it runs: set it, then run the module.
      await page.evaluate((url) => {
        (window as unknown as { __E2E_COLLECTOR__: string }).__E2E_COLLECTOR__ = url;
      }, collector.url);
      await page.addScriptTag({ url: `${pages.url}/entry.js`, type: 'module' });
      // The report is being built (logged, chunk still held): only now does the chunk arrive.
      await page.waitForFunction(
        () => (window as unknown as { __E2E__?: { logged?: boolean } }).__E2E__?.logged === true,
        undefined,
        { timeout: 45_000 },
      );
      pages.releaseChunks();
      await page.waitForFunction(bridgeSettled, undefined, { timeout: 45_000 });
      const state = await page.evaluate(
        () => (window as unknown as { __E2E__: { state: string; error?: string } }).__E2E__,
      );
      if (state.state === 'failed') throw new Error(`scenario failed: ${state.error}`);
      const deadline = Date.now() + 20_000;
      while (collector.uploads.length < 1 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      bundle = parseBundles(collector)[0] as ParsedBundle;
    } finally {
      await pages.close();
    }
  }, 120_000);

  afterAll(async () => {
    await collector?.close();
    await browser?.close();
  });

  it('ships a replay.bin although the report was built before the chunk arrived', () => {
    expect(Object.keys(bundle.files)).toContain('replay.bin');
  });

  it('every replay event is inside the report window (the viewer never reaches one after manifest.time.end)', () => {
    const events = JSON.parse(
      strFromU8(gunzipSync(bundle.files['replay.bin'] as Uint8Array)),
    ) as RrwebEvent[];
    const manifest = readJson<{ time: { start: number; end: number } }>(bundle, 'manifest.json');
    expect(events.length).toBeGreaterThan(1);
    for (const event of events) {
      expect(event.timestamp).toBeLessThanOrEqual(manifest.time.end);
    }
  });

  it("renders the page content in rrweb's Replayer driven the way the viewer drives it", async () => {
    const events = JSON.parse(
      strFromU8(gunzipSync(bundle.files['replay.bin'] as Uint8Array)),
    ) as RrwebEvent[];
    const manifest = readJson<{ time: { start: number; end: number } }>(bundle, 'manifest.json');
    const page = await (await browser.newContext()).newPage();
    try {
      await page.setContent('<!doctype html><html><body><div id="root"></div></body></html>');
      await page.addScriptTag({ content: readFileSync(replayerBundle, 'utf8') });
      const html = await page.evaluate(
        ({ evs, end }) => {
          const rrweb = (
            window as unknown as { rrweb: { Replayer: new (e: unknown[], o: unknown) => any } }
          ).rrweb;
          // The viewer: `startTime = events[0].timestamp`, then `pause(max(0, position - startTime))`, position <= manifest end.
          const startTime = (evs[0] as { timestamp: number }).timestamp;
          const replayer = new rrweb.Replayer(evs, {
            root: document.getElementById('root'),
            skipInactive: false,
            mouseTail: false,
            UNSAFE_replayCanvas: true,
          });
          replayer.pause(Math.max(0, end - startTime));
          return replayer.iframe?.contentDocument?.body?.innerHTML ?? '';
        },
        { evs: events, end: manifest.time.end },
      );
      expect(html).toContain(CONTENT);
    } finally {
      await page.close();
    }
  });
});
