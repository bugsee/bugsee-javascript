// #749: a report assembled inside `ctx.waitUntil` must not hold the isolate, on REAL workerd (Miniflare). Same idea as
// `report-block.e2e.ts` (#738, Node/Bun): the longest wait of a request that arrives WHILE the report is being built, paced
// versus an in-test baseline (the SDK handed a scheduler without `yield`: no pacing, as before #749, though also without the deferred-timers wrapper of the default), the paced figure is the best of a few runs, the unpaced baseline their median.
//
// A deployed Worker's clock does not advance during pure CPU work, so the block is measured from outside, as the latency of
// `/state` requests polled while the report builds. The fixture starts the report only after its response is out: started at once,
// most of it ran before the polling did, and what was timed was the upload (#1033).
// The mock collector runs in this process and holds it while it validates the upload (about 250 ms on a CI runner), so a poll is counted
// only until the upload arrives (#1046).
//
// Two workers are run: `@bugsee/cloudflare` (nodejs_compat: `setImmediate` exists) and
// the plain `@bugsee/vercel-edge` on a workerd with NO compatibility flags (no `setImmediate`: the 0 ms timer turn; a MessageChannel
// message was measured NOT to let another request in), and both must still deliver the whole report from `waitUntil` (a yield that
// never came back would leave `/state` at `running`).
import { fileURLToPath } from 'node:url';
import { strFromU8, unzipSync } from '@bugsee/util';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type MockCollector, startMockCollector } from './collector';
import { bundleWorkerEntry } from './edge-bundle';

const RUNS = 3;
const MAX_RATIO = 0.5;
const ABSOLUTE_CAP_MS = 300;
/** The unpaced baseline must stall at least this long (workerd answers a no-op request in ~30 ms) for the comparison to discriminate. */
const MIN_DISCRIMINATING_BASELINE_MS = 100;
/** Bounded: past this size the report has an unsplit step of its own (measured ~600 ms on workerd at 800k lines; the same cap is kept for the worker), which no pacing touches. */
const FIXTURE_LINES = [200_000, 400_000];
const DONE_DEADLINE_MS = 120_000;

interface Measured {
  longestBlockMs: number;
  wallMs: number;
  logLines: number;
}

const targets = [
  {
    name: '@bugsee/cloudflare (nodejs_compat)',
    file: 'edge-report-block-cloudflare.ts',
    flags: ['nodejs_compat'],
  },
  {
    name: '@bugsee/vercel-edge (no compat flags: no setImmediate, timer turn)',
    file: 'edge-report-block-plain.ts',
    flags: [],
  },
] as const;

