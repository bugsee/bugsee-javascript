// REAL-BROWSER Trusted Types e2e (#522). The page is served with `Content-Security-Policy: require-trusted-types-for 'script'`, so
// the engine THROWS a TypeError (and raises `securitypolicyviolation`) when a string reaches an HTML / script sink
// (`innerHTML`, `insertAdjacentHTML`, `document.write`, `srcdoc`, `new Function`, `eval`, a string `setTimeout`, `new Worker(url)`, ...).
// The full browser SDK is launched with session replay (and the canvas add-on, in both its draw-call and snapshot modes: the snapshot
// mode's image-bitmap worker is a known sink, #545), the report dialog is opened and sent, and nothing the SDK does may trip a sink: no `securitypolicyviolation`, no TypeError
// out of the page, no console error naming Trusted Types, no SDK `onError`, and no `csp.violation` breadcrumb in the uploaded bundle.
//
// The lint rule (scripts/lint/no-trusted-types-sinks.grit) keeps source from growing a sink; this proves the BUNDLED SDK, the vendored
// rrweb fork included, is clean on a real engine. A CONTROL makes it non-vacuous: the page itself assigns `innerHTML` and the harness
// requires that to be refused on engines that implement Trusted Types (Chromium; Firefox 148+; WebKit 26+). An engine without `window.trustedTypes`
// skips; one that has it but lets the control through FAILS, rather than passing a test that proved nothing.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  assertBundleIntegrity,
  assertNoContractViolations,
  parseBundles,
  readJson,
  startMockCollector,
} from '@bugsee/e2e-kit';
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

