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
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const scenarioPath = fileURLToPath(new URL('../app/report-dialog-scenario.ts', import.meta.url));

const HEAVY_MS = Number(process.env.HEAVY_MS ?? 125_000);
const HEAVY_SOURCE = (() => {
  let seed = 12345;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const fns: string[] = [];
  for (let i = 0; i < 300; i++) {
    const a = Math.floor(rnd() * 300);
    const b = Math.floor(rnd() * 300);
    fns.push(
      `function heavy${i}(d){ if (d <= 0) { return i0 = (i0 + 1) | 0; } return Math.random() < .5 ? heavy${a}(d - 1) : heavy${b}(d - 1); }`,
    );
  }
  return `var i0 = 0; ${fns.join('\n')}
window.runHeavy = function (ms) { const end = performance.now() + ms; while (performance.now() < end) { window['heavy' + Math.floor(Math.random() * 300)](2 + Math.floor(Math.random() * 8)); } };`;
})();

const PAGE = `<!doctype html><html><head><title>profiling e2e</title></head><body>
<script>
function spinForProfile(ms) { const end = performance.now() + ms; while (performance.now() < end) {} }
window.spinForProfile = spinForProfile;
// A stack-diverse workload (#568): 300 named functions with a fixed random call graph, depth up to 9, walked along a
// random path, so nearly every sample is a NEW call stack (the worst case for the retained size).
${HEAVY_SOURCE}
</script>
<script src="/stamped.js?v=2"></script>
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
    if ((req.url ?? '/').startsWith('/stamped.js')) {
      // What the build plugin's injected stub does: register this script's debug id under the stack whose TOP frame is the
      // script itself, so a crash frame (and now a profile frame) of this script joins to its source map.
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(
        `(window._bugseeDebugIds = window._bugseeDebugIds || {})[new Error().stack] = 'e2e-debug-id-1';\nfunction spinStamped(ms) { const end = performance.now() + ms; while (performance.now() < end) {} }\nwindow.spinStamped = spinStamped;`,
      );
      return;
    }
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
  debugIds?: Record<string, string>;
  bugsee?: { timeOriginEpochMs: number };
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

  async function run(
    path: string,
    options: Record<string, unknown>,
    work?: (page: Page) => Promise<unknown>,
  ) {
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
      const extra = await work?.(page);
      const sdkErrors = await page.evaluate(async (spin) => {
        const w = window as unknown as {
          spinForProfile(ms: number): void;
          __sdkErrors: string[];
          __bugsee: { logException(e: unknown): Promise<unknown>; flush(): Promise<unknown> };
        };
        if (spin) w.spinForProfile(250);
        await w.__bugsee.logException(new Error('profile me'));
        await w.__bugsee.flush();
        return w.__sdkErrors;
      }, work === undefined);
      const bundles = parseBundles(collector);
      expect(bundles).toHaveLength(1);
      assertNoContractViolations(collector);
      const bundle = bundles[0];
      if (bundle === undefined) throw new Error('no bundle');
      return { bundle, sdkErrors, extra };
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

  it('carries debugIds keyed by the exact callFrame.url of a stamped script, and a wall-clock anchor that places the samples (#621)', async () => {
    const before = Date.now();
    const { bundle, extra } = await run(
      '/policy',
      { profiling: true, profilingSamplingIntervalMicros: 10_000 },
      async (page) => {
        await page.evaluate(() =>
          (window as never as { spinStamped(ms: number): void }).spinStamped(300),
        );
        return page.evaluate(() => performance.timeOrigin);
      },
    );
    const after = Date.now();
    const profile = readJson<CpuProfile>(bundle, 'profile.json');
    const urls = new Set(profile.nodes.map((n) => n.callFrame.url));
    const stamped = profile.nodes.find((n) => n.callFrame.functionName === 'spinStamped');
    expect(stamped?.callFrame.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/stamped\.js\?v=2$/);
    // only the stamped script has an entry, and its key is the profile's own url string
    expect(profile.debugIds).toEqual({ [stamped?.callFrame.url as string]: 'e2e-debug-id-1' });
    for (const key of Object.keys(profile.debugIds ?? {})) expect(urls.has(key)).toBe(true);
    // the anchor is the wall time of the page clock's zero (about performance.timeOrigin), and the profile's last sample lands
    // inside the test's wall-clock span
    const anchor = profile.bugsee?.timeOriginEpochMs as number;
    expect(Math.abs(anchor - (extra as number))).toBeLessThanOrEqual(50);
    const lastSampleMs = anchor + profile.endTime / 1000;
    expect(lastSampleMs).toBeGreaterThan(before);
    expect(lastSampleMs).toBeLessThan(after + 1000);
    // DevTools and speedscope read the standard keys only: the document is still a well-formed .cpuprofile
    expect(profile.timeDeltas).toHaveLength(profile.samples.length);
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

  // Hide / show the tab the way the page sees it (the SDK listens to `visibilitychange` on the document).
  const setVisibility = (page: Page, state: 'hidden' | 'visible') =>
    page.evaluate((st) => {
      Object.defineProperty(document, 'visibilityState', { value: st, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);

  it('pauses while the tab is hidden: the gap shows as one real interval, and nothing is sampled meanwhile (#568)', async () => {
    const { bundle } = await run(
      '/policy',
      { profiling: true, profilingSamplingIntervalMicros: 10_000 },
      async (page) => {
        await page.evaluate(() =>
          (window as never as { spinForProfile(ms: number): void }).spinForProfile(5500),
        );
        await setVisibility(page, 'hidden');
        await page.waitForTimeout(2500);
        await setVisibility(page, 'visible');
        await page.evaluate(() =>
          (window as never as { spinForProfile(ms: number): void }).spinForProfile(300),
        );
      },
    );
    const profile = readJson<CpuProfile>(bundle, 'profile.json');
    const biggestGapUs = Math.max(...profile.timeDeltas);
    expect(biggestGapUs).toBeGreaterThan(2_000_000); // ~2.5 s hidden, no samples in it
    // the sample right before the gap is a (program) filler, not the busy function charged for the whole pause
    const gapAt = profile.timeDeltas.indexOf(biggestGapUs);
    const before = profile.nodes.find((n) => n.id === profile.samples[gapAt - 1]);
    expect(before?.callFrame.functionName).toBe('(program)');
    expect(biggestGapUs).toBeLessThan(5_000_000);
    expect(profile.samples.length).toBeGreaterThan(300); // both sides of the gap
    const ids = new Set(profile.nodes.map((n) => n.id));
    for (const id of profile.samples) expect(ids.has(id)).toBe(true);
    expect(profile.timeDeltas.every((d) => d >= 0)).toBe(true);
  }, 120_000);

  it('a report right after a resume still carries the samples from just before the hide (#568)', async () => {
    const { bundle } = await run(
      '/policy',
      { profiling: true, profilingSamplingIntervalMicros: 10_000 },
      async (page) => {
        await page.evaluate(() =>
          (window as never as { spinForProfile(ms: number): void }).spinForProfile(400),
        );
        await setVisibility(page, 'hidden');
        await page.waitForTimeout(200);
        await setVisibility(page, 'visible');
      },
    );
    const profile = readJson<CpuProfile>(bundle, 'profile.json');
    const spin = profile.nodes.find((n) => n.callFrame.functionName === 'spinForProfile');
    expect(spin?.hitCount).toBeGreaterThan(10);
  }, 120_000);

  it('stack-diverse worst case over TWO 60 s chunks stays under the memory backstop: untruncated, bounded profile.json and heap (#568)', async () => {
    const { bundle, extra } = await run(
      '/policy',
      { profiling: true, profilingSamplingIntervalMicros: 10_000, maxRecordingTime: 600 },
      async (page) => {
        const cdp = await page.context().newCDPSession(page);
        const heap = async () => {
          await cdp.send('HeapProfiler.collectGarbage');
          return ((await cdp.send('Runtime.getHeapUsage')) as { usedSize: number }).usedSize;
        };
        const before = await heap();
        // In 1 s slices from Node, so the page's event loop turns between them: a single long synchronous block
        // would hold back the 60 s chunk timer and the buffer-full rotation, and only ONE chunk would ever exist.
        for (let spent = 0; spent < HEAVY_MS; spent += 1000) {
          await page.evaluate(
            (ms) => (window as never as { runHeavy(ms: number): void }).runHeavy(ms),
            1000,
          );
        }
        const after = await heap();
        return { before, after };
      },
    );
    const profile = readJson<CpuProfile & { bugsee?: unknown }>(bundle, 'profile.json');
    const bytes = (bundle.files['profile.json'] as Uint8Array).byteLength;
    const heap = extra as { before: number; after: number };
    console.log(
      `[#568 measurement] run=${HEAVY_MS / 1000}s samples=${profile.samples.length} nodes=${profile.nodes.length} profile.json=${(bytes / 1024).toFixed(0)}KB retainedHeap=${((heap.after - heap.before) / 1024).toFixed(0)}KB`,
    );
    expect(profile.bugsee).toEqual({ timeOriginEpochMs: expect.any(Number) }); // an untruncated profile carries only the anchor
    // The profile really spans more than one chunk: losing the earlier chunks would fail this.
    expect((profile.endTime - profile.startTime) / 1e6).toBeGreaterThan(HEAVY_MS / 1000 - 20);
    expect(profile.samples.length).toBeGreaterThan(500);
    expect(bytes).toBeLessThan(30 * 1024 * 1024);
    expect(heap.after - heap.before).toBeLessThan(30 * 1024 * 1024);
  }, 300_000);
});
