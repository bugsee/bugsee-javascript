// REAL-BROWSER e2e for #545: on a page enforcing `require-trusted-types-for 'script'`, the canvas SNAPSHOT mode's image-bitmap worker
// (built by the vendored rrweb recorder with `new Worker(<string URL>)`, a TrustedScriptURL sink) cannot be constructed, and that used to
// lose the WHOLE replay. The SDK now detects it up front: replay records DOM-only, the canvas snapshot add-on is skipped, and the
// application's `onError` gets ONE clear notice. Draw-call canvas (`fps: 'all'`) builds no worker and keeps recording.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { assertBundleIntegrity, parseBundles, startMockCollector } from '@bugsee/e2e-kit';
import { build } from 'esbuild';
import { gunzipSync, strFromU8 } from 'fflate';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const scenarioPath = fileURLToPath(new URL('../app/report-dialog-scenario.ts', import.meta.url));

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

const PAGE = `<!doctype html><html><head><title>canvas trusted types e2e</title></head><body>
<h1>Acme</h1><canvas id="c" width="120" height="60"></canvas>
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
  csp: string | undefined,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    if ((req.url ?? '/').startsWith('/scenario.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(script);
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      ...(csp !== undefined ? { 'content-security-policy': csp } : {}),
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

interface Outcome {
  replayTypes: number[];
  canvasMutations: number;
  sdkErrors: string[];
  pageErrors: string[];
  violations: string[];
}

describe.each(ENGINES)('canvas replay under Trusted Types - real $name (#545)', (engine) => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    script = await bundleScenario();
    browser = await engine.launch();
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
  });

  async function run(
    csp: string | undefined,
    canvas: unknown,
    initScript?: () => void,
  ): Promise<Outcome | 'unsupported'> {
    const collector = await startMockCollector();
    const server = await startPageServer(script, csp);
    const context = await browser.newContext();
    const pageErrors: string[] = [];
    try {
      const page = await context.newPage();
      page.on('pageerror', (e) => pageErrors.push(String(e)));
      if (initScript !== undefined) await page.addInitScript(initScript);
      await page.addInitScript(() => {
        const violations: string[] = [];
        (window as unknown as Record<string, unknown>).__violations = violations;
        document.addEventListener('securitypolicyviolation', (e) => {
          violations.push(`${e.violatedDirective} ${e.blockedURI} ${e.sample}`);
        });
      });
      await page.addInitScript(
        ([collectorUrl, canvasOption]) => {
          const w = window as unknown as Record<string, unknown>;
          w.__E2E_COLLECTOR__ = collectorUrl;
          w.__E2E_OPTIONS__ = { replay: { canvas: canvasOption } };
        },
        [collector.url, canvas] as const,
      );
      await page.goto(server.url);
      await page.waitForFunction(
        () => (window as unknown as { __ready?: boolean }).__ready === true,
      );
      if (csp !== undefined && !(await page.evaluate(() => 'trustedTypes' in window))) {
        return 'unsupported';
      }
      await page.waitForTimeout(1500); // the lazy replay import and the recorder start
      await page.evaluate(() => {
        const g = (document.getElementById('c') as HTMLCanvasElement).getContext(
          '2d',
        ) as CanvasRenderingContext2D;
        g.fillStyle = '#c33';
        g.fillRect(10, 10, 50, 30);
        document.body.append(document.createElement('p'));
      });
      await page.waitForTimeout(3000); // a snapshot-mode frame, were the worker to exist
      await page.evaluate(() => {
        void (
          window as unknown as { __bugsee: { logException(e: unknown): Promise<unknown> } }
        ).__bugsee.logException(new Error('e2e'));
      });
      const deadline = Date.now() + 30_000;
      while (collector.uploads.length < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const sdkErrors = await page.evaluate(
        () => (window as unknown as { __sdkErrors: string[] }).__sdkErrors,
      );
      const violations = await page.evaluate(
        () => (window as unknown as { __violations: string[] }).__violations,
      );
      const [bundle] = parseBundles(collector);
      expect(bundle).toBeDefined();
      assertBundleIntegrity(bundle as NonNullable<typeof bundle>);
      const bin = (bundle as NonNullable<typeof bundle>).files['replay.bin'];
      expect(bin, 'the replay survived').toBeDefined();
      const events = JSON.parse(strFromU8(gunzipSync(bin as Uint8Array))) as {
        type: number;
        data?: { source?: number };
      }[];
      return {
        replayTypes: events.map((e) => e.type),
        canvasMutations: events.filter((e) => e.type === 3 && e.data?.source === 9).length,
        sdkErrors,
        pageErrors,
        violations,
      };
    } finally {
      await context.close();
      await server.close();
      await collector.close();
    }
  }

  const TT = "require-trusted-types-for 'script'";

  it('snapshot-mode canvas on a Trusted Types page: DOM replay survives, ONE clear notice', async (ctx) => {
    const out = await run(TT, true);
    if (out === 'unsupported') return ctx.skip();
    expect(out.replayTypes).toContain(2); // the FullSnapshot
    expect(out.canvasMutations).toBe(0);
    expect(out.pageErrors).toEqual([]);
    expect(out.sdkErrors).toHaveLength(1);
    expect(out.sdkErrors[0]).toMatch(/Trusted Types/);
    expect(out.sdkErrors[0]).toMatch(/canvas/i);
    // The SDK's own probe is the ONLY source of violations (the recorder never builds its worker): the blob: attempt and the data:
    // fallback, both naming the Worker sink.
    expect(out.violations).toHaveLength(2);
    for (const v of out.violations) expect(v).toContain('Worker');
  }, 120_000);

  // A default policy that THROWS a plain Error (not a TypeError) is still a refusal: the engine rethrows that error from the Worker
  // constructor, and the recorder would fail the same way, so snapshot canvas must go OFF here too and the replay must survive.
  it.skipIf(engine.name !== 'Chromium')(
    'a default policy that throws a plain Error: snapshot canvas OFF with the notice, DOM replay survives',
    async () => {
      const out = await run(TT, true, () => {
        (
          window as unknown as {
            trustedTypes: {
              createPolicy(n: string, p: { createScriptURL(u: string): string }): unknown;
            };
          }
        ).trustedTypes.createPolicy('default', {
          createScriptURL() {
            throw new Error('policy says no');
          },
        });
      });
      if (out === 'unsupported') throw new Error('Chromium implements Trusted Types');
      expect(out.replayTypes).toContain(2);
      expect(out.canvasMutations).toBe(0);
      expect(out.pageErrors).toEqual([]);
      expect(out.sdkErrors).toHaveLength(1);
      expect(out.sdkErrors[0]).toMatch(/Trusted Types/);
    },
    120_000,
  );

  // A default policy is told the SINK name: this one accepts only the Worker constructor (not `HTMLScriptElement src`), so the page
  // DOES let the recorder build its worker and snapshot canvas must stay ON (a script-src probe would have switched it off).
  it.skipIf(engine.name !== 'Chromium')(
    'a default policy that accepts the Worker sink keeps snapshot canvas ON, no notice',
    async () => {
      const out = await run(TT, true, () => {
        (
          window as unknown as {
            trustedTypes: {
              createPolicy(
                n: string,
                p: { createScriptURL(u: string, type: string, sink: string): string },
              ): unknown;
            };
          }
        ).trustedTypes.createPolicy('default', {
          createScriptURL(url: string, _type: string, sink: string) {
            if (sink === 'Worker constructor') return url;
            throw new TypeError(`refused sink ${sink}`);
          },
        });
      });
      if (out === 'unsupported') throw new Error('Chromium implements Trusted Types');
      expect(out.replayTypes).toContain(2);
      expect(out.canvasMutations).toBeGreaterThan(0);
      expect(out.pageErrors).toEqual([]);
      expect(out.sdkErrors).toEqual([]);
    },
    120_000,
  );

  it('snapshot-mode canvas WITHOUT Trusted Types is untouched: no notice', async () => {
    const out = await run(undefined, true);
    if (out === 'unsupported') throw new Error('unreachable');
    expect(out.replayTypes).toContain(2);
    expect(out.canvasMutations).toBeGreaterThan(0); // the snapshot add-on really runs: the control is not vacuous
    expect(out.sdkErrors).toEqual([]);
    expect(out.pageErrors).toEqual([]);
    expect(out.violations).toEqual([]); // the probe's worker is accepted: no side effect without enforcement
  }, 120_000);
});
