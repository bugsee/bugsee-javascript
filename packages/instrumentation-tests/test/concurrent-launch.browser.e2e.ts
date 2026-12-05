// REAL-BROWSER e2e for concurrent launches: `@bugsee/browser` in headless Chromium, Firefox and WebKit, asserted on what reached the
// mock collector. The application calls `launch()` twice without awaiting the first, and a second, separately bundled SDK copy on the
// page launches in the same tick (`app/concurrent-launch-scenario.ts`). The browser build is async and registers its client only at
// its end, so every one of these calls once built its own client: three sessions, each error uploaded three times, no warning, and a
// flood budget per client. Expected: ONE client, ONE session, ONE report per error, and the repeat calls warned through `onError`.
import { fileURLToPath } from 'node:url';
import {
  assertNoContractViolations,
  type MockCollector,
  startMockCollector,
} from '@bugsee/e2e-kit';
import { type Browser, chromium, firefox, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleEntry, runPage, startPageServer, waitForUploads } from './support/browser-harness';

const scenarioPath = fileURLToPath(
  new URL('../app/concurrent-launch-scenario.ts', import.meta.url),
);
const copyPath = fileURLToPath(new URL('../app/concurrent-launch-copy.ts', import.meta.url));

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() }, // headless by default
] as const;

const REPEAT_WARNING = 'called more than once';

describe.each(ENGINES)('concurrent launch - real $name', (engine) => {
  let browser: Browser;
  let collector: MockCollector;
  let bridge: { callerErrors?: string[][]; sameClient?: boolean[] };

  beforeAll(async () => {
    const [script, copy] = await Promise.all([bundleEntry(scenarioPath), bundleEntry(copyPath)]);
    browser = await engine.launch();
    collector = await startMockCollector();
    const pages = await startPageServer(script, {
      assets: { '/copy.js': copy },
      pages: { '/': ['/copy.js'] },
    });
    try {
      const run = await runPage(browser, pages.url, '/', collector.url, async () => {
        await waitForUploads(collector, 3);
        // Room for any duplicate upload a second client would have sent, so "exactly 3" below is meaningful.
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      });
      bridge = run.bridge as typeof bridge;
    } finally {
      await pages.close();
    }
  }, 120_000);

  afterAll(async () => {
    await collector?.close();
    await browser?.close();
  });

  it('every caller, the other SDK copy included, gets the SAME client back', () => {
    expect(bridge.sameClient).toEqual([true, true]);
  });

  it('the call that launched is not warned; each repeat call is warned once, through its own onError', () => {
    const [first, second, other] = bridge.callerErrors ?? [];
    expect(first).toEqual([]);
    for (const errors of [second, other]) {
      expect(errors).toHaveLength(1);
      expect(errors?.[0]).toContain(REPEAT_WARNING);
    }
  });

  it('opens ONE session and uploads ONE report per error, with no contract violation', () => {
    expect(collector.sessions).toHaveLength(1);
    expect(collector.issues).toHaveLength(3);
    expect(collector.uploads).toHaveLength(3);
    assertNoContractViolations(collector);
  });
});
