// REAL-BROWSER e2e for #545 / #576: on a page enforcing `require-trusted-types-for 'script'`, the canvas SNAPSHOT mode's image-bitmap
// worker is built by the vendored rrweb recorder from a blob:/data: URL, a TrustedScriptURL sink. The recorder now passes that URL
// through the application's own policy (`replay.canvas.trustedTypesPolicy`) or else its private `bugsee-rrweb` policy, so snapshot
// canvas works on such pages. Only where the page's `trusted-types` allowlist refuses both does the SDK record DOM-only, skip the
// canvas snapshot add-on and give the application's `onError` ONE clear notice (the replay itself survives, #545). Draw-call canvas
// (`fps: 'all'`) builds no worker and keeps recording.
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
          // The sentinel stands for "the application supplies its own Trusted Types policy" (a function cannot be serialised
          // into the init script, so the page builds it).
          let canvas: unknown = canvasOption;
          if (canvasOption === 'APP_POLICY') {
            const tt = (
              window as unknown as {
                trustedTypes?: {
                  createPolicy(n: string, p: { createScriptURL(u: string): string }): unknown;
                };
              }
            ).trustedTypes;
            canvas = {
              trustedTypesPolicy: tt?.createPolicy('app-worker-policy', {
                createScriptURL: (u: string) => u,
              }),
            };
          }
          w.__E2E_OPTIONS__ = { replay: { canvas } };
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

  const expectCanvasWorks = (out: Outcome) => {
    expect(out.replayTypes).toContain(2); // the FullSnapshot
    expect(out.canvasMutations).toBeGreaterThan(0); // the snapshot worker really ran: the frames are in the stream
    expect(out.pageErrors).toEqual([]);
    expect(out.sdkErrors).toEqual([]);
  };
  const expectCanvasSkipped = (out: Outcome) => {
    expect(out.replayTypes).toContain(2); // the DOM replay survived
    expect(out.canvasMutations).toBe(0);
    expect(out.pageErrors).toEqual([]);
    expect(out.sdkErrors).toHaveLength(1);
    expect(out.sdkErrors[0]).toMatch(/Trusted Types/);
    expect(out.sdkErrors[0]).toMatch(/canvas/i);
    expect(out.sdkErrors[0]).toMatch(/bugsee-rrweb/);
    expect(out.violations.length).toBeGreaterThanOrEqual(1);
  };

  it('enforcing page, no allowlist: snapshot canvas works through the private bugsee-rrweb policy, no notice, no violation', async (ctx) => {
    const out = await run(TT, true);
    if (out === 'unsupported') return ctx.skip();
    expectCanvasWorks(out);
    expect(out.violations).toEqual([]);
  }, 120_000);

  it('an allowlist that includes bugsee-rrweb: snapshot canvas works, no violation', async (ctx) => {
    const out = await run(`${TT}; trusted-types bugsee-rrweb`, true);
    if (out === 'unsupported') return ctx.skip();
    expectCanvasWorks(out);
    expect(out.violations).toEqual([]);
  }, 120_000);

  it('an allowlist that excludes bugsee-rrweb: snapshot canvas is skipped with ONE clear notice, the DOM replay survives', async (ctx) => {
    const out = await run(`${TT}; trusted-types some-other-policy`, true);
    if (out === 'unsupported') return ctx.skip();
    expectCanvasSkipped(out);
  }, 120_000);

  it('an allowlist that excludes bugsee-rrweb but the app supplies its own policy: snapshot canvas works', async (ctx) => {
    const out = await run(`${TT}; trusted-types app-worker-policy`, 'APP_POLICY');
    if (out === 'unsupported') return ctx.skip();
    expectCanvasWorks(out);
    // the app's policy is tried first: bugsee-rrweb is never created, so the allowlist never refuses it (no violation)
    expect(out.violations).toEqual([]);
  }, 120_000);

  it('an app policy that refuses, on an allowlist without bugsee-rrweb: skipped with the notice', async (ctx) => {
    const out = await run(`${TT}; trusted-types app-worker-policy`, 'APP_POLICY', () => {
      // wrap createPolicy so the app's policy answers an error for every URL
      const tt = (
        window as unknown as { trustedTypes?: { createPolicy: (...a: unknown[]) => unknown } }
      ).trustedTypes;
      if (tt === undefined) return;
      const real = tt.createPolicy.bind(tt);
      tt.createPolicy = (name: unknown) =>
        real(name, {
          createScriptURL() {
            throw new Error('app says no');
          },
        });
    });
    if (out === 'unsupported') return ctx.skip();
    expectCanvasSkipped(out);
  }, 120_000);

  const throwingDefault = () => {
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
  };

  // A default policy only sees plain STRINGS: the recorder's named policy hands the engine a TrustedScriptURL, so a default policy
  // that refuses everything does not matter while `bugsee-rrweb` is allowed.
  it.skipIf(engine.name !== 'Chromium')(
    'a default policy that throws does not matter while bugsee-rrweb is allowed: snapshot canvas works',
    async () => {
      const out = await run(`${TT}; trusted-types default bugsee-rrweb`, true, throwingDefault);
      if (out === 'unsupported') throw new Error('Chromium implements Trusted Types');
      expectCanvasWorks(out);
    },
    120_000,
  );

  // Both refuse (a default policy that THROWS a plain Error, and an allowlist without bugsee-rrweb): the engine rethrows the default
  // policy's error from the Worker constructor, the recorder would fail to start, so snapshot canvas goes OFF and the replay survives.
  it.skipIf(engine.name !== 'Chromium')(
    'a default policy that throws plus an allowlist without bugsee-rrweb: snapshot canvas OFF with the notice, DOM replay survives',
    async () => {
      const out = await run(`${TT}; trusted-types default`, true, throwingDefault);
      if (out === 'unsupported') throw new Error('Chromium implements Trusted Types');
      expectCanvasSkipped(out);
    },
    120_000,
  );

  // A default policy is told the SINK name: this one accepts only the Worker constructor, so with bugsee-rrweb refused the page still
  // lets the recorder build its worker from the plain strings and snapshot canvas must stay ON (a script-src probe would have
  // switched it off).
  it.skipIf(engine.name !== 'Chromium')(
    'a default policy that accepts the Worker sink, bugsee-rrweb refused: snapshot canvas stays ON, no notice',
    async () => {
      const out = await run(`${TT}; trusted-types default`, true, () => {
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
      expectCanvasWorks(out);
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
