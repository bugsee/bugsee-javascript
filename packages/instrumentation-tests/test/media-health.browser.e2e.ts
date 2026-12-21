// REAL-BROWSER e2e of the opt-in media playback health breadcrumbs (#514), in headless Chromium, Firefox and WebKit, asserted on the
// bundle the collector got. The page plays a tiny generated WAV: one served in full but then stalled mid-stream (a throttled
// source: `waiting` / `stalled`), one whose bytes are not audio (a decode / unsupported error, with its MediaError code). The
// source URL's token must never reach the bundle. The engines differ in which stall events they fire, so the stall is asserted
// against what THIS engine fired (the oracle), and required outright in Chromium. Dropped frames need a real video pipeline
// that drops frames and cannot be forced portably: they are unit-tested.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  assertNoContractViolations,
  assertNoSecrets,
  parseBundles,
  readJson,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { build } from 'esbuild';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const scenarioPath = fileURLToPath(new URL('../app/report-dialog-scenario.ts', import.meta.url));

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

const PAGE = `<!doctype html><html><head><title>media e2e</title></head><body>
<audio id="stalling" preload="auto"></audio><audio id="broken" preload="auto"></audio>
<script src="/scenario.js"></script></body></html>`;

async function bundleScenario(): Promise<string> {
  const result = await build({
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

/** A valid 8 kHz mono 8-bit PCM WAV header declaring 10 s of audio, then `bytes` bytes of a quiet tone. */
function wavPrefix(bytes: number): Buffer {
  const dataLength = 80_000;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataLength, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(8000, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataLength, 40);
  const body = Buffer.alloc(bytes, 128);
  for (let i = 0; i < bytes; i++) body[i] = 128 + Math.round(20 * Math.sin(i / 4));
  return Buffer.concat([header, body]);
}

async function startPageServer(
  script: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    if ((req.url ?? '/').startsWith('/stall.wav')) {
      // The declared length is never delivered: the connection stays open after the first bytes (a stalled source).
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': 80_044 });
      res.write(wavPrefix(2000));
      return;
    }
    if ((req.url ?? '/').startsWith('/bad.wav')) {
      const junk = Buffer.from('this is not audio at all, just text pretending to be a wav file');
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': junk.length });
      res.end(junk);
      return;
    }
    if ((req.url ?? '/').startsWith('/scenario.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(script);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

interface Crumb {
  category: string;
  level?: string;
  data?: { event?: string; code?: number; codeName?: string; src?: string; 'view.id'?: string };
}

describe.each(ENGINES)('media playback health breadcrumbs - real $name (#514)', (engine) => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    script = await bundleScenario();
    browser = await engine.launch();
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
  });

  it('records a stalled stream and a broken file, with the URL token sanitized', async () => {
    const collector = await startMockCollector();
    const server = await startPageServer(script);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.addInitScript(
        ([collectorUrl]) => {
          const w = window as unknown as Record<string, unknown>;
          w.__E2E_COLLECTOR__ = collectorUrl;
          w.__E2E_OPTIONS__ = { captureMediaHealth: true };
        },
        [collector.url] as const,
      );
      await page.goto(server.url);
      await page.waitForFunction(
        () => (window as unknown as { __ready?: boolean }).__ready === true,
      );
      await page.mouse.click(5, 5); // a user gesture, so autoplay is allowed in every engine
      const fired = await page.evaluate(async (base) => {
        const stalling = document.getElementById('stalling') as HTMLAudioElement;
        const broken = document.getElementById('broken') as HTMLAudioElement;
        // What THIS engine fires: the oracle for which crumbs the SDK can be expected to have recorded.
        const seen: string[] = [];
        for (const t of ['waiting', 'stalled']) stalling.addEventListener(t, () => seen.push(t));
        const errors: Array<number | undefined> = [];
        broken.addEventListener('error', () => errors.push(broken.error?.code));
        stalling.src = `${base}/stall.wav?token=SECRETMEDIATOKEN123456`;
        broken.src = `${base}/bad.wav?token=SECRETMEDIATOKEN123456`;
        stalling.play().catch(() => {});
        broken.play().catch(() => {});
        const until = Date.now() + 15_000;
        while (Date.now() < until && (errors.length === 0 || seen.length === 0)) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        const w = window as unknown as {
          __bugsee: { logException(e: unknown): Promise<unknown>; flush(): Promise<unknown> };
        };
        await w.__bugsee.logException(new Error('media report'));
        await w.__bugsee.flush();
        return { seen, errors };
      }, server.url);
      const bundles = parseBundles(collector);
      expect(bundles).toHaveLength(1);
      assertNoContractViolations(collector);
      const bundle = bundles[0];
      if (bundle === undefined) throw new Error('no bundle');
      const crumbs = readJson<Crumb[]>(bundle, 'breadcrumbs');
      const media = crumbs.filter((c) => c.category.startsWith('media.'));
      const errorCrumb = media.find((c) => c.category === 'media.error');
      expect(fired.errors.length).toBeGreaterThan(0); // every engine rejects the non-audio bytes
      expect(errorCrumb?.level).toBe('error');
      expect(errorCrumb?.data?.code).toBe(fired.errors[0]);
      expect(errorCrumb?.data?.codeName).toMatch(/^MEDIA_ERR_/);
      expect(errorCrumb?.data?.src).toContain('/bad.wav');
      const stalls = media.filter((c) => c.category === 'media.stall').map((c) => c.data?.event);
      if (engine.name === 'Chromium') expect(fired.seen.length).toBeGreaterThan(0);
      for (const event of new Set(fired.seen)) expect(stalls).toContain(event);
      assertNoSecrets(bundle, ['SECRETMEDIATOKEN123456']);
    } finally {
      await context.close();
      await server.close();
      await collector.close();
    }
  }, 120_000);
});
