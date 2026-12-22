// REAL-WebKit e2e for #627: iPadOS Safari (and iPhone in "Request Desktop Site" mode) sends a `Macintosh; Intel Mac OS X 10_15_7` agent,
// so the user agent alone reads as macOS 10.15.7. The SDK must use `navigator.maxTouchPoints` to report iOS with no version, while a
// real (non-touch) Mac context with the same agent stays macOS.
import { fileURLToPath } from 'node:url';
import { type MockCollector, startMockCollector } from '@bugsee/e2e-kit';
import { type Browser, type BrowserContextOptions, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleEntry, runPage, startPageServer, waitForUploads } from './support/browser-harness';

const scenarioPath = fileURLToPath(new URL('../app/ipados-ua-scenario.ts', import.meta.url));
const MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';

interface Env {
  platform: { type: string; version: string };
  hardware: { max_touch_points?: number };
  browser: { user_agent: string };
}

describe('iPadOS desktop-class user agent - real WebKit', () => {
  let browser: Browser;
  let script: string;

  beforeAll(async () => {
    script = await bundleEntry(scenarioPath);
    browser = await webkit.launch();
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
  });

  async function environmentFor(
    contextOptions: BrowserContextOptions,
    initScript?: string,
  ): Promise<{ env: Env; touch: number | undefined; sdkErrors: string[] }> {
    const collector: MockCollector = await startMockCollector();
    const pages = await startPageServer(script);
    try {
      const run = await runPage(
        browser,
        pages.url,
        '/',
        collector.url,
        () => waitForUploads(collector, 1),
        { contextOptions, initScript },
      );
      const env = collector.sessions[0]?.environment as Env;
      return { env, touch: (run.bridge as { touch?: number }).touch, sdkErrors: run.sdkErrors };
    } finally {
      await pages.close();
      await collector.close();
    }
  }

  it('an iPad-class context (Macintosh UA + touch) is reported as ios with no OS version', async () => {
    // Playwright's WebKit leaves `maxTouchPoints` at 0 even with `hasTouch`, so the value a real iPad reports (5) is set the way the
    // engine would expose it: an accessor on `Navigator.prototype`, in place before any page script runs.
    const { env, touch, sdkErrors } = await environmentFor(
      { userAgent: MAC_UA, hasTouch: true, viewport: { width: 820, height: 1180 } },
      "Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => 5, configurable: true });",
    );
    expect(sdkErrors).toEqual([]);
    // The precondition, not the proof: the emulated engine really reports touch points.
    expect(touch).toBe(5);
    expect(env.browser.user_agent).toBe(MAC_UA);
    expect(env.platform.type).toBe('ios');
    expect(env.platform.version).toBe('');
  }, 120_000);

  it('the same agent without touch (a real Mac) stays macos 10.15.7', async () => {
    const { env, touch, sdkErrors } = await environmentFor({ userAgent: MAC_UA, hasTouch: false });
    expect(sdkErrors).toEqual([]);
    expect(touch).toBe(0);
    expect(env.platform.type).toBe('macos');
    expect(env.platform.version).toBe('10.15.7');
  }, 120_000);
});
