// REAL-BROWSER e2e of the opt-in cookie-change breadcrumbs (#516), in headless Chromium, Firefox and WebKit, asserted on the
// bundle the collector got. Cookies are set, changed and deleted through `cookieStore` AND `document.cookie`: the names must
// appear (the denylisted one as `<redacted>`), the VALUES must appear nowhere in the bundle, and the SDK's own cookie is
// never recorded. All three bundled engines have `cookieStore`, so its absence fails the test (the self-skip is unit-tested).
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

const PAGE = `<!doctype html><html><head><title>cookie e2e</title></head><body>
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

interface Crumb {
  category: string;
  data?: { changed?: Array<{ name: string }>; deleted?: Array<{ name: string }> };
}

describe.each(ENGINES)('cookie change breadcrumbs - real $name (#516)', (engine) => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    script = await bundleScenario();
    browser = await engine.launch();
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
  });

  it('records names, never values, and skips the SDK cookie', async () => {
    const collector = await startMockCollector();
    const server = await startPageServer(script);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.addInitScript(
        ([collectorUrl]) => {
          const w = window as unknown as Record<string, unknown>;
          w.__E2E_COLLECTOR__ = collectorUrl;
          w.__E2E_OPTIONS__ = { captureCookieChanges: true };
        },
        [collector.url] as const,
      );
      await page.goto(server.url);
      await page.waitForFunction(
        () => (window as unknown as { __ready?: boolean }).__ready === true,
      );
      const supported = await page.evaluate(async () => {
        // biome-ignore lint/suspicious/noExplicitAny: the DOM lib may lack the Cookie Store API types
        const store = (window as any).cookieStore;
        if (store === undefined) return false;
        // What THIS engine actually fires (Linux WebKit fires no event for `cookieStore.set` / `delete`): the oracle for
        // which `cookieStore` operations the SDK can be expected to have seen.
        const fired: { changed: string[]; deleted: string[] } = { changed: [], deleted: [] };
        store.addEventListener(
          'change',
          (e: { changed: Array<{ name: string }>; deleted: Array<{ name: string }> }) => {
            for (const c of e.changed) fired.changed.push(c.name);
            for (const c of e.deleted) fired.deleted.push(c.name);
          },
        );
        (window as unknown as { __fired: { changed: string[]; deleted: string[] } }).__fired =
          fired;
        const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
        // The SDK's own cookie, written AFTER launch (launch's own write precedes the listener): never recorded.
        document.cookie = 'bugsee_device_id=11111111-1111-4111-8111-111111111111; path=/';
        await settle();
        await store.set('theme', 'VALUE-ALPHA-111');
        await settle();
        await store.set('theme', 'VALUE-BETA-222'); // overwrite
        await settle();
        document.cookie = 'lang=VALUE-GAMMA-333; path=/';
        await settle();
        document.cookie = 'session_token=VALUE-SECRET-444; path=/';
        await settle();
        document.cookie = 'NAMELESSVALUE123'; // a cookie with no name: WebKit reports its value as the name
        await settle();
        document.cookie = 'NAMELESSVALUE123=; max-age=0'; // delete it again: WebKit reports the value as the name
        await settle();
        await store.delete('theme');
        await settle();
        document.cookie = 'lang=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
        await settle();
        const w = window as unknown as {
          __bugsee: { logException(e: unknown): Promise<unknown>; flush(): Promise<unknown> };
        };
        await w.__bugsee.logException(new Error('cookie report'));
        await w.__bugsee.flush();
        return true;
      });
      expect(supported).toBe(true); // all three bundled engines ship the Cookie Store API
      const bundles = parseBundles(collector);
      expect(bundles).toHaveLength(1);
      assertNoContractViolations(collector);
      const bundle = bundles[0];
      if (bundle === undefined) throw new Error('no bundle');
      const crumbs = readJson<Crumb[]>(bundle, 'breadcrumbs').filter(
        (c) => c.category === 'cookie.change',
      );
      const fired = await page.evaluate(
        () => (window as unknown as { __fired: { changed: string[]; deleted: string[] } }).__fired,
      );
      const set = crumbs.flatMap((c) => c.data?.changed?.map((e) => e.name) ?? []);
      const deleted = crumbs.flatMap((c) => c.data?.deleted?.map((e) => e.name) ?? []);
      // Chromium and Firefox must fire for `cookieStore.set` / `delete`; Linux WebKit does not (its CI build only fires
      // for `document.cookie`), so there the `theme` operations are asserted only if the engine fired.
      if (engine.name !== 'WebKit') {
        expect(fired.changed).toContain('theme');
        expect(fired.deleted).toContain('theme');
      }
      if (fired.changed.includes('theme')) expect(set).toContain('theme');
      expect(set).toContain('lang');
      // session_token: the denylist hides the name, the change stays visible. WebKit (macOS) also reports the nameless cookie
      // under its VALUE, which is hidden too, so that is a second redacted entry there.
      const redacted = set.filter((name) => name === '<redacted>').length;
      expect(redacted).toBeGreaterThanOrEqual(fired.changed.includes('NAMELESSVALUE123') ? 2 : 1);
      if (fired.deleted.includes('theme')) expect(deleted).toContain('theme');
      expect(deleted).toContain('lang');
      assertNoSecrets(bundle, [
        'VALUE-ALPHA',
        'VALUE-BETA',
        'VALUE-GAMMA',
        'VALUE-SECRET',
        'NAMELESSVALUE123',
        'session_token',
      ]);
      expect(JSON.stringify(crumbs)).not.toContain('bugsee_device_id');
      expect(crumbs.length).toBeGreaterThan(0);
    } finally {
      await context.close();
      await server.close();
      await collector.close();
    }
  }, 120_000);
});
