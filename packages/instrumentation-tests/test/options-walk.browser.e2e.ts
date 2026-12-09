// REAL-BROWSER e2e for the bounded options walk (round 21, item 1): `@bugsee/browser` in headless Chromium, Firefox and WebKit. The
// options' prototype walk had no bound, so a Proxy whose `getPrototypeOf` answers itself (or a fresh Proxy per level) blocked the page
// inside `launch()`. The page (`app/options-walk-scenario.ts`) hands launch both, behind trap TRIPWIRES (asserted by count, never by
// time), then launches for real with a legitimate 64-level options chain whose deepest level carries the collector endpoint.
import { fileURLToPath } from 'node:url';
import {
  assertNoContractViolations,
  type MockCollector,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type BridgeState,
  bundleEntry,
  runPage,
  startPageServer,
  waitForUploads,
} from './support/browser-harness';

const scenarioPath = fileURLToPath(new URL('../app/options-walk-scenario.ts', import.meta.url));

// `E2E_ENGINE=Firefox` runs one engine; unset, all three.
const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch({ headless: true }) },
].filter((engine) => !process.env.E2E_ENGINE || engine.name === process.env.E2E_ENGINE);

const WALK_MESSAGE =
  'launch: ignoring options whose prototype chain cannot be walked (circular, or deeper than 64 levels)';

type Bridge = BridgeState & {
  selfCalls?: number;
  selfTold?: string[];
  chainCalls?: number;
  deepLaunched?: boolean;
};

describe.each(ENGINES)('options walk - real $name', (engine) => {
  let browser: Browser;
  let collector: MockCollector;
  let bridge: Bridge;

  beforeAll(async () => {
    const script = await bundleEntry(scenarioPath);
    browser = await engine.launch();
    collector = await startMockCollector();
    const pages = await startPageServer(script);
    try {
      const run = await runPage(browser, pages.url, '/', collector.url, async () => {
        await waitForUploads(collector, 1);
      });
      bridge = run.bridge as Bridge;
    } finally {
      await pages.close();
    }
  }, 120_000);

  afterAll(async () => {
    await collector?.close();
    await browser?.close();
  });

  it('a self-referencing Proxy: launch returns after asking its trap at most twice; its onError is told why', () => {
    expect(bridge.selfCalls).toBeGreaterThan(0);
    expect(bridge.selfCalls).toBeLessThanOrEqual(2);
    expect(bridge.selfTold).toEqual([WALK_MESSAGE]);
  });

  it('a fresh Proxy per level: launch returns after at most 65 levels', () => {
    expect(bridge.chainCalls).toBeGreaterThan(0);
    expect(bridge.chainCalls).toBeLessThanOrEqual(65);
  });

  it('a legitimate 64-level chain is read whole: the deepest level’s endpoint receives the report', () => {
    expect(bridge.deepLaunched).toBe(true);
    expect(bridge.sdkErrors).toEqual([]);
    expect(collector.issues).toHaveLength(1);
    expect(collector.uploads).toHaveLength(1);
    assertNoContractViolations(collector);
  });
});
