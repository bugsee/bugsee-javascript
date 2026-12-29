// SvelteKit edge on REAL workerd, with NO `event.platform` (SvelteKit 3 + adapter-cloudflare 9, issue #257).
//
// The upload of a faulting request must be held past the Response via the platform-global `waitUntil`
// (`cloudflare:workers`), because the adapter no longer supplies `event.platform.context`.
import { fileURLToPath } from 'node:url';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertBundleIntegrity, assertNoContractViolations, parseBundles } from './bundle';
import { type MockCollector, startMockCollector } from './collector';
import { bundleWorkerEntry } from './edge-bundle';
import { waitForUploads } from './support/browser-harness';

const entry = fileURLToPath(new URL('../app/sveltekit-edge-worker.ts', import.meta.url));

describe('@bugsee/sveltekit edge uploads without event.platform (workerd)', () => {
  let mf: Miniflare;
  let collector: MockCollector;

  beforeAll(async () => {
    collector = await startMockCollector();
    mf = new Miniflare(
      convertV4MiniflareOptions({
        // Explicit modules, as wrangler passes them (a `script` string makes Miniflare statically analyse the
        // bundle and reject the SDK's deliberately dynamic `cloudflare:workers` specifier).
        modules: [
          { type: 'ESModule', path: 'worker.mjs', contents: await bundleWorkerEntry(entry) },
        ],
        compatibilityFlags: ['nodejs_compat'],
        compatibilityDate: '2026-07-01',
        bindings: { BUGSEE_ENDPOINT: collector.url },
      }),
    );
    await mf.ready;
  }, 120_000);

  afterAll(async () => {
    await mf?.dispose();
    await collector?.close();
  });

  it('uploads the incident of a request whose handle had no event.platform', async () => {
    const res = await mf.dispatchFetch('http://x/boom');
    expect(await res.text()).toBe('responded');
    await waitForUploads(collector, 1);
    const bundles = parseBundles(collector);
    for (const bundle of bundles) assertBundleIntegrity(bundle);
    assertNoContractViolations(collector);
    expect(JSON.stringify(collector.issues)).toContain('sveltekit-edge-boom-257');
  }, 60_000);
});
