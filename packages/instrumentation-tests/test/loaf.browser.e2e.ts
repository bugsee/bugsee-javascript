// REAL Chromium e2e for Long Animation Frames script attribution (#506): a deliberately blocking click handler
// produces a long-animation-frame entry whose script attribution lands on a `ui.long-animation-frame` span.
// Chromium only (LoAF is a Chromium API); other engines are covered by the unit-level self-skip.
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { bundleEntry, startPageServer } from './support/browser-harness';

const scenarioPath = fileURLToPath(new URL('../app/loaf-scenario.ts', import.meta.url));

describe('Long Animation Frames attribution - Chromium', () => {
  it('attributes a blocking click handler script on a ui.long-animation-frame span', async () => {
    const pages = await startPageServer(await bundleEntry(scenarioPath));
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await (await browser.newContext()).newPage();
      await page.goto(pages.url);
      await page.addScriptTag({ url: `${pages.url}/scenario.js` });
      await page.waitForFunction(() => (globalThis as { __ready?: boolean }).__ready === true);
      expect(
        await page.evaluate(() =>
          (globalThis as never as { __supported: () => boolean }).__supported(),
        ),
      ).toBe(true);
      await page.evaluate(() => (globalThis as never as { __block: () => void }).__block());
      const spans = await page.waitForFunction(
        () => {
          const r = (globalThis as never as { __loaf: () => unknown[] }).__loaf();
          return r.length > 0 ? r : false;
        },
        undefined,
        { timeout: 15_000 },
      );
      const [first] = (await spans.jsonValue()) as {
        op: string;
        attributes: Record<string, unknown>;
      }[];
      expect(first?.op).toBe('ui.long-animation-frame');
      const scripts = first?.attributes['loaf.scripts'] as Record<string, unknown>[];
      expect(first?.attributes['loaf.script_count']).toBeGreaterThanOrEqual(1);
      const handler = scripts.find((s) => s.source_function_name === 'blockingHandler');
      expect(handler).toMatchObject({ invoker_type: 'event-listener' });
      expect(handler?.source_url).toMatch(/\/scenario\.js$/);
      expect(handler?.duration).toBeGreaterThanOrEqual(100);
      // An element handler WITHOUT an id is named `TAG[src="…"].event` by Chromium; fail-closed, only TAG.event ships.
      await page.evaluate(() => (globalThis as never as { __blockImg: () => void }).__blockImg());
      const imgSpans = await page.waitForFunction(
        () => {
          const r = (
            globalThis as never as {
              __loaf: () => { attributes?: { 'loaf.scripts'?: { invoker?: string }[] } }[];
            }
          ).__loaf();
          return r.some((x) =>
            x.attributes?.['loaf.scripts']?.some((s) => s.invoker?.startsWith('IMG.')),
          )
            ? r
            : false;
        },
        undefined,
        { timeout: 15_000 },
      );
      const json = JSON.stringify(await imgSpans.jsonValue());
      expect(json).toContain('"invoker":"IMG.onerror"'); // the element form is reduced to TAG.on<event>
      expect(json).not.toContain('pic.png');
      expect(json).not.toContain('SECRETQUERY');
    } finally {
      await browser.close();
      await pages.close();
    }
  }, 60_000);
});
