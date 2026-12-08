// The REAL-Chromium e2e of the report's own attributes (owner, 2026-12-06): `report.attributes` were never written into the bundle, so
// the `http_*` attributes the HTTP-error detector sets on its report were lost. A real page fetches a URL that answers 503; the
// uploaded manifest must carry the detector's attributes next to (and over) the client's global ones. The node/bun half is the
// `report-attributes` scenario of instrumentation.e2e.ts.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { parseBundles, readJson, startMockCollector } from '@bugsee/e2e-kit';
import { build } from 'esbuild';
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The page script of the report-dialog e2e: it launches the REAL `@bugsee/browser` and exposes the client.
const scenarioPath = fileURLToPath(new URL('../app/report-dialog-scenario.ts', import.meta.url));

async function bundleScenario(): Promise<string> {
  const result = await build({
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

const PAGE = `<!doctype html><html><head><title>attributes e2e</title></head><body>
<script src="/scenario.js"></script></body></html>`;

async function startPageServer(
  script: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const path = req.url ?? '/';
    if (path.startsWith('/scenario.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(script);
      return;
    }
    if (path.startsWith('/e2e-attributes/fail')) {
      res.writeHead(503, 'Service Unavailable', { 'content-type': 'text/plain' });
      res.end('down');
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

type Api = { setAttribute(key: string, value: string): void; flush(): Promise<unknown> };

describe('report attributes — REAL Chromium end to end', () => {
  let browser: Browser;
  let script: string;

  beforeAll(async () => {
    script = await bundleScenario();
    browser = await chromium.launch({ headless: true });
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
  });

  it("an HTTP 503's http_* attributes reach the uploaded manifest, over the client's global ones", async () => {
    const collector = await startMockCollector();
    const server = await startPageServer(script);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.addInitScript(
        ([collectorUrl]) => {
          const w = window as unknown as Record<string, unknown>;
          w.__E2E_COLLECTOR__ = collectorUrl;
          w.__E2E_OPTIONS__ = { detectHttpErrors: true };
        },
        [collector.url] as const,
      );
      await page.goto(server.url);
      await page.waitForFunction(
        () => (window as unknown as { __ready?: boolean }).__ready === true,
      );
      await page.evaluate(async () => {
        const client = (window as unknown as { __bugsee: Api }).__bugsee;
        client.setAttribute('e2e_global', 'g');
        await (await fetch('/e2e-attributes/fail')).text();
      });
      const deadline = Date.now() + 20_000;
      const find = () =>
        parseBundles(collector).find((b) =>
          String((b.request as { summary?: unknown }).summary).startsWith('HTTP 503'),
        );
      while (find() === undefined && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const report = find();
      expect(report, 'no HTTP 503 report was uploaded').toBeDefined();
      const { attrs } = readJson<{ attrs: Record<string, unknown> }>(
        report as NonNullable<typeof report>,
        'manifest.json',
      );
      expect(attrs).toMatchObject({
        e2e_global: 'g',
        http_status_code: 503,
        http_method: 'GET',
        http_status_text: 'Service Unavailable',
      });
      expect(attrs.http_url).toBe('/e2e-attributes/fail'); // the URL as the page fetched it, sanitised
      expect(
        await page.evaluate(() => (window as unknown as { __sdkErrors: string[] }).__sdkErrors),
      ).toEqual([]);
    } finally {
      await context.close();
      await server.close();
      await collector.close();
    }
  }, 60_000);
});
