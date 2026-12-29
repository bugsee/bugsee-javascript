// The edge deferred-timers tick keeps advancing across SHORT Cloudflare requests, on REAL workerd (issue #302).
// The fixture calls `retry()` directly (what `retryOnAdd` does on a capture write) and counts ticks; the
// launchEdge/CaptureStore wiring itself is covered by the unit tests.
//
// workerd cancels a timer when the request that created it ends. Each request here is ~100ms against a 1s tick
// period, so the timer never fires on its own; the deferred timers must re-arm it on a capture write AND tick
// once themselves. Before the fix the count stayed at 0 for ever.
import { fileURLToPath } from 'node:url';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleWorkerEntry } from './edge-bundle';

describe('deferred-timers tick across short workerd requests', () => {
  let mf: Miniflare;

  beforeAll(async () => {
    const script = await bundleWorkerEntry(
      fileURLToPath(new URL('../app/edge-tick-short-requests.ts', import.meta.url)),
    );
    mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: [{ type: 'ESModule', path: 'worker.mjs', contents: script }],
        compatibilityDate: '2026-07-01',
      }),
    );
    await mf.ready;
  }, 120_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  it('advances the tick on every short request once two tick periods have passed', async () => {
    const seen: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await mf.dispatchFetch('http://x/');
      const body = await res.text();
      expect(res.status, `worker failed: ${body}`).toBe(200);
      seen.push(Number(body));
      if (i < 3) await new Promise((resolve) => setTimeout(resolve, 2300)); // > 2 periods: the dead timer is stale
    }
    // The first request only arms (held at module scope, started here); every later one adds a catch-up tick.
    expect(seen).toEqual([0, 1, 2, 3]);
  }, 60_000);
});
