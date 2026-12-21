// REAL Chromium e2e for the opt-in `cpu_pressure` trace (#571): the real browser launch, the real Compute Pressure API
// (driven by the DevTools pressure-state override, so no CPU load is needed) and the uploaded bundle. Chromium only: the
// API does not exist elsewhere. Asserts the OPT-IN direction both ways and that `thermal_state` is never written.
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
import { type Browser, type BrowserContext, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const scenarioPath = fileURLToPath(new URL('../app/report-dialog-scenario.ts', import.meta.url));
const PAGE = `<!doctype html><html><head><title>cpu pressure e2e</title></head><body>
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

interface TraceEntry {
  name: string;
  value: unknown;
}

describe('cpu_pressure - real Chromium (#571)', () => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    script = await bundleScenario();
    browser = await chromium.launch({ headless: true });
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
  });

  async function run(
    options: Record<string, unknown>,
    states: string[],
  ): Promise<{ traces: TraceEntry[]; supported: boolean }> {
    const collector = await startMockCollector();
    const server = await startPageServer(script);
    let context: BrowserContext | undefined;
    try {
      context = await browser.newContext();
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      let overrideOk = true;
      try {
        await cdp.send('Emulation.setPressureSourceOverrideEnabled', {
          enabled: true,
          source: 'cpu',
        });
      } catch {
        overrideOk = false;
      }
      await page.addInitScript(
        ([url, opts]) => {
          const w = window as unknown as Record<string, unknown>;
          w.__E2E_COLLECTOR__ = url;
          w.__E2E_OPTIONS__ = opts;
        },
        [collector.url, options] as const,
      );
      await page.goto(server.url);
      await page.waitForFunction(
        () => (window as unknown as { __ready?: boolean }).__ready === true,
      );
      const supported = overrideOk && (await page.evaluate(() => 'PressureObserver' in window));
      if (supported) {
        for (const state of states) {
          await cdp.send('Emulation.setPressureStateOverride', {
            source: 'cpu',
            state: state as never,
          });
          await page.waitForTimeout(1500);
        }
      }
      await page.evaluate(async () => {
        const w = window as unknown as {
          __bugsee: { logException(e: unknown): Promise<unknown>; flush(): Promise<unknown> };
        };
        await w.__bugsee.logException(new Error('cpu pressure report'));
        await w.__bugsee.flush();
      });
      const bundles = parseBundles(collector);
      expect(bundles).toHaveLength(1);
      assertNoContractViolations(collector);
      const bundle = bundles[0];
      if (bundle === undefined) throw new Error('no bundle');
      return { traces: readJson<TraceEntry[]>(bundle, 'traces.system.json'), supported };
    } finally {
      await context?.close();
      await server.close();
      await collector.close();
    }
  }

  it('opted in: writes the API states under cpu_pressure, never thermal_state', async () => {
    const { traces, supported } = await run({ captureCpuPressure: true }, [
      'nominal',
      'serious',
      'critical',
    ]);
    expect(supported).toBe(true);
    const values = traces.filter((t) => t.name === 'cpu_pressure').map((t) => t.value);
    expect(values).toEqual(expect.arrayContaining(['nominal', 'serious', 'critical']));
    for (const v of values) expect(['nominal', 'fair', 'serious', 'critical']).toContain(v);
    expect(traces.some((t) => t.name === 'thermal_state')).toBe(false);
  }, 120_000);

  it('default: nothing is written under cpu_pressure or thermal_state', async () => {
    const { traces, supported } = await run({}, ['serious']);
    expect(supported).toBe(true); // the override worked, so a delivery WOULD have happened had the option been on
    expect(traces.some((t) => t.name === 'cpu_pressure' || t.name === 'thermal_state')).toBe(false);
  }, 120_000);
});
