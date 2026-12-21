// REAL-BROWSER e2e of opt-in CPU profiling (#508): the JS Self-Profiling API exists only in Chromium and only on a page served
// with `Document-Policy: js-profiling`. With the header, a report carries `profile.json` (a V8 cpuprofile) whose call tree names
// the busy function the page ran, with the script URL sanitized. Without it the constructor throws: the SDK reports ONE error
// and attaches nothing.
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

const PAGE = `<!doctype html><html><head><title>profiling e2e</title></head><body>
<script>
function spinForProfile(ms) { const end = performance.now() + ms; while (performance.now() < end) {} }
window.spinForProfile = spinForProfile;
</script>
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
    // `/policy` is served WITH the document policy, `/plain` without.
    const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8' };
    if ((req.url ?? '').startsWith('/policy')) headers['document-policy'] = 'js-profiling';
    res.writeHead(200, headers);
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

interface CpuProfile {
  nodes: Array<{
    id: number;
    callFrame: { functionName: string; url: string; lineNumber: number };
    children?: number[];
    hitCount: number;
  }>;
  startTime: number;
  endTime: number;
  samples: number[];
  timeDeltas: number[];
}

describe('CPU profiling - real Chromium (#508)', () => {
  let browser: Browser;
  let script: string;
  beforeAll(async () => {
    script = await bundleScenario();
    browser = await chromium.launch({ headless: true });
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
  });

  async function run(path: string, options: Record<string, unknown>) {
    const collector = await startMockCollector();
    const server = await startPageServer(script);
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.addInitScript(
        ([collectorUrl, opts]) => {
          const w = window as unknown as Record<string, unknown>;
          w.__E2E_COLLECTOR__ = collectorUrl;
          w.__E2E_OPTIONS__ = opts;
        },
        [collector.url, options] as const,
      );
      await page.goto(`${server.url}${path}`);
      await page.waitForFunction(
        () => (window as unknown as { __ready?: boolean }).__ready === true,
      );
      const sdkErrors = await page.evaluate(async () => {
        const w = window as unknown as {
          spinForProfile(ms: number): void;
          __sdkErrors: string[];
          __bugsee: { logException(e: unknown): Promise<unknown>; flush(): Promise<unknown> };
        };
        w.spinForProfile(250);
        await w.__bugsee.logException(new Error('profile me'));
        await w.__bugsee.flush();
        return w.__sdkErrors;
      });
      const bundles = parseBundles(collector);
      expect(bundles).toHaveLength(1);
      assertNoContractViolations(collector);
      const bundle = bundles[0];
      if (bundle === undefined) throw new Error('no bundle');
      return { bundle, sdkErrors };
    } finally {
      await context.close();
      await server.close();
      await collector.close();
    }
  }

  it('attaches a cpuprofile naming the busy function when served with Document-Policy: js-profiling', async () => {
    const { bundle, sdkErrors } = await run('/policy?token=SECRET123', {
      profiling: true,
      profilingSamplingIntervalMicros: 10_000,
    });
    expect(sdkErrors.filter((e) => e.includes('js-profiling'))).toEqual([]);
    const profile = readJson<CpuProfile>(bundle, 'profile.json');
    expect(profile.samples.length).toBeGreaterThan(5);
    expect(profile.timeDeltas).toHaveLength(profile.samples.length);
    expect(profile.endTime).toBeGreaterThanOrEqual(profile.startTime);
    const ids = new Set(profile.nodes.map((n) => n.id));
    for (const id of profile.samples) expect(ids.has(id)).toBe(true);
    const spin = profile.nodes.find((n) => n.callFrame.functionName === 'spinForProfile');
    expect(spin?.hitCount).toBeGreaterThan(5);
    // The frame's script is the page itself: its URL is sanitized.
    expect(spin?.callFrame.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/policy/);
    for (const file of Object.values(bundle.files)) {
      expect(new TextDecoder().decode(file as Uint8Array)).not.toContain('SECRET123');
    }
  }, 120_000);

  it('reports once and attaches no profile without the document policy', async () => {
    const { bundle, sdkErrors } = await run('/plain', { profiling: true });
    expect(sdkErrors.filter((e) => e.includes('Document-Policy: js-profiling'))).toHaveLength(1);
    expect(bundle.files['profile.json']).toBeUndefined();
  }, 120_000);

  it('attaches no profile when profiling is not enabled, even with the policy', async () => {
    const { bundle } = await run('/policy', {});
    expect(bundle.files['profile.json']).toBeUndefined();
  }, 120_000);
});
