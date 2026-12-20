// REAL-BROWSER e2e of CSP-violation capture (#494), in headless Chromium, Firefox and WebKit, asserted on the bundle the
// collector got. The page is served under a STRICT policy (`script-src 'self'; img-src 'self'`) so the browser itself
// raises `securitypolicyviolation` for an injected inline script, an `eval`, and a cross-origin image. Each must come
// out as a `csp.violation` breadcrumb with the directive / blocked target, the image URL sanitized, and the event's
// `sample` (the blocked inline code) nowhere in the bundle.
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

const SAMPLE = 'SECRET_INLINE_MARKER_hunter2';
const PAGE = `<!doctype html><html><head><title>csp e2e</title></head><body>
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
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "script-src 'self' 'report-sample'; img-src 'self'",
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

describe.each(ENGINES)('CSP violations - real $name (#494)', (engine) => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    script = await bundleScenario();
    browser = await engine.launch();
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
  });

  it('records blocked inline script, eval and image as sanitized csp.violation breadcrumbs, never the sample', async () => {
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
      const rawSamples = await page.evaluate(async (sample) => {
        const violated = (): Promise<void> =>
          new Promise((resolve) =>
            document.addEventListener('securitypolicyviolation', () => resolve(), { once: true }),
          );
        // Prove the browser really hands the sample over (it only does with 'report-sample'), so the
        // not-in-the-bundle assertion below is not vacuous.
        const rawSamples: string[] = [];
        document.addEventListener('securitypolicyviolation', (e) => rawSamples.push(e.sample));
        const inline = violated();
        const s = document.createElement('script');
        s.textContent = `window.__inlineRan = "${sample}"`;
        document.body.append(s);
        await inline;
        const ev = violated();
        try {
          // biome-ignore lint/security/noGlobalEval: the test needs the policy to block an eval
          window.eval('1 + 1');
        } catch {
          // blocked by the policy: EvalError
        }
        await ev;
        const img = violated();
        const i = document.createElement('img');
        i.src = 'http://blocked.example.invalid/pic.png?token=abc123';
        document.body.append(i);
        await img;
        const w = window as unknown as {
          __bugsee: { logException(e: unknown): Promise<unknown>; flush(): Promise<unknown> };
        };
        await w.__bugsee.logException(new Error('csp report'));
        await w.__bugsee.flush();
        return rawSamples;
      }, SAMPLE);

      expect(
        rawSamples.some((x) => x.includes(SAMPLE.slice(0, 10)) || x.includes('__inlineRan')),
      ).toBe(true);
      const bundles = parseBundles(collector);
      expect(bundles).toHaveLength(1);
      assertNoContractViolations(collector);
      const bundle = bundles[0];
      if (bundle === undefined) throw new Error('no bundle');
      const crumbs = readJson<Crumb[]>(bundle, 'breadcrumbs').filter(
        (c) => c.category === 'csp.violation',
      );
      const by = (pred: (c: Crumb) => boolean): Crumb | undefined => crumbs.find(pred);

      const inline = by((c) => c.data?.blockedURI === 'inline');
      expect(inline?.data?.effectiveDirective).toMatch(/^script-src/);
      expect(inline?.data?.disposition).toBe('enforce');
      expect(inline?.level).toBe('error');

      const evalCrumb = by((c) => c.data?.blockedURI === 'eval');
      expect(evalCrumb?.data?.effectiveDirective).toMatch(/^script-src/);

      const image = by((c) => String(c.data?.blockedURI).includes('blocked.example.invalid'));
      expect(image?.data?.effectiveDirective).toMatch(/^img-src/);
      expect(image?.data?.blockedURI).toBe(
        'http://blocked.example.invalid/pic.png?token=%3Credacted%3E',
      );

      // The blocked inline code (the event's `sample`) and the raw token are nowhere in the whole bundle.
      for (const file of Object.values(bundle.files)) {
        const text = new TextDecoder().decode(file as Uint8Array);
        expect(text).not.toContain('SECRET_INLINE_MARKER');
        expect(text).not.toContain('abc123');
      }
    } finally {
      await context.close();
      await server.close();
      await collector.close();
    }
  }, 120_000);
});
