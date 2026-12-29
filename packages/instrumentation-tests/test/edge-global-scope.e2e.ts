// Edge adapters launched at MODULE SCOPE, on REAL workerd (issue #249).
//
// workerd forbids random generation, timers and I/O in global scope ("Disallowed operation called within
// global scope"). The Nuxt / SvelteKit / Astro edge adapters call `launchEdge` at module scope, so a launch
// that generated its session id there turned the build green and every route into a 500 (or a Worker that
// would not start at all). Only a real workerd enforces that rule; @edge-runtime/vm does not.
import { fileURLToPath } from 'node:url';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type MockCollector, startMockCollector } from './collector';
import { bundleWorkerEntry } from './edge-bundle';

const fixtures = {
  sveltekit: '../app/edge-global-scope-sveltekit.ts',
  nuxt: '../app/edge-global-scope-nuxt.ts',
  astro: '../app/edge-global-scope-astro.ts',
} as const;

describe.each(
  Object.entries(fixtures),
)('%s edge adapter launched at module scope', (_name, rel) => {
  let mf: Miniflare;
  let collector: MockCollector;

  beforeAll(async () => {
    collector = await startMockCollector();
    const script = (await bundleWorkerEntry(fileURLToPath(new URL(rel, import.meta.url)))).replace(
      '__COLLECTOR__',
      collector.url,
    );
    mf = new Miniflare(
      convertV4MiniflareOptions({
        // Explicit modules, as wrangler passes them (a `script` string makes Miniflare statically analyse the
        // bundle and reject the SDK's deliberately dynamic `cloudflare:workers` specifier).
        modules: [{ type: 'ESModule', path: 'worker.mjs', contents: script }],
        compatibilityFlags: ['nodejs_compat'],
        compatibilityDate: '2026-07-01',
      }),
    );
    await mf.ready;
  }, 120_000);

  afterAll(async () => {
    await mf?.dispose();
    await collector?.close();
  });

  it('the Worker starts and serves a route (200, not "Disallowed operation called within global scope")', async () => {
    const res = await mf.dispatchFetch('http://x/');
    const body = await res.text();
    expect(body, `worker failed: ${body}`).toBe('ok');
    expect(res.status).toBe(200);
  });

  it('an incident raised after that module-scope launch is reported to the collector', async () => {
    const res = await mf.dispatchFetch('http://x/report');
    const body = await res.text();
    expect(body, `report failed: ${body}`).toBe('reported');
    expect(collector.uploads.length).toBeGreaterThan(0);
  });
});
