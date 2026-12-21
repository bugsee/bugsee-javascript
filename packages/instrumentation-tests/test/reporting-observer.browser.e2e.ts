// REAL-BROWSER e2e of ReportingObserver capture (#493), headless Chromium only (it is the engine that raises
// `deprecation` reports for these APIs). A deprecated API is called BEFORE launch (an init script: proves the
// `buffered: true` delivery) and AFTER launch (a synchronous XHR on the main thread); both must come out as
// `browser.deprecation` breadcrumbs in the uploaded bundle.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  assertNoContractViolations,
  parseBundles,
  readJson,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { build } from 'esbuild';
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const scenarioPath = fileURLToPath(new URL('../app/report-dialog-scenario.ts', import.meta.url));

const ENGINES = [{ name: 'Chromium', launch: () => chromium.launch({ headless: true }) }].filter(
  (engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE,
);

const PAGE = `<!doctype html><html><head><title>reporting e2e</title></head><body>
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

async function startPageServer(
  script: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    if ((req.url ?? '/').startsWith('/ping')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('pong');
      return;
    }
    if ((req.url ?? '/').startsWith('/scenario.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(script);
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
    });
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
  message?: string;
  data?: Record<string, unknown>;
}

describe.each(ENGINES)('ReportingObserver deprecations - real $name (#493)', (engine) => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    script = await bundleScenario();
    browser = await engine.launch();
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
  });

  it('records a deprecation raised before launch (buffered) and one raised after, as browser.deprecation breadcrumbs', async () => {
    const collector = await startMockCollector();
    const server = await startPageServer(script);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.addInitScript(
        ([collectorUrl]) => {
          (window as unknown as Record<string, unknown>).__E2E_COLLECTOR__ = collectorUrl;
          // Deprecated API used before the SDK exists.
          // biome-ignore lint/suspicious/noExplicitAny: a deliberately deprecated Chromium API
          new (Intl as any).v8BreakIterator();
        },
        [collector.url] as const,
      );
      await page.goto(server.url);
      await page.waitForFunction(
        () => (window as unknown as { __ready?: boolean }).__ready === true,
      );
      await page.evaluate(async () => {
        const x = new XMLHttpRequest();
        x.open('GET', '/ping', false); // synchronous on the main thread: deprecated
        x.send();
        await new Promise((r) => setTimeout(r, 500));
        const w = window as unknown as {
          __bugsee: { logException(e: unknown): Promise<unknown>; flush(): Promise<unknown> };
        };
        await w.__bugsee.logException(new Error('reporting report'));
        await w.__bugsee.flush();
      });

      const bundles = parseBundles(collector);
      expect(bundles).toHaveLength(1);
      assertNoContractViolations(collector);
      const bundle = bundles[0];
      if (bundle === undefined) throw new Error('no bundle');
      const crumbs = readJson<Crumb[]>(bundle, 'breadcrumbs').filter(
        (c) => c.category === 'browser.deprecation',
      );
      const ids = crumbs.map((c) => c.data?.id);
      expect(ids).toContain('IntlV8BreakIterator'); // buffered: raised before launch()
      expect(ids).toContain('XMLHttpRequestSynchronousInNonWorkerOutsideBeforeUnload');
      for (const c of crumbs) {
        expect(c.level).toBe('warning');
        expect(c.data?.message).toEqual(expect.any(String));
      }
    } finally {
      await context.close();
      await server.close();
      await collector.close();
    }
  }, 120_000);
});
