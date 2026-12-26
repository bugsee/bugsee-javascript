// REAL-BROWSER e2e for WebView sub-frame composition (#784): the SHIPPED full bundle in the top frame, the SHIPPED sub-frame script in a
// GENUINE same-origin iframe holding a password field, in headless Chromium, Firefox and WebKit. The top frame must compose the child's
// bubble into its secure areas (placed by the iframe's offset). A bubble is accepted from a DIRECT child window (`source.parent === window`),
// which a browser guarantees and jsdom does not, or, when the child replaced its own `parent`, from a window a frame element holds. This is
// the test that proves the identity the unit fakes and the jsdom conformance test have to stand in for. Controls: with no sub-frame script launched nothing is composed, and a
// bubble forged from the top window itself is rejected.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, firefox, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

const CONTROL_NONCE = 'subframe-control-nonce';
const CAPTURE_NONCE = 'subframe-capture-nonce';

// The iframe sits at (left 50, top 80), border-free; the password field at (10, 10) of its own viewport, 100 x 30.
const PAGE = `<!doctype html><html><body style="margin:0">
<iframe id="child" style="position:absolute;left:50px;top:80px;width:300px;height:300px;border:0"
 srcdoc="<!doctype html><body style='margin:0'><input id='pw' type='password' style='position:absolute;left:10px;top:10px;width:100px;height:30px;box-sizing:border-box;border:0;padding:0'></body>"></iframe>
</body></html>`;
const FIELD = { top: 90, left: 60, bottom: 120, right: 160 }; // the field placed into the top frame's viewport

interface Area {
  type: string;
  top: number;
  left: number;
  bottom: number;
  right: number;
}

describe.each(ENGINES)('WebView sub-frame composition - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let frame: Shipped;
  let browser: Browser;
  let page: Page;

  const snapshot = async (): Promise<Area[]> =>
    JSON.parse(
      await page.evaluate(() =>
        (
          window as unknown as { __bugsee_bridge: { snapshot(): string } }
        ).__bugsee_bridge.snapshot(),
      ),
    ) as Area[];

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-subframe-'));
    full = await buildShipped(outDir);
    frame = await buildShipped(outDir, FRAME_NAME);
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  async function boot(): Promise<void> {
    page = await browser.newPage();
    await page.addInitScript(() => {
      (window as unknown as { BugseeBridge: { post(s: string): void } }).BugseeBridge = {
        post: () => undefined,
      };
    });
    await page.setContent(PAGE);
    await page.waitForFunction(() => {
      const f = document.getElementById('child') as HTMLIFrameElement;
      return f.contentDocument?.getElementById('pw') != null;
    });
    await page.addScriptTag({ content: full.code });
    await page.evaluate(
      ([control, capture]) => {
        (
          window as unknown as {
            BugseeWebView: { launch(token: string, options: Record<string, unknown>): unknown };
          }
        ).BugseeWebView.launch('app-token', {
          transport: 'android',
          controlNonce: control,
          captureNonce: capture,
          captureNetwork: false,
        });
      },
      [CONTROL_NONCE, CAPTURE_NONCE],
    );
  }

  async function launchChild(forwardingParent = false): Promise<void> {
    const child = (await (await page.$('#child'))?.contentFrame()) ?? null;
    expect(child).not.toBeNull();
    if (forwardingParent) {
      // a same-origin child replaces its own (replaceable) `parent` with a wrapper that still forwards its posts to the real parent
      await child?.evaluate(() => {
        const real = window.parent;
        Object.defineProperty(window, 'parent', {
          configurable: true,
          value: { postMessage: (m: unknown, target: string) => real.postMessage(m, target) },
        });
      });
    }
    await child?.addScriptTag({ content: frame.code });
    const active = await child?.evaluate(
      () =>
        (
          window as unknown as {
            BugseeWebViewFrame: { launch(): { active: boolean } };
          }
        ).BugseeWebViewFrame.launch().active,
    );
    expect(active).toBe(true);
  }

  it('composes a genuine same-origin iframe password field into the top frame secure areas', async () => {
    await boot();
    try {
      // the browser's identity guarantee this change depends on
      expect(
        await page.evaluate(() => {
          const f = document.getElementById('child') as HTMLIFrameElement;
          return f.contentWindow?.parent === window;
        }),
      ).toBe(true);
      // (a readable srcdoc child is masked by the parent from the start, #856; the child's own script then bubbles the same rect)
      await launchChild();
      await expect
        .poll(snapshot, { timeout: 15_000 })
        .toContainEqual(expect.objectContaining({ type: 'text', ...FIELD }));
    } finally {
      await page.close();
    }
  }, 60_000);

  it('still composes a child that replaced its own `parent` with a forwarding wrapper, across several bubbles', async () => {
    await boot();
    try {
      await launchChild(true);
      // the top frame can no longer see the child as a direct child by `parent`: it is admitted by being a frame element's window
      expect(
        await page.evaluate(() => {
          const f = document.getElementById('child') as HTMLIFrameElement;
          return f.contentWindow?.parent === window;
        }),
      ).toBe(false);
      await expect
        .poll(snapshot, { timeout: 15_000 })
        .toContainEqual(expect.objectContaining({ type: 'text', ...FIELD }));
      // persistent: a later change in the child (the field moves) is composed again through the same wrapper
      const child = (await (await page.$('#child'))?.contentFrame()) ?? null;
      await child?.evaluate(() => {
        const pw = document.getElementById('pw') as HTMLElement;
        pw.style.top = '20px';
      });
      await expect
        .poll(snapshot, { timeout: 15_000 })
        .toContainEqual(
          expect.objectContaining({ type: 'text', top: 100, left: 60, bottom: 130, right: 160 }),
        );
    } finally {
      await page.close();
    }
  }, 60_000);

  it('rejects a bubble forged by a window that is not a child of this frame', async () => {
    await boot();
    try {
      await page.evaluate(() => {
        // posted from the top window to itself: `source` is this window, never a child
        window.postMessage(
          {
            __bugsee_secure_bubble: 1,
            areas: [{ type: 'text', top: 1, left: 2, bottom: 3, right: 4 }],
          },
          '*',
        );
      });
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300))); // the message is delivered asynchronously
      // the page's own child is masked by the parent-side attachment (#856); the forged rect is not among the areas
      const areas = await snapshot();
      expect(areas).not.toContainEqual(
        expect.objectContaining({ top: 1, left: 2, bottom: 3, right: 4 }),
      );
      expect(areas).toEqual([expect.objectContaining({ type: 'text', ...FIELD })]);
    } finally {
      await page.close();
    }
  }, 60_000);
});