describe.each(
  targets,
)('a report built in waitUntil does not hold the isolate (#749): $name', (target) => {
  let mf: Miniflare;
  let collector: MockCollector;

  beforeAll(async () => {
    collector = await startMockCollector();
    const script = await bundleWorkerEntry(
      fileURLToPath(new URL(`../app/${target.file}`, import.meta.url)),
    );
    mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: [{ type: 'ESModule', path: 'worker.mjs', contents: script }],
        compatibilityFlags: [...target.flags],
        compatibilityDate: '2026-07-01',
        // The fixture's console output IS the captured data (hundreds of thousands of lines): drained, not echoed to this process.
        handleStructuredLogs: () => {},
      }),
    );
    await mf.ready;
  }, 120_000);
  afterAll(async () => {
    await mf?.dispose();
    await collector?.close();
  });

  const measure = async (
    noYield: boolean,
    lines: number,
    flow: 'awaited' | 'adapter' = 'awaited',
  ): Promise<Measured> => {
    collector.uploads.length = 0;
    const query = `flow=${flow}&lines=${lines}&yield=${noYield ? 'off' : 'on'}&collector=${encodeURIComponent(collector.url)}`;
    const started = await mf.dispatchFetch(`http://x/start?${query}`);
    expect(await started.text()).toBe('accepted'); // the response is out: everything after this is the waitUntil'd report
    const begin = performance.now();
    let longest = 0;
    let state = '';
    while (state !== 'done') {
      const at = performance.now();
      state = await (await mf.dispatchFetch('http://x/state')).text();
      // The collector records an upload, then validates it for about 250 ms on a CI runner, in THIS process (#1046): a poll that
      // was in flight then measures the collector, not the isolate. The report is assembled before it is sent, so nothing is lost.
      if (collector.uploads.length === 0) longest = Math.max(longest, performance.now() - at);
      expect(state.startsWith('failed'), state).toBe(false);
      expect(performance.now() - begin, 'the waitUntil report never finished').toBeLessThan(
        DONE_DEADLINE_MS,
      );
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(collector.uploads).toHaveLength(1); // it LEFT, from inside waitUntil
    const files = unzipSync(collector.uploads[0]?.body as Uint8Array);
    const logs = JSON.parse(strFromU8(files['logs.json'] as Uint8Array)) as Array<{
      message?: string;
    }>;
    const logLines = logs.filter((l) => String(l.message ?? '').includes('edge-block line')).length;
    return { longestBlockMs: longest, wallMs: performance.now() - begin, logLines };
  };

  it("the longest block stays well under an unpaced report's, with the same content, and the report leaves from waitUntil", async (context) => {
    let lines = 0;
    const unpaced: Measured[] = [];
    // A single unpaced sample can miss the block (a stall is a property of the machine at that moment): two decide whether the size
    // discriminates, and both count in the baseline.
    const stalled = (): number => Math.max(...unpaced.map((r) => r.longestBlockMs));
    for (const size of FIXTURE_LINES) {
      lines = size;
      unpaced.length = 0;
      unpaced.push(await measure(true, size));
      unpaced.push(await measure(true, size));
      if (stalled() >= MIN_DISCRIMINATING_BASELINE_MS) break;
    }
    const paced: Measured[] = [];
    paced.push(await measure(false, lines));
    for (let run = 1; run < RUNS; run += 1) {
      unpaced.push(await measure(true, lines));
      paced.push(await measure(false, lines));
    }
    const best = (runs: Measured[]): number => Math.min(...runs.map((r) => r.longestBlockMs));
    // The baseline is the MEDIAN: a first run in a fresh isolate can miss the stall entirely (seen: 2 ms against 140 ms for the others),
    // so the minimum would be a run that did not stall at all.
    const median = (runs: Measured[]): number =>
      runs.map((r) => r.longestBlockMs).sort((a, b) => a - b)[
        Math.floor(runs.length / 2)
      ] as number;
    if (median(unpaced) < MIN_DISCRIMINATING_BASELINE_MS) {
      console.warn(
        `[e2e] an unpaced report blocked only ${median(unpaced).toFixed(0)} ms at ${lines} lines; the #749 guard cannot discriminate here and is SKIPPED`,
      );
      context.skip();
      return;
    }
    const detail = `${target.name}: paced ${JSON.stringify(paced)} unpaced ${JSON.stringify(unpaced)}`;
    process.stdout.write(`[#749] ${detail}\n`); // the figures, on a passing run too (console output is not shown then)
    expect(best(paced), detail).toBeLessThan(ABSOLUTE_CAP_MS);
    expect(best(paced), detail).toBeLessThan(median(unpaced) * MAX_RATIO);
    // Pacing changes WHEN the work runs, never what is reported.
    expect(new Set([...paced, ...unpaced].map((r) => r.logLines)).size, detail).toBe(1);
    expect(paced[0]?.logLines, detail).toBeGreaterThan(1000);
  }, 900_000);

  // The edge adapters (`withBugsee`, `withBugseeFetch`) report fire-and-forget and flush with a deadline at once, so the assembly runs
  // under a bounded flush: every yield collapses there (#750, asserted by the core tests; this one only checks delivery), by design (the platform's lifetime is finite and the deadline must
  // hold). The report still leaves from waitUntil, whole.
  it("the adapters' flow (fire-and-forget report, then a deadline flush) still delivers the whole report from waitUntil", async () => {
    const adapter = await measure(false, FIXTURE_LINES[0] as number, 'adapter');
    expect(adapter.logLines).toBeGreaterThan(1000);
    const awaited = await measure(false, FIXTURE_LINES[0] as number, 'awaited');
    expect(adapter.logLines).toBe(awaited.logLines);
  }, 300_000);
});
