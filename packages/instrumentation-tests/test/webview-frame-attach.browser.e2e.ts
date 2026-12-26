// REAL-BROWSER e2e for #856: a same-origin child frame that NATIVE NEVER INJECTED the sub-frame script into (a script-created about:blank
// iframe filled through document.open/write; Android measured that it never gets the document-start script) must still be masked, in
// headless Chromium, Firefox and WebKit. The top frame attaches to the readable child document itself, runs the same obscuring on it,
// and places the rects through the frame element as for a bubbled child. A child that has a script of its own bubbles normally and the
// parent steps aside (no double). Cross-origin frames without a script stay native's job (both inject into all frames).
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

const CONTROL_NONCE = 'attach-control-nonce';
const CAPTURE_NONCE = 'attach-capture-nonce';

// The iframe sits at (left 50, top 80), border-free, 300 x 300.
const PAGE = `<!doctype html><html><body style="margin:0"></body></html>`;
const FIELD_HTML = (left: number, top: number, id = 'pw') =>
  `<!doctype html><body style='margin:0'><input id='${id}' type='password' style='position:absolute;left:${left}px;top:${top}px;width:100px;height:30px;box-sizing:border-box;border:0;padding:0'></body>`;
/** The field placed into the top frame's viewport: iframe offset (50, 80) plus the field's own offset. */
const placed = (left: number, top: number) => ({
  top: 80 + top,
  left: 50 + left,
  bottom: 80 + top + 30,
  right: 50 + left + 100,
});

interface Area {
  type: string;
  top: number;
  left: number;
  bottom: number;
  right: number;
}

