// REAL-BROWSER e2e for WebGL context loss (#502): `WEBGL_lose_context.loseContext()` / `restoreContext()` on a canvas in
// the document produce one `graphics_context_lost` and one `graphics_context_restored` system event naming the canvas.
import { fileURLToPath } from 'node:url';
import {
  assertNoContractViolations,
  type MockCollector,
  type ParsedBundle,
  parseBundles,
  readJson,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleEntry, runPage, startPageServer, waitForUploads } from './support/browser-harness';

const scenarioPath = fileURLToPath(new URL('../app/graphics-context-scenario.ts', import.meta.url));

interface SystemEntry {
  name: string;
  params?: Record<string, unknown>;
}

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

describe.each(ENGINES)('WebGL context loss - real $name', (engine) => {
  let browser: Browser;
  let collector: MockCollector;
  let bundles: ParsedBundle[];
  let sdkErrors: string[];
  let noWebgl = false;

  beforeAll(async () => {
    const script = await bundleEntry(scenarioPath);
    browser = await engine.launch();
    collector = await startMockCollector();
    const pages = await startPageServer(script);
    try {
      const run = await runPage(browser, pages.url, '/', collector.url, () =>
        waitForUploads(collector, 1),
      );
      sdkErrors = run.sdkErrors;
      noWebgl = (run.bridge as { noWebgl?: boolean }).noWebgl === true;
    } finally {
      await pages.close();
    }
    bundles = parseBundles(collector);
  }, 120_000);

  afterAll(async () => {
    await collector?.close();
    await browser?.close();
  });

  const events = (): SystemEntry[] =>
    bundles.flatMap((b) =>
      b.files['events.system.json'] ? readJson<SystemEntry[]>(b, 'events.system.json') : [],
    );

  it('reports no internal SDK errors and no upload-contract violation', () => {
    expect(sdkErrors).toEqual([]);
    assertNoContractViolations(collector);
  });

  // A headless engine on a GPU-less CI VM may expose no WebGL at all; there is then nothing to lose (the scenario says so).
  it('records one loss and one restore, naming the canvas and nothing else', (ctx) => {
    // Only headless Firefox on a GPU-less CI VM may lack WebGL; Chromium and WebKit have (software) WebGL, so there a
    // missing one is a failure, never a skip.
    if (engine.name === 'Firefox' && noWebgl) ctx.skip('no WebGL in this engine');
    expect(noWebgl, 'this engine must expose WebGL').toBe(false);
    const graphics = events().filter((e) => e.name.startsWith('graphics_context_'));
    expect(graphics.map((e) => e.name)).toEqual([
      'graphics_context_lost',
      'graphics_context_restored',
    ]);
    for (const e of graphics) {
      expect(e.params).toEqual({ api: 'webgl', target: 'canvas#scene' });
    }
  });
});
