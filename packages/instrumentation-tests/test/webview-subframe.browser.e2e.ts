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
import { buildShipped, FRAME_MASK_NAME, FRAME_NAME, type Shipped } from './webview-shipped';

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

// #927: a host picks the sub-frame script by whether it captures in frames. Without capture, what leaves a frame and what native
// gets are the same with either file. The frame is sandboxed (opaque origin), so the top frame cannot read it itself: every rect
// of its field comes from the frame script.
describe.each(
  ENGINES,
)('the two sub-frame scripts look the same to native - real $name', (engine) => {
  const SANDBOXED = PAGE.replace(
    '<iframe id="child"',
    '<iframe id="child" sandbox="allow-scripts"',
  );
  let outDir = '';
  let full: Shipped;
  let scripts: Shipped[];
  let browser: Browser;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-subframe-same-'));
    full = await buildShipped(outDir);
    scripts = [await buildShipped(outDir, FRAME_NAME), await buildShipped(outDir, FRAME_MASK_NAME)];
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  /**
   * What of the top frame's messages can come from a frame: the hello (less its clock readings and random session id) and the `secure` sets, a set
   * posted again (a matter of timing) counted once. The rest are the top page's own rows.
   */
  function stable(sent: string[]) {
    const messages = sent.map((s) => JSON.parse(s) as Record<string, unknown>);
    const hello = messages
      .filter((m) => m.k === 'hello')
      .map(({ ts: _ts, mono: _mono, o: _origin, session: _session, ...rest }) => rest);
    const secure = messages.filter((m) => m.k === 'secure').map((m) => JSON.stringify(m.p));
    return { hello, secure: secure.filter((set, i) => set !== secure[i - 1]) };
  }

  /** One session with `script` in the frame: what native was sent, what the frame sent its parent, what native pulls. */
  async function session(script: string) {
    const page = await browser.newPage();
    try {
      await page.setContent(SANDBOXED);
      const child = await (await page.$('#child'))?.contentFrame();
      if (!child) throw new Error('no child frame');
      await child.waitForSelector('#pw');
      await page.evaluate(() => {
        const sent: string[] = [];
        const bubbles: unknown[] = [];
        const w = window as unknown as Record<string, unknown>;
        w.__sent = sent;
        w.__bubbles = bubbles;
        w.BugseeBridge = { post: (s: string) => sent.push(s) };
        w.BugseeFrame = { post: (s: string) => sent.push(s) };
        window.addEventListener('message', (e) => bubbles.push(e.data));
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
      // the frame's own native sinks, so anything a frame sent by itself would be seen (an init script does not reach this frame)
      await child.evaluate(() => {
        const sent: string[] = [];
        const w = window as unknown as Record<string, unknown>;
        w.__sent = sent;
        w.BugseeBridge = { post: (s: string) => sent.push(s) };
        w.BugseeFrame = { postMessage: (s: string) => sent.push(s) };
      });
      await child.addScriptTag({ content: script });
      await child.evaluate(() =>
        (
          window as unknown as { BugseeWebViewFrame: { launch(): unknown } }
        ).BugseeWebViewFrame.launch(),
      );
      const pulled = () =>
        page.evaluate(() =>
          (
            window as unknown as { __bugsee_bridge: { snapshot(): string } }
          ).__bugsee_bridge.snapshot(),
        );
      // Each position is waited for as a PUSH, before anything is pulled. A pull answers the signal that is out, and a change it has
      // already read may then never be pushed (#962): pulling first would leave it to timing whether the list holds that position.
      const pushed = (top: number) =>
        expect
          .poll(
            async () => {
              const sent = await page.evaluate(
                () => (window as unknown as { __sent: string[] }).__sent,
              );
              return JSON.parse(stable(sent).secure.at(-1) ?? '[]') as unknown[];
            },
            { timeout: 15_000, message: `no push told native of the field at top ${top}` },
          )
          .toContainEqual(expect.objectContaining({ top, left: FIELD.left }));
      await pushed(FIELD.top);
      // a narrower set is told 500 ms after two frames, unless a pull has carried it first: pull only after that (#1021)
      await page.waitForTimeout(1200);
      await expect.poll(pulled, { timeout: 15_000 }).toContain('"left":60'); // (and answers the signal that is out)
      await child.evaluate(() => {
        (document.getElementById('pw') as HTMLElement).style.top = '20px';
      });
      await pushed(FIELD.top + 10);
      await page.waitForTimeout(1200);
      await expect.poll(pulled, { timeout: 15_000 }).toContain('"top":100');
      await page.waitForTimeout(1200); // let a trailing message arrive: a narrower set is told 500 ms after two frames (#1021)
      const read = async (realm: Page | typeof child, name: string): Promise<unknown[]> =>
        JSON.parse(
          await realm.evaluate(
            (key) => JSON.stringify((window as unknown as Record<string, unknown>)[key]),
            name,
          ),
        ) as unknown[];
      // `n` is the frame's random id and `q` counts its posts: how often the same set is posted is a matter of timing
      const bubbles = (await read(page, '__bubbles')).map((b) =>
        JSON.stringify({ ...(b as object), n: undefined, q: undefined }),
      );
      return {
        native: stable((await read(page, '__sent')) as string[]),
        fromFrame: await read(child, '__sent'),
        bubbles: bubbles.filter((bubble, i) => bubble !== bubbles[i - 1]),
        pulled: await pulled(),
      };
    } finally {
      await page.close();
    }
  }

  it('sends the same hello, the same secure messages and the same frame-to-parent messages', async () => {
    const [withCapture, maskOnly] = [
      await session((scripts[0] as Shipped).code),
      await session((scripts[1] as Shipped).code),
    ];
    expect(maskOnly.native.hello).toHaveLength(1);
    expect(maskOnly.native.secure.at(-1)).toContain('"top":100');
    expect(maskOnly.bubbles.length).toBeGreaterThan(0);
    expect(maskOnly.fromFrame).toEqual([]); // a frame that only masks says nothing to native itself
    expect(maskOnly).toEqual(withCapture);
  }, 90_000);
});