describe.each(ENGINES)('WebView child frames with no injected script - real $name', (engine) => {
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
  const fields = async (): Promise<Area[]> => (await snapshot()).filter((a) => a.type === 'text');

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-attach-'));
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

  /** Create the iframe from script (no src, no srcdoc: about:blank) and fill it with document.open/write/close, as a widget would. */
  const createFilledFrame = (html: string): Promise<void> =>
    page.evaluate((markup) => {
      const f = document.createElement('iframe');
      f.id = 'child';
      f.style.cssText = 'position:absolute;left:50px;top:80px;width:300px;height:300px;border:0';
      document.body.appendChild(f);
      const d = f.contentDocument as Document;
      d.open();
      d.write(markup);
      d.close();
    }, html);

  it('masks a script-created about:blank iframe filled with document.write, in top coordinates', async () => {
    await boot();
    try {
      await createFilledFrame(FIELD_HTML(10, 10));
      await expect
        .poll(fields, { timeout: 15_000 })
        .toEqual([expect.objectContaining(placed(10, 10))]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it('masks a script-created iframe filled with body.innerHTML and NO document.open at all (measured unmasked on Android)', async () => {
    await boot();
    try {
      await page.evaluate(() => {
        const f = document.createElement('iframe');
        f.id = 'child';
        f.style.cssText = 'position:absolute;left:50px;top:80px;width:300px;height:300px;border:0';
        document.body.appendChild(f);
        (f.contentDocument as Document).body.innerHTML =
          "<input id='pw' type='password' style='position:absolute;left:10px;top:10px;width:100px;height:30px;box-sizing:border-box;border:0;padding:0'>";
      });
      await expect
        .poll(fields, { timeout: 15_000 })
        .toEqual([expect.objectContaining(placed(10, 10))]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it('masks a script-created iframe inside an OPEN shadow root, and re-attaches when it navigates to a new document', async () => {
    await boot();
    try {
      await page.evaluate(
        (markup) => {
          const host = document.createElement('div');
          document.body.appendChild(host);
          const root = host.attachShadow({ mode: 'open' });
          const f = document.createElement('iframe');
          f.id = 'child';
          f.style.cssText =
            'position:absolute;left:50px;top:80px;width:300px;height:300px;border:0';
          root.appendChild(f);
          const d = f.contentDocument as Document;
          d.open();
          d.write(markup);
          d.close();
        },
        FIELD_HTML(10, 10),
      );
      await expect
        .poll(fields, { timeout: 15_000 })
        .toEqual([expect.objectContaining(placed(10, 10))]);
      // the frame navigates to a NEW document (same window): the field of the new one is masked too (a load inside a shadow root is not heard at the document)
      await page.evaluate(
        (markup) => {
          const f = document
            .querySelector('div')
            ?.shadowRoot?.getElementById('child') as HTMLIFrameElement;
          f.srcdoc = markup;
        },
        FIELD_HTML(30, 50, 'pw3'),
      );
      await expect
        .poll(fields, { timeout: 15_000 })
        .toEqual([expect.objectContaining(placed(30, 50))]);
    } finally {
      await page.close();
    }
  }, 90_000);

  it('follows changes in that child: the field moves, a second one is added, one is removed', async () => {
    await boot();
    try {
      await createFilledFrame(FIELD_HTML(10, 10));
      await expect.poll(fields, { timeout: 15_000 }).toHaveLength(1);
      await page.evaluate(() => {
        const d = (document.getElementById('child') as HTMLIFrameElement)
          .contentDocument as Document;
        (d.getElementById('pw') as HTMLElement).style.left = '40px';
      });
      await expect
        .poll(fields, { timeout: 15_000 })
        .toEqual([expect.objectContaining(placed(40, 10))]);
      await page.evaluate(() => {
        const d = (document.getElementById('child') as HTMLIFrameElement)
          .contentDocument as Document;
        const second = d.createElement('input');
        second.type = 'password';
        second.style.cssText =
          'position:absolute;left:10px;top:100px;width:100px;height:30px;box-sizing:border-box;border:0;padding:0';
        d.body.appendChild(second);
      });
      await expect.poll(fields, { timeout: 15_000 }).toHaveLength(2);
      await page.evaluate(() => {
        const d = (document.getElementById('child') as HTMLIFrameElement)
          .contentDocument as Document;
        (d.getElementById('pw') as HTMLElement).remove();
      });
      await expect
        .poll(fields, { timeout: 15_000 })
        .toEqual([expect.objectContaining(placed(10, 100))]);
    } finally {
      await page.close();
    }
  }, 90_000);

  it('re-attaches after the child document.open()s itself again: the new field is masked and keeps following changes', async () => {
    await boot();
    try {
      await createFilledFrame(FIELD_HTML(10, 10));
      await expect.poll(fields, { timeout: 15_000 }).toHaveLength(1);
      await page.evaluate(
        (markup) => {
          const d = (document.getElementById('child') as HTMLIFrameElement)
            .contentDocument as Document;
          d.open();
          d.write(markup);
          d.close();
        },
        FIELD_HTML(20, 30, 'pw2'),
      );
      await expect
        .poll(fields, { timeout: 15_000 })
        .toEqual([expect.objectContaining(placed(20, 30))]);
      // the re-opened document lost its listeners: a later change must still be followed
      await page.evaluate(() => {
        const d = (document.getElementById('child') as HTMLIFrameElement)
          .contentDocument as Document;
        (d.getElementById('pw2') as HTMLElement).style.top = '60px';
      });
      await expect
        .poll(fields, { timeout: 15_000 })
        .toEqual([expect.objectContaining(placed(20, 60))]);
    } finally {
      await page.close();
    }
  }, 90_000);

  it('masks a srcdoc frame the sub-frame script was never injected into, and drops the mask when the frame is removed', async () => {
    await boot();
    try {
      await page.evaluate(
        (markup) => {
          const f = document.createElement('iframe');
          f.id = 'child';
          f.style.cssText =
            'position:absolute;left:50px;top:80px;width:300px;height:300px;border:0';
          f.srcdoc = markup;
          document.body.appendChild(f);
        },
        FIELD_HTML(10, 10),
      );
      await expect
        .poll(fields, { timeout: 15_000 })
        .toEqual([expect.objectContaining(placed(10, 10))]);
      await page.evaluate(() => document.getElementById('child')?.remove());
      await expect.poll(snapshot, { timeout: 15_000 }).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it('a child that gets its own script bubbles normally and the parent steps aside: one area, no double', async () => {
    await boot();
    try {
      await createFilledFrame(FIELD_HTML(10, 10));
      await expect.poll(fields, { timeout: 15_000 }).toHaveLength(1);
      const child = (await (await page.$('#child'))?.contentFrame()) ?? null;
      await child?.addScriptTag({ content: frame.code });
      await child?.evaluate(() =>
        (
          window as unknown as { BugseeWebViewFrame: { launch(): { active: boolean } } }
        ).BugseeWebViewFrame.launch(),
      );
      await page.evaluate(() => new Promise((r) => setTimeout(r, 500)));
      expect(await fields()).toEqual([expect.objectContaining(placed(10, 10))]);
      // still followed afterwards, through the child's own bubbles
      await page.evaluate(() => {
        const d = (document.getElementById('child') as HTMLIFrameElement)
          .contentDocument as Document;
        (d.getElementById('pw') as HTMLElement).style.left = '40px';
      });
      await expect
        .poll(fields, { timeout: 15_000 })
        .toEqual([expect.objectContaining(placed(40, 10))]);
    } finally {
      await page.close();
    }
  }, 60_000);
});