const POLICY = "require-trusted-types-for 'script'";
const PAGE = `<!doctype html><html><head><title>trusted types e2e</title></head><body>
<h1>Acme</h1><p>some text</p><input type="text" name="q" value="">
<canvas id="c" width="120" height="60"></canvas>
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
      'content-security-policy': POLICY,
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

const HOST = '[data-bugsee-report-dialog]';

describe.each(ENGINES)('SDK under require-trusted-types-for - real $name (#522)', (engine) => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    script = await bundleScenario();
    browser = await engine.launch();
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
  });

  // The three replay shapes. The snapshot-mode canvas (the add-on's default fps) builds its image-bitmap worker in the vendored rrweb
  // record bundle with `new Worker(<blob: or data: string>)`, a Trusted Types sink (TrustedScriptURL): the recorder fails to start and
  // the replay is lost (#545, a fix needed in the bugsee/rrweb fork). It is held here as an EXPECTED failure of the very
  // same scenario, so it flips, and must be switched to a plain `it`, the day the fork is fixed. Draw-call canvas builds no worker.
  const SHAPES = [
    { label: 'replay', replay: true, known: false },
    { label: "replay + canvas fps 'all'", replay: { canvas: { fps: 'all' } }, known: false },
    { label: 'replay + canvas snapshots (#545)', replay: { canvas: true }, known: true },
  ];
  for (const shape of SHAPES) {
    const title = shape.known
      ? `launches with ${shape.label}: trips ONLY the known Worker sink (expected failure, flips when fixed)`
      : `launches with ${shape.label}, opens and sends the report dialog without touching a sink`;
    it(title, async (ctx) => {
      if (!shape.known) {
        if ((await scenario(shape.replay)) === 'unsupported') ctx.skip();
        return;
      }
      // The expected failure must be the Trusted Types refusal itself, not any unrelated breakage (a timeout, a selector).
      // When #545 is fixed this block throws "expected a rejection", which is the cue to make the shape a plain one.
      const failure = await scenario(shape.replay).then(
        (ran) => {
          if (ran === 'unsupported') ctx.skip();
          return undefined;
        },
        (error: unknown) => String(error),
      );
      expect(failure, 'the shape now passes: #545 is fixed, drop the known flag').toBeDefined();
      // The violation is the Worker construction (its sample/target names it), not just any Trusted Types one.
      const PREFIX = 'Error: Trusted Types violations before the control: ';
      expect(failure).toMatch(new RegExp(`^${PREFIX}`));
      // EVERY violation is a Worker construction (the blob: one and its data: fallback); nothing else rides along.
      for (const violation of (failure as string).slice(PREFIX.length).split(' | ')) {
        expect(violation).toContain('Worker constructor|');
      }
    }, 120_000);
  }

  async function scenario(
    replay: boolean | Record<string, unknown>,
  ): Promise<'ran' | 'unsupported'> {
    const collector = await startMockCollector();
    const server = await startPageServer(script);
    const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    try {
      const page = await context.newPage();
      page.on('console', (m) => {
        if (m.type() === 'error') consoleErrors.push(m.text());
      });
      page.on('pageerror', (e) => pageErrors.push(String(e)));
      await page.addInitScript(
        ([collectorUrl, replayOption]) => {
          const w = window as unknown as Record<string, unknown>;
          w.__E2E_COLLECTOR__ = collectorUrl;
          w.__E2E_OPTIONS__ = { replay: replayOption };
          const violations: string[] = [];
          w.__violations = violations;
          document.addEventListener('securitypolicyviolation', (e) => {
            violations.push(`${e.violatedDirective} ${e.blockedURI} ${e.sample}`);
          });
        },
        [collector.url, replay] as const,
      );
      await page.goto(server.url);
      await page.waitForFunction(
        () => (window as unknown as { __ready?: boolean }).__ready === true,
      );

      // Launch (and the recorder's lazy start) must already be clean BEFORE the control adds a violation of its own.
      // The canvas-snapshot shape is EXPECTED to violate at recorder start: wait for it (up to 10 s) so a slow runner cannot let it
      // land after the control. The settle below still covers the other shapes, whose assertion is an absence.
      if (typeof replay === 'object' && replay.canvas === true) {
        await page
          .waitForFunction(
            () => (window as unknown as { __violations: string[] }).__violations.length > 0,
            undefined,
            { timeout: 10_000 },
          )
          .catch(() => undefined); // none arrived: the assertions below say so
      }
      await page.waitForTimeout(2500); // generous: the lazy replay import and the recorder's start (and a canvas worker) land in it
      const TT_TEXT = /trusted[ -]?types|TrustedHTML|TrustedScript|injection sink/i;
      const preViolations = await page.evaluate(
        () => (window as unknown as { __violations: string[] }).__violations,
      );
      if (preViolations.length > 0) {
        // Thrown as text: the known-failure shape below pins its reason on it (the assertion's diff is cut short).
        throw new Error(
          `Trusted Types violations before the control: ${preViolations.join(' | ')}`,
        );
      }
      expect(consoleErrors.filter((t) => TT_TEXT.test(t)).join('\n')).toBe('');

      // CONTROL: the engine really enforces the policy, or this test proves nothing.
      const control = await page.evaluate(() => {
        if (!('trustedTypes' in window)) return 'unsupported';
        try {
          document.body.insertAdjacentHTML('beforeend', '<i>control</i>');
          return 'allowed';
        } catch (e) {
          return (e as Error).name === 'TypeError' ? 'enforced' : `odd:${String(e)}`;
        }
      });
      if (control === 'unsupported') return 'unsupported';
      expect(control).toBe('enforced');
      await page.waitForTimeout(300); // the control's own console error arrives asynchronously
      const controlConsoleErrors = consoleErrors.length;
      const controlViolations = await page.evaluate(
        () => (window as unknown as { __violations: string[] }).__violations.length,
      );
      // The engine reported the control's refusal as a violation event too (so a silent SDK violation would be seen).
      // EXACTLY the control's own violation (its sample names the control markup), so an SDK one cannot hide inside the count.
      expect(controlViolations).toBe(1);
      expect(
        (
          await page.evaluate(() => (window as unknown as { __violations: string[] }).__violations)
        )[0],
      ).toContain('control');

      // Give the recorder something to see: DOM churn, canvas drawing, typing, then open and send the dialog.
      await page.evaluate(() => {
        const c = document.getElementById('c') as HTMLCanvasElement;
        const g = c.getContext('2d') as CanvasRenderingContext2D;
        g.fillStyle = '#c33';
        g.fillRect(10, 10, 50, 30);
        const p = document.createElement('p');
        p.textContent = 'added after launch';
        document.body.append(p);
      });
      await page.waitForTimeout(800); // the recorder's frame-batched canvas and mutation work lands before the report
      await page.evaluate(() => {
        (window as unknown as { __bugsee: { log(m: string): void } }).__bugsee.log('before dialog');
        void (
          window as unknown as { __bugsee: { showReportDialog(): Promise<unknown> } }
        ).__bugsee.showReportDialog();
      });
      await page.waitForSelector(HOST, { state: 'attached' });
      await page.keyboard.type('Trusted Types check');
      await page.locator(`${HOST} >> css=button[data-action="send"]`).click();

      const deadline = Date.now() + 30_000;
      while (collector.uploads.length < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      // Let the recorder's async work (canvas worker, mutation batches) settle before judging the page.
      await page.waitForTimeout(1500);

      const violations = await page.evaluate(
        () => (window as unknown as { __violations: string[] }).__violations,
      );
      const sdkErrors = await page.evaluate(
        () => (window as unknown as { __sdkErrors: string[] }).__sdkErrors,
      );
      // Nothing after the control's own violation(s) came from the SDK (launch was proven clean before it).
      expect(violations.slice(controlViolations)).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(sdkErrors).toEqual([]);
      expect(consoleErrors.slice(controlConsoleErrors).filter((t) => TT_TEXT.test(t))).toEqual([]);

      const [bundle] = parseBundles(collector);
      expect(bundle).toBeDefined();
      assertBundleIntegrity(bundle as NonNullable<typeof bundle>);
      assertNoContractViolations(collector);
      const crumbs = readJson<{ category: string; data?: Record<string, unknown> }[]>(
        bundle as NonNullable<typeof bundle>,
        'breadcrumbs',
      ).filter((c) => c.category === 'csp.violation');
      // The SDK captures the control's own violation as a breadcrumb (#494); nothing else may be there.
      expect(crumbs.length).toBeLessThanOrEqual(controlViolations);
      for (const c of crumbs) {
        expect(String(c.data?.effectiveDirective)).toBe('require-trusted-types-for');
      }

      // The replay really recorded (a FullSnapshot, type 2), so "no violation" is not "nothing ran".
      const replayBin = (bundle as NonNullable<typeof bundle>).files['replay.bin'];
      expect(replayBin).toBeDefined();
      const events = JSON.parse(strFromU8(gunzipSync(replayBin as Uint8Array))) as {
        type: number;
        data?: { source?: number };
      }[];
      expect(events.some((e) => e.type === 2)).toBe(true);
      if (typeof replay === 'object' && replay.canvas !== undefined) {
        // The canvas add-on really attached: the draw call is in the stream (IncrementalSnapshot type 3, CanvasMutation source 9),
        // so a clean run of the canvas shape is not "the add-on never started".
        expect(events.some((e) => e.type === 3 && e.data?.source === 9)).toBe(true);
      }
    } finally {
      await context.close();
      await server.close();
      await collector.close();
    }
    return 'ran';
  }
});
