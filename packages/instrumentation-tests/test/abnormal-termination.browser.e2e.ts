// REAL-BROWSER e2e (#600): a page session that ends without a clean exit is reported ONCE by the next launch, as a probable AppExit
// crash carrying that session's capture; every clean way a page ends (close, reload, navigation, bfcache entry, stop) and a hidden
// page produce no report.
//
// The kill is CDP `Page.crash` (Chromium): the renderer dies with no `pagehide`, as an out-of-memory kill does. The negative cases run
// in Chromium too; they are about the SDK's own record, which is engine-independent (E2E_ENGINE does not apply: `Page.crash` is
// Chromium-only).
import { fileURLToPath } from 'node:url';
import { type MockCollector, parseBundles, readJson, startMockCollector } from '@bugsee/e2e-kit';
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bridgeSettled, bundleEntry, startPageServer } from './support/browser-harness';

const scenario = fileURLToPath(
  new URL('../app/abnormal-termination-browser-scenario.ts', import.meta.url),
);

describe('abnormal tab termination - real Chromium', () => {
  let browser: Browser;
  let pages: Awaited<ReturnType<typeof startPageServer>>;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    pages = await startPageServer(await bundleEntry(scenario), {
      pages: { '/': ['/scenario.js'] },
    });
  });
  afterAll(async () => {
    await browser?.close();
    await pages?.close();
  });

  /** A fresh origin storage + collector: each case is its own "browser profile". */
  async function profile(): Promise<{ context: BrowserContext; collector: MockCollector }> {
    const collector = await startMockCollector();
    const context = await browser.newContext();
    await context.addInitScript((c) => {
      (window as unknown as { __E2E_COLLECTOR__: string }).__E2E_COLLECTOR__ = c as string;
    }, collector.url);
    return { context, collector };
  }
  async function open(context: BrowserContext, role: string, nonce: string): Promise<Page> {
    const page = await context.newPage();
    await page.goto(`${pages.url}/?role=${role}&nonce=${nonce}`);
    return page;
  }
  async function done(page: Page): Promise<void> {
    await page.waitForFunction(bridgeSettled, undefined, { timeout: 60_000 });
    // A scenario that FAILED (a rejected launch, a broken observer) must not let a "nothing was uploaded" case pass vacuously.
    const bridge = await page.evaluate(
      () => (window as unknown as { __E2E__?: { state?: string; error?: string } }).__E2E__,
    );
    if (bridge?.state !== 'done') {
      throw new Error(
        `scenario did not finish: state=${bridge?.state} error=${bridge?.error ?? '(none)'}`,
      );
    }
  }
  /** A victim page that is up and has committed its record + capture. */
  async function victim(context: BrowserContext, nonce: string): Promise<Page> {
    const page = await open(context, 'victim', nonce);
    await done(page);
    return page;
  }
  async function crash(page: Page): Promise<void> {
    const cdp = await page.context().newCDPSession(page);
    const crashed = page.waitForEvent('crash', { timeout: 15_000 });
    void cdp.send('Page.crash').catch(() => undefined); // the target dies mid-command: it never answers
    await crashed;
  }
  /** The next launch: recovers, settles. Returns how many bundles the collector then holds. */
  async function nextLaunch(context: BrowserContext, collector: MockCollector): Promise<number> {
    const observer = await open(context, 'observer', 'obs');
    await done(observer);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    return parseBundles(collector).length;
  }

  it('Page.crash: the next launch files exactly ONE probable AppExit crash carrying the dead session capture', async () => {
    const { context, collector } = await profile();
    try {
      const nonce = `crash${Date.now()}`;
      const dead = await victim(context, nonce);
      await crash(dead);
      expect(await nextLaunch(context, collector)).toBe(1);
      const [bundle] = parseBundles(collector);
      expect(bundle?.request).toMatchObject({
        type: 'crash',
        summary: 'Application process exited',
      });
      expect(
        readJson<{ exception: { name: string; domain: string } }>(bundle as never, 'crash.json'),
      ).toMatchObject({
        exception: { name: 'AppExit', domain: 'AppExit::Unknown' },
      });
      const manifest = JSON.stringify(readJson(bundle as never, 'manifest.json'));
      expect(manifest).toContain('exit_probable');
      expect(manifest).toContain('exit_last_heartbeat_age_ms');
      // the dead session's own capture travelled with it
      expect(JSON.stringify(readJson(bundle as never, 'logs.json'))).toContain(
        `dead-session-line-${nonce}`,
      );
      // and a later launch finds nothing more to file
      expect(await nextLaunch(context, collector)).toBe(1);
    } finally {
      await context.close();
      await collector.close();
    }
  }, 120_000);

  it('two tabs launching together after a crash file it exactly once', async () => {
    const { context, collector } = await profile();
    try {
      await crash(await victim(context, `race${Date.now()}`));
      const [a, b] = await Promise.all([
        open(context, 'observer', 'a'),
        open(context, 'observer', 'b'),
      ]);
      await Promise.all([done(a), done(b)]);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect(parseBundles(collector)).toHaveLength(1);
    } finally {
      await context.close();
      await collector.close();
    }
  }, 120_000);

  const leaves: Array<[string, (page: Page) => Promise<void>]> = [
    ['a normal close', (page) => page.close({ runBeforeUnload: false })],
    ['a reload', async (page) => void (await page.reload())],
    ['a navigation away', async (page) => void (await page.goto('about:blank'))],
    [
      'a bfcache entry (pagehide, persisted) followed by an eviction',
      async (page) => {
        await page.evaluate(() =>
          window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })),
        );
        await new Promise((resolve) => setTimeout(resolve, 500));
        await crash(page);
      },
    ],
    [
      'a tab last seen hidden (a discard looks the same)',
      async (page) => {
        await page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        await crash(page);
      },
    ],
  ];
  it.each(leaves)(
    '%s files nothing',
    async (_name, leave) => {
      const { context, collector } = await profile();
      try {
        const page = await victim(context, `clean${Date.now()}`);
        await leave(page);
        expect(await nextLaunch(context, collector)).toBe(0);
      } finally {
        await context.close();
        await collector.close();
      }
    },
    120_000,
  );

  it('a bfcache restore (pageshow, persisted) arms the record again, so a crash after it IS reported', async () => {
    const { context, collector } = await profile();
    try {
      const page = await victim(context, `restore${Date.now()}`);
      await page.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await crash(page);
      expect(await nextLaunch(context, collector)).toBe(1);
    } finally {
      await context.close();
      await collector.close();
    }
  }, 120_000);
});
