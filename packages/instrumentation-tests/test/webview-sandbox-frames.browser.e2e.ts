// REAL-BROWSER e2e for the always-masked sandboxed frame (#879): an `<iframe sandbox>` whose sandbox lacks `allow-scripts` can never run a frame script,
// so (where nothing is injected into it) it never reports, and at document start it would stay legible (a password form inside it included). The composer masks it WHOLE until a report that proves its script receives events (#895; an iOS-injected one receives none), whatever
// `maskSilentFrames` says (it is left OFF here). A sandboxed srcdoc frame without `allow-same-origin` is an opaque origin: genuinely cross-origin.
// Chromium and WebKit only.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

const FORM =
  '<body style="margin:0"><input type="password" style="position:absolute;left:10px;top:10px;width:100px;height:30px"></body>';

interface Area {
  type: string;
  top: number;
  left: number;
  bottom: number;
  right: number;
  focused?: boolean;
}

describe.each(ENGINES)('sandboxed frames without allow-scripts - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let frameShipped: Shipped;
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
  const secures = async (): Promise<Area[][]> =>
    (await page.evaluate(() => (window as unknown as { __posts: string[] }).__posts))
      .map((raw) => {
        try {
          return JSON.parse(raw) as { k?: string; p?: string | Area[] };
        } catch {
          return {};
        }
      })
      .filter((m) => m.k === 'secure')
      .map((m) => (typeof m.p === 'string' ? (JSON.parse(m.p) as Area[]) : (m.p ?? [])));

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-sandbox-'));
    full = await buildShipped(outDir);
    frameShipped = await buildShipped(outDir, FRAME_NAME);
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  /** A page whose srcdoc iframe carries `sandbox` (null = no attribute) is loaded FIRST, then the bundle is evaluated (maskSilentFrames off). */
  async function boot(sandbox: string | null, inner: string = FORM): Promise<void> {
    page = await browser.newPage();
    const attr = sandbox === null ? '' : ` sandbox="${sandbox}"`;
    await page.setContent(
      `<!doctype html><body style="margin:0"><iframe id="child"${attr} srcdoc="${inner.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" style="position:absolute;left:50px;top:80px;width:300px;height:300px;border:0"></iframe></body>`,
    );
    await page.frames()[1]?.waitForLoadState('load');
    await page.evaluate(() => {
      const w = window as unknown as { __posts: string[]; BugseeBridge: { post(s: string): void } };
      w.__posts = [];
      w.BugseeBridge = { post: (s) => w.__posts.push(s) };
    });
    await page.addScriptTag({ content: full.code });
    await page.evaluate(() =>
      (
        window as unknown as {
          BugseeWebView: { launch(token: string, options: Record<string, unknown>): unknown };
        }
      ).BugseeWebView.launch('app-token', {
        transport: 'android',
        controlNonce: 'sandbox-control-nonce',
        captureNonce: 'sandbox-capture-nonce',
        captureNetwork: false,
      }),
    );
  }
  const FIELD = expect.objectContaining({ type: 'text', top: 90, left: 60 }); // (the size differs by engine: content-box)
  const WHOLE = { type: 'hidden', top: 80, left: 50, bottom: 380, right: 350 };

  for (const sandbox of ['', 'allow-forms', 'allow-same-origin allow-forms']) {
    it(`sandbox="${sandbox}" (no allow-scripts) is masked whole from the FIRST secure message`, async () => {
      await boot(sandbox);
      try {
        expect((await secures())[0]).toEqual([expect.objectContaining(WHOLE)]);
        expect(await snapshot()).toEqual([expect.objectContaining(WHOLE)]);
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  it('a frame with allow-scripts, and one with no sandbox, are NOT masked by this rule', async () => {
    // (an allow-scripts srcdoc without allow-same-origin is an opaque origin: unreadable, and native's own injection is what masks it, so nothing here;
    // a plain same-origin srcdoc is read by the parent-side attachment: the FIELD is masked finely, not the frame)
    for (const [sandbox, expected] of [
      ['allow-scripts', []],
      ['allow-scripts allow-forms', []],
      [null, [FIELD]],
    ] as const) {
      await boot(sandbox);
      try {
        await expect.poll(snapshot, { timeout: 15_000 }).toEqual(expected);
      } finally {
        await page.close();
      }
    }
  }, 90_000);

  it('claims the keyboard when the sandboxed frame is focused', async () => {
    await boot('allow-forms');
    try {
      await page.evaluate(() => (document.getElementById('child') as HTMLElement).focus());
      await expect
        .poll(snapshot, { timeout: 15_000 })
        .toEqual([expect.objectContaining({ ...WHOLE, type: 'text', focused: true })]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it('follows the attribute: a sandbox added later masks at once, one dropped keeps the mask until the element gets a new browsing context', async () => {
    await boot(null);
    try {
      await expect.poll(snapshot, { timeout: 15_000 }).toEqual([FIELD]);
      await page.evaluate(() =>
        document.getElementById('child')?.setAttribute('sandbox', 'allow-forms'),
      );
      await expect.poll(snapshot, { timeout: 15_000 }).toEqual([expect.objectContaining(WHOLE)]);
      await page.evaluate(() => document.getElementById('child')?.removeAttribute('sandbox'));
      await page.waitForTimeout(1000);
      expect(await snapshot()).toEqual([expect.objectContaining(WHOLE)]);
      await page.evaluate(() => {
        const f = document.getElementById('child') as HTMLElement;
        f.remove();
        document.body.appendChild(f);
      });
      await expect.poll(snapshot, { timeout: 15_000 }).toEqual([FIELD]);
    } finally {
      await page.close();
    }
  }, 60_000);

  // The browser applies a widened attribute only at the next navigation: the document showing still runs nothing, so it must stay masked.
  it('adding allow-scripts does not unmask the script-less document still showing; its next document reports and is masked by field', async () => {
    await boot('allow-forms');
    try {
      await expect.poll(snapshot, { timeout: 15_000 }).toEqual([expect.objectContaining(WHOLE)]);
      await page.evaluate(() =>
        document.getElementById('child')?.setAttribute('sandbox', 'allow-forms allow-scripts'),
      );
      const before = page.frames()[1];
      // the premise, checked in the engine itself: an inline handler in the showing document still does not run
      await before?.evaluate(() =>
        document.body.setAttribute('onclick', "document.body.dataset.ran = '1'"),
      );
      await before?.evaluate(() => document.body.click());
      expect(await before?.evaluate(() => document.body.dataset.ran)).toBeUndefined();
      await page.waitForTimeout(1000);
      expect(await snapshot()).toEqual([expect.objectContaining(WHOLE)]);
      await page.evaluate((form) => {
        (document.getElementById('child') as HTMLIFrameElement).srcdoc = `${form}<p>next</p>`;
      }, FORM);
      await expect
        .poll(() => page.frames()[1]?.evaluate(() => !!document.querySelector('p')))
        .toBe(true);
      expect(await snapshot()).toEqual([expect.objectContaining(WHOLE)]); // nothing reported yet
      const child = page.frames()[1];
      await child?.evaluate(frameShipped.code);
      await child?.evaluate(() =>
        (
          window as unknown as { BugseeWebViewFrame: { launch(): { active: boolean } } }
        ).BugseeWebViewFrame.launch(),
      );
      await expect.poll(snapshot, { timeout: 15_000 }).toEqual([FIELD]);
    } finally {
      await page.close();
    }
  }, 90_000);

  const launchFrameScript = async (): Promise<void> => {
    const child = page.frames().find((f) => f.parentFrame() === page.mainFrame());
    await child?.evaluate(frameShipped.code);
    await child?.evaluate(() =>
      (
        window as unknown as { BugseeWebViewFrame: { launch(): { active: boolean } } }
      ).BugseeWebViewFrame.launch(),
    );
  };
  const TALL = FORM.replace('margin:0', 'margin:0;height:2000px');

  // iOS (WKWebView) injects its user scripts even into a frame sandboxed without allow-scripts, but delivers them no events: a scroll inside would never
  // be reported (#895). Such a report proves nothing, so the frame stays masked whole. The injection is simulated by evaluating the script from the driver.
  it('a sandboxed frame whose injected script receives no events stays masked whole, through a scroll and focus', async () => {
    await boot('allow-forms', TALL);
    try {
      await launchFrameScript();
      await page.waitForTimeout(1000);
      expect(await snapshot()).toEqual([expect.objectContaining(WHOLE)]);
      await page.frames()[1]?.evaluate(() => window.scrollTo(0, 60));
      await page.evaluate(() => (document.getElementById('child') as HTMLElement).focus());
      const focused = expect.objectContaining({ ...WHOLE, type: 'text', focused: true });
      await expect.poll(snapshot, { timeout: 15_000 }).toEqual([focused]);
      await expect
        .poll(async () => (await secures()).at(-1), { timeout: 15_000 })
        .toEqual([focused]);
      await page.evaluate(() => (document.getElementById('child') as HTMLElement).blur());
      await expect
        .poll(async () => (await secures()).at(-1), { timeout: 15_000 })
        .toEqual([expect.objectContaining(WHOLE)]);
    } finally {
      await page.close();
    }
  }, 90_000);

  // The other side of the same rule, with no option or platform check: a sandboxed frame whose script IS heard keeps field-by-field masking. Real
  // engines give that for a document loaded before the restriction.
  it('a sandboxed frame whose script receives events is masked by field, and follows its scroll', async () => {
    await boot('allow-scripts', TALL);
    try {
      await launchFrameScript();
      await expect.poll(snapshot, { timeout: 15_000 }).toEqual([FIELD]);
      await page.evaluate(() =>
        document.getElementById('child')?.setAttribute('sandbox', 'allow-forms'),
      );
      await page.frames()[1]?.evaluate(() => window.scrollTo(0, 5));
      await expect
        .poll(snapshot, { timeout: 15_000 })
        .toEqual([expect.objectContaining({ type: 'text', top: 85, left: 60 })]);
    } finally {
      await page.close();
    }
  }, 90_000);

  // These need the frame script injected at document start, as iOS does it. WebKit only: it runs such a script and delivers it no events.
  describe.runIf(engine.name === 'WebKit')('a frame script injected at document start', () => {
    /** Both bundles at document start, as native injects them: the full one in the top frame, the frame script in every other. The child is a srcdoc
     *  iframe with a `sandbox` attribute, or (`'csp'`) a plain iframe whose document a `Content-Security-Policy: sandbox` header makes script-disabled. */
    async function bootInjected(how: { sandbox: string } | 'csp', inner: string): Promise<void> {
      page = await browser.newPage();
      await page.route('http://slow.test/**', async (route) => {
        await new Promise((r) => setTimeout(r, 700));
        await route.fulfill({
          contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="100"/>',
        });
      });
      await page.addInitScript({
        content: `if (window === window.top) {
          window.__posts = [];
          window.BugseeBridge = { post: (s) => window.__posts.push(s) };
          ${full.code};
          BugseeWebView.launch('app-token', { transport: 'android', controlNonce: 'sandbox-control-nonce', captureNonce: 'sandbox-capture-nonce', captureNetwork: false });
        } else {
          ${frameShipped.code};
          BugseeWebViewFrame.launch();
        }`,
      });
      const attrs =
        how === 'csp'
          ? 'src="http://csp.test/"'
          : `sandbox="${how.sandbox}" srcdoc="${inner.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`;
      await page.route('http://csp.test/', (route) =>
        route.fulfill({
          contentType: 'text/html',
          headers: { 'Content-Security-Policy': 'sandbox allow-forms' },
          body: inner,
        }),
      );
      // (a navigation, not setContent: init scripts run in the documents of one)
      await page.route('http://top.test/', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><body style="margin:0"><iframe id="child" ${attrs} style="position:absolute;left:50px;top:80px;width:300px;height:300px;border:0"></iframe></body>`,
        }),
      );
      await page.goto('http://top.test/');
    }

    it.each([
      'allow-forms',
      'allow-same-origin allow-forms',
    ])('sandbox="%s": the frame stays masked whole after its script reported, the load and a scroll', async (sandbox) => {
      await bootInjected(
        { sandbox },
        `${FORM.replace('margin:0', 'margin:0;height:2000px')}<img src="http://slow.test/x">`,
      );
      try {
        await page.waitForTimeout(1500);
        expect(await snapshot()).toEqual([expect.objectContaining(WHOLE)]);
        await page.frames()[1]?.evaluate(() => window.scrollTo(0, 60));
        await page.waitForTimeout(500);
        expect(await snapshot()).toEqual([expect.objectContaining(WHOLE)]);
        expect((await secures()).at(-1)).toEqual([expect.objectContaining(WHOLE)]);
      } finally {
        await page.close();
      }
    }, 60_000);

    // A CSP sandbox leaves the parent no attribute to see, so the script's report is placed by field: it must still be refreshed once the document has
    // loaded (no window `load` reaches it), and must not stand for frames it cannot hear.
    it('a CSP-sandboxed document: its field rect is posted again after a late layout shift', async () => {
      await bootInjected(
        'csp',
        '<body style="margin:0"><img src="http://slow.test/x" style="display:block"><input type="password" style="display:block;width:100px;height:30px"></body>',
      );
      try {
        await expect
          .poll(snapshot, { timeout: 15_000 })
          .toEqual([expect.objectContaining({ type: 'text', top: 180, left: 50 })]);
      } finally {
        await page.close();
      }
    }, 60_000);

    it('a CSP-sandboxed document masks the frames nested in it whole', async () => {
      await bootInjected(
        'csp',
        `<body style="margin:0"><iframe srcdoc="${FORM.replace(/"/g, '&quot;')}" style="position:absolute;left:20px;top:30px;width:200px;height:100px;border:0"></iframe></body>`,
      );
      try {
        const nestedRect = { type: 'hidden', top: 110, left: 70, bottom: 210, right: 270 };
        await expect.poll(snapshot, { timeout: 15_000 }).toEqual([nestedRect]);
        await page.waitForTimeout(1000);
        expect(await snapshot()).toEqual([nestedRect]);
      } finally {
        await page.close();
      }
    }, 60_000);
  });

  // #896 leaves a plain frame's old areas standing when it navigates to a document with no script; a sandboxed one must not.
  it('a frame that reported, then became sandboxed and navigated to a document with no script, is masked whole (done or still loading)', async () => {
    for (const slow of ['', '<img src="http://never.test/x.png">']) {
      await boot('allow-scripts');
      try {
        await page.route('http://never.test/**', () => {}); // never answers: the next document's `load` never fires
        const child = page.frames()[1];
        await child?.evaluate(frameShipped.code);
        await child?.evaluate(() =>
          (
            window as unknown as { BugseeWebViewFrame: { launch(): { active: boolean } } }
          ).BugseeWebViewFrame.launch(),
        );
        await expect.poll(snapshot, { timeout: 15_000 }).toEqual([FIELD]);
        await page.evaluate(
          (next) => {
            const f = document.getElementById('child') as HTMLIFrameElement;
            f.setAttribute('sandbox', 'allow-forms');
            f.srcdoc = next;
          },
          `${FORM.replace('top:10px', 'top:100px')}${slow}`,
        );
        await expect.poll(snapshot, { timeout: 15_000 }).toEqual([expect.objectContaining(WHOLE)]);
        await expect
          .poll(async () => (await secures()).at(-1), { timeout: 15_000 })
          .toEqual([expect.objectContaining(WHOLE)]);
      } finally {
        await page.close();
      }
    }
  }, 120_000);

  // Restricted, navigated and widened again in ONE task: the composer never sees the restrictive attribute, only the records' old values.
  it('a restriction widened again in the same task still masks the document loaded under it', async () => {
    await boot('allow-scripts');
    try {
      await expect.poll(snapshot, { timeout: 15_000 }).toEqual([]);
      await page.evaluate((form) => {
        const f = document.getElementById('child') as HTMLIFrameElement;
        f.setAttribute('sandbox', 'allow-forms');
        f.srcdoc = `${form}<p>next</p>`;
        f.setAttribute('sandbox', 'allow-scripts');
      }, FORM);
      await expect.poll(snapshot, { timeout: 15_000 }).toEqual([expect.objectContaining(WHOLE)]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it('a sandboxed frame added after launch is masked', async () => {
    await boot('allow-scripts');
    try {
      await page.evaluate((form) => {
        const f = document.createElement('iframe');
        f.setAttribute('sandbox', 'allow-forms');
        f.srcdoc = form;
        f.style.cssText = 'position:absolute;left:420px;top:90px;width:180px;height:180px';
        document.body.appendChild(f);
      }, FORM);
      await expect
        .poll(snapshot, { timeout: 15_000 })
        .toEqual([expect.objectContaining({ type: 'hidden', left: 420, top: 90 })]);
    } finally {
      await page.close();
    }
  }, 60_000);
});
