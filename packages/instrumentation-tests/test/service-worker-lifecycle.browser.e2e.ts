// REAL-BROWSER e2e of the service-worker lifecycle events (#512), asserted on the bundle the collector got. The page (playing the
// APPLICATION) registers a tiny worker that skips waiting and claims its clients, then updates it mid-session. The SDK only
// observes: it must report the controller changes, `updatefound` and the worker states, with the script address sanitized (the
// worker URL carries a secret query). A script-dispatched `messageerror` (not the browser's own) must be ignored, and no
// message data may reach the bundle.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  assertNoContractViolations,
  parseBundles,
  readJson,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleEntry } from './support/browser-harness';

const scenarioPath = fileURLToPath(new URL('../app/report-dialog-scenario.ts', import.meta.url));

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

const PAGE = `<!doctype html><html><head><title>sw e2e</title></head><body>
<script src="/scenario.js"></script></body></html>`;

async function startServer(script: string): Promise<{ url: string; close: () => Promise<void> }> {
  let version = 1;
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/scenario.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(script);
    } else if (path === '/sw.js') {
      // The bytes change with every bump, which is what makes `update()` find a new worker.
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(
        `// v${version}\nself.addEventListener('install', () => self.skipWaiting());\nself.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));`,
      );
    } else if (path === '/poster') {
      // Served to the page through a different site (`localhost`): its agent cluster differs, so a WebAssembly.Module it posts
      // to the parent can not be deserialized there, and the browser itself raises `messageerror` on the parent window.
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<script>parent.postMessage(new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0])), '*')</script>`,
      );
    } else if (path === '/bump') {
      version++;
      res.writeHead(200);
      res.end('ok');
    } else {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
    }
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

interface SysEvent {
  name: string;
  params?: Record<string, unknown>;
}

describe.each(ENGINES)('service worker lifecycle events - real $name (#512)', (engine) => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    script = await bundleEntry(scenarioPath);
    browser = await engine.launch();
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
  });

  it('records controller changes, updatefound and the worker states across a mid-session update', async () => {
    const collector = await startMockCollector();
    const server = await startServer(script);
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
      // The application registers and later updates its own worker.
      await page.evaluate(async () => {
        const changed = (): Promise<void> =>
          new Promise((resolve) =>
            navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), {
              once: true,
            }),
          );
        const first = changed();
        await navigator.serviceWorker.register('/sw.js?secret=hunter2');
        await first;
      });
      await page.evaluate(async () => {
        await fetch('/bump');
        const reg = await navigator.serviceWorker.getRegistration();
        const second = new Promise<void>((resolve) =>
          navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), {
            once: true,
          }),
        );
        await reg?.update();
        await second;
        // a page script's own (untrusted) messageerror is not a deserialization failure
        window.dispatchEvent(new MessageEvent('messageerror', { data: 'SECRET_MESSAGE_DATA' }));
        await new Promise((resolve) => setTimeout(resolve, 500));
        // A REAL deserialization failure, raised by the browser (not every engine does): the page's own listener says whether it fired.
        const fired = new Promise<boolean>((resolve) => {
          window.addEventListener('messageerror', (ev) => resolve(ev.isTrusted), { once: true });
          setTimeout(() => resolve(false), 3000);
        });
        const frame = document.createElement('iframe');
        frame.src = `http://localhost:${location.port}/poster`;
        document.body.append(frame);
        (window as unknown as { __rawFired: boolean }).__rawFired = await fired;
        const w = window as unknown as {
          __bugsee: { logException(e: unknown): Promise<unknown>; flush(): Promise<unknown> };
        };
        await w.__bugsee.logException(new Error('sw report'));
        await w.__bugsee.flush();
      });
      expect(
        await page.evaluate(() => (window as unknown as { __sdkErrors: string[] }).__sdkErrors),
      ).toEqual([]);
      const bundles = parseBundles(collector);
      expect(bundles).toHaveLength(1);
      assertNoContractViolations(collector);
      const bundle = bundles[0];
      if (bundle === undefined) throw new Error('no bundle');
      const events = readJson<Array<{ data?: SysEvent } & SysEvent>>(
        bundle,
        'events.system.json',
      ).map((e) => e.data ?? e);
      const of = (name: string): SysEvent[] => events.filter((e) => e.name === name);

      const changes = of('sw_controller_changed');
      expect(changes.length).toBeGreaterThanOrEqual(2);
      const last = changes.at(-1)?.params as Record<string, string>;
      expect(last.scriptURL).toMatch(/\/sw\.js$/);
      expect(last.previousScriptURL).toMatch(/\/sw\.js$/);
      expect(of('sw_update_found').length).toBeGreaterThanOrEqual(1);
      const states = of('sw_state_changed').map((e) => e.params?.state);
      expect(states).toContain('activated');
      const rawFired = await page.evaluate(
        () => (window as unknown as { __rawFired: boolean }).__rawFired,
      );
      const failures = of('message_deserialize_failed');
      if (rawFired) {
        // exactly one: the script-dispatched one above was ignored, the browser's own was recorded, origin only
        expect(failures).toHaveLength(1);
        expect(failures[0]?.params?.target).toBe('window');
        expect(String(failures[0]?.params?.origin)).toMatch(/^http:\/\/localhost:\d+$/);
      } else {
        expect(failures).toEqual([]);
      }
      if (engine.name === 'Chromium') expect(rawFired).toBe(true);

      for (const file of Object.values(bundle.files)) {
        const text = new TextDecoder().decode(file as Uint8Array);
        expect(text).not.toContain('hunter2');
        expect(text).not.toContain('SECRET_MESSAGE_DATA');
      }
    } finally {
      await context.close();
      await server.close();
      await collector.close();
    }
  }, 120_000);
});
