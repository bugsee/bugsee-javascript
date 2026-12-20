// REAL-BROWSER e2e of Navigation API diagnostics (#500), in headless Chromium, Firefox and WebKit, asserted on the bundle the
// collector got. Where the engine has `window.navigation`: a failing `intercept()` handler must come out as a
// `navigation.error` breadcrumb (sanitized destination, error class, sanitized message) and the page activation as a
// `navigation.activation` breadcrumb. All three bundled engines have the API, so its absence fails the test.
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
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const scenarioPath = fileURLToPath(new URL('../app/report-dialog-scenario.ts', import.meta.url));

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

const PAGE = `<!doctype html><html><head><title>nav e2e</title></head><body>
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

// biome-ignore lint/suspicious/noExplicitAny: a structural stand-in for the DOM Navigation API types the TS lib lacks
type NavigationLike = any;
// biome-ignore lint/suspicious/noExplicitAny: same
type NavEventLike = any;

interface Crumb {
  category: string;
  level?: string;
  message?: string;
  data?: Record<string, unknown>;
}

describe.each(ENGINES)('Navigation API diagnostics - real $name (#500)', (engine) => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    script = await bundleScenario();
    browser = await engine.launch();
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
  });

  it('records a failed intercept() navigation and the page activation, sanitized', async () => {
    const collector = await startMockCollector();
    const server = await startPageServer(script);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.addInitScript(
        ([collectorUrl]) => {
          (window as unknown as Record<string, unknown>).__E2E_COLLECTOR__ = collectorUrl;
        },
        [collector.url] as const,
      );
      await page.goto(server.url);
      await page.waitForFunction(
        () => (window as unknown as { __ready?: boolean }).__ready === true,
      );
      const supported = await page.evaluate(async () => {
        const nav = (window as unknown as { navigation?: NavigationLike }).navigation;
        if (nav === undefined) return false;
        // A router's routine pushState-then-replaceState aborts the first navigation (AbortError) in every engine: not a failure.
        history.pushState({}, '', '/routine-a');
        history.replaceState({}, '', '/routine-b');
        await new Promise((resolve) => setTimeout(resolve, 50));
        nav.addEventListener('navigate', (e: NavEventLike) => {
          if (!e.canIntercept || e.hashChange) return;
          e.intercept({
            handler: async () => {
              throw new Error(
                'route loader rejected for https://api.example.com/x?password=hunter2',
              );
            },
          });
        });
        const failed = new Promise<void>((resolve) =>
          nav.addEventListener('navigateerror', () => resolve(), { once: true }),
        );
        const result = nav.navigate('/checkout?token=abc123');
        result.finished.catch(() => {});
        await failed;
        const w = window as unknown as {
          __bugsee: { logException(e: unknown): Promise<unknown>; flush(): Promise<unknown> };
        };
        await w.__bugsee.logException(new Error('nav report'));
        await w.__bugsee.flush();
        return true;
      });
      // The bundled engines all ship the Navigation API (and `activation`); the self-skip is unit-tested.
      expect(supported).toBe(true);
      const bundles = parseBundles(collector);
      expect(bundles).toHaveLength(1);
      assertNoContractViolations(collector);
      const bundle = bundles[0];
      if (bundle === undefined) throw new Error('no bundle');
      const crumbs = readJson<Crumb[]>(bundle, 'breadcrumbs').filter((c) =>
        c.category.startsWith('navigation.'),
      );
      const errors = crumbs.filter((c) => c.category === 'navigation.error');
      expect(errors).toHaveLength(1);
      const error = errors[0];
      expect(error?.level).toBe('error');
      expect(error?.data?.errorName).toBe('Error');
      expect(String(error?.data?.destination)).toBe(`${server.url}/checkout?token=%3Credacted%3E`);
      expect(String(error?.data?.message)).toContain('route loader rejected');
      expect(String(error?.data?.message)).not.toContain('hunter2');
      const activations = crumbs.filter((c) => c.category === 'navigation.activation');
      expect(activations).toHaveLength(1); // `pagereveal` after the launch read must not repeat it
      const activation = activations[0];
      expect(activation?.data?.navigationType).toMatch(/^(push|replace|reload|traverse)$/);
      expect(String(activation?.data?.entry)).toContain(server.url);
      for (const file of Object.values(bundle.files)) {
        const text = new TextDecoder().decode(file as Uint8Array);
        expect(text).not.toContain('hunter2');
        expect(text).not.toContain('abc123');
      }
    } finally {
      await context.close();
      await server.close();
      await collector.close();
    }
  }, 120_000);

  it('attributes each failure to its own destination when the app redirects from its own navigateerror listener', async () => {
    const collector = await startMockCollector();
    const server = await startPageServer(script);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      // The APP's listeners are registered BEFORE the SDK launches, so the app's navigateerror handler (which starts the
      // next navigation) runs before the SDK's: the SDK sees the nested navigate before the first one's error.
      await page.addInitScript(
        ([collectorUrl]) => {
          const w = window as unknown as Record<string, unknown> & { navigation: NavigationLike };
          w.__E2E_COLLECTOR__ = collectorUrl;
          const nav = w.navigation;
          nav.addEventListener('navigate', (e: NavEventLike) => {
            const path = new URL(e.destination.url).pathname;
            if (!e.canIntercept || !path.startsWith('/fail-')) return;
            e.intercept({
              handler: async () => {
                throw new Error(`loader failed for ${path}`);
              },
            });
          });
          nav.addEventListener('navigateerror', (e: NavEventLike) => {
            if (String(e.error?.message).endsWith('/fail-a')) {
              nav.navigate('/fail-b').finished.catch(() => {});
            }
          });
        },
        [collector.url] as const,
      );
      await page.goto(server.url);
      await page.waitForFunction(
        () => (window as unknown as { __ready?: boolean }).__ready === true,
      );
      await page.evaluate(async () => {
        const w = window as unknown as {
          navigation: NavigationLike;
          __bugsee: { logException(e: unknown): Promise<unknown>; flush(): Promise<unknown> };
        };
        w.navigation.navigate('/fail-a').finished.catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 300));
        await w.__bugsee.logException(new Error('nested report'));
        await w.__bugsee.flush();
      });
      const bundles = parseBundles(collector);
      expect(bundles).toHaveLength(1);
      const bundle = bundles[0];
      if (bundle === undefined) throw new Error('no bundle');
      const errors = readJson<Crumb[]>(bundle, 'breadcrumbs').filter(
        (c) => c.category === 'navigation.error',
      );
      expect(errors.map((c) => [c.data?.destination, c.data?.message])).toStrictEqual([
        [`${server.url}/fail-a`, 'loader failed for /fail-a'],
        [`${server.url}/fail-b`, 'loader failed for /fail-b'],
      ]);
    } finally {
      await context.close();
      await server.close();
      await collector.close();
    }
  }, 120_000);
});
