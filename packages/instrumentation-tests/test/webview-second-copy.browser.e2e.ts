// REAL-BROWSER e2e for a SECOND evaluation of the shipped full bundle in a document whose first copy is still RUNNING (iOS: WebKit may re-run
// a document-start user script after the page calls document.open()/document.write(); the bootstrap then calls launch() again). The
// transport is the iOS one (`webkit.messageHandlers.BugseeBridge.postMessage`), so what is asserted is what the page POSTS to native.
// Required behaviour: the second evaluation's launch is the existing repeat-launch no-op against the first copy (no throw, no second
// hello, same session; the second copy bundles its own core, so this needs the carrier seal to tolerate the first copy's accessors), `__bugsee_bridge` keeps answering, capture continues in the same session, and the obscuring observers follow
// the NEW document content (a password field written by document.write is masked, the old rects are dropped).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, firefox, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, type Shipped } from './webview-shipped';

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

const CONTROL_NONCE = 'second-copy-control';
const FIELD = (id: string, top: number, left: number) =>
  `<input id="${id}" type="password" style="position:absolute;top:${top}px;left:${left}px;width:100px;height:20px">`;

interface Posted {
  k: string;
  t?: string;
  p?: Array<{ top: number; left: number }>;
}

describe.each(ENGINES)('second copy of the bundle while the first runs - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-second-copy-'));
    full = await buildShipped(outDir);
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  const posts = (): Promise<Posted[]> =>
    page.evaluate(() =>
      (window as unknown as { seen: string[] }).seen.map((s) => JSON.parse(s) as Posted),
    );
  const secureSets = async (): Promise<Array<Array<{ top: number; left: number }>>> =>
    (await posts()).filter((m) => m.k === 'secure').map((m) => m.p ?? []);

  it('keeps the running copy: no throw, no second hello, bridge + masking + capture continue in one session', async () => {
    page = await browser.newPage();
    try {
      await page.goto('about:blank');
      await page.setContent(`<!doctype html><html><body>${FIELD('old', 10, 10)}</body></html>`);
      await page.evaluate(() => {
        const w = window as unknown as { seen: string[]; webkit: unknown };
        w.seen = [];
        w.webkit = {
          messageHandlers: { BugseeBridge: { postMessage: (m: string) => w.seen.push(m) } },
        };
      });
      const launchInPage = (): Promise<{ threw: string | null; errors: string[] }> =>
        page.evaluate(
          ([nonce]) => {
            const w = window as unknown as {
              BugseeWebView: { launch(t: string, o: Record<string, unknown>): unknown };
              errs?: string[];
            };
            w.errs = w.errs ?? [];
            const errors = w.errs;
            try {
              w.BugseeWebView.launch('app-token', {
                controlNonce: nonce,
                captureNonce: 'second-copy-capture',
                onError: (e: unknown) => errors.push((e as Error)?.message ?? String(e)),
              });
              return { threw: null, errors: [...errors] };
            } catch (e) {
              return { threw: String(e), errors: [...errors] };
            }
          },
          [CONTROL_NONCE],
        );

      await page.addScriptTag({ content: full.code });
      expect((await launchInPage()).threw).toBeNull();
      await page.evaluate(() => new Promise((r) => setTimeout(r, 400)));
      expect((await secureSets()).at(-1)).toEqual([expect.objectContaining({ top: 10, left: 10 })]);
      const hellosBefore = (await posts()).filter((m) => m.k === 'hello').length;
      expect(hellosBefore).toBe(1);

      // the page rewrites its document, then the document-start script runs again and the bootstrap launches again
      await page.evaluate(
        (field) => {
          document.open();
          document.write(`<!doctype html><html><body>${field}<p>new</p></body></html>`);
          document.close();
        },
        FIELD('fresh', 50, 60),
      );
      await page.addScriptTag({ content: full.code }); // the document-start script, run again
      const second = await launchInPage();
      expect(second.threw).toBeNull(); // (a) no throw
      expect(second.errors.join('\n')).toMatch(/more than once/); // the existing repeat-launch no-op
      // exactly these three reports, in order: the second copy's refused bridge define (the first copy's is non-configurable), the
      // repeat-launch notice, and the cross-copy inert-client notice
      expect(second.errors).toEqual([
        expect.stringMatching(/redefine|unconfigurable|readonly/i),
        expect.stringMatching(/more than once/),
        expect.stringMatching(/another module copy/),
      ]);
      await page.evaluate(() => new Promise((r) => setTimeout(r, 600)));
      expect((await posts()).filter((m) => m.k === 'hello').length).toBe(1); // no second hello

      // (b) masking follows the new content: the written field is POSTED. Waited for before anything is pulled: a pull answers the signal
      // that is out, and a change it has already read is then never pushed (#962)
      await expect
        .poll(async () => (await secureSets()).at(-1), { timeout: 15_000 })
        .toEqual([expect.objectContaining({ top: 50, left: 60 })]);
      // (c) the control bridge keeps working: snapshot reads the NEW content only; a wrong token is still rejected
      const snapshot = await page.evaluate(() =>
        JSON.parse(
          (
            window as unknown as { __bugsee_bridge: { snapshot(): string } }
          ).__bugsee_bridge.snapshot(),
        ),
      );
      expect(snapshot).toEqual([expect.objectContaining({ top: 50, left: 60 })]);
      await page.evaluate(() =>
        (
          window as unknown as { __bugsee_bridge: { control(s: string): void } }
        ).__bugsee_bridge.control('{"k":"control","b":1,"tok":"wrong"}'),
      );
      expect(
        (await page.evaluate(() => (window as unknown as { errs: string[] }).errs)).join('\n'),
      ).toMatch(/rejected an unauthenticated control message/);

      // (d) a field added later is still seen
      await page.evaluate(
        (field) => document.body.insertAdjacentHTML('beforeend', field),
        FIELD('later', 90, 10),
      );
      await expect
        .poll(async () => (await secureSets()).at(-1)?.length, { timeout: 15_000 })
        .toBe(2);

      // capture continues in the same session (console + network), with no new hello
      const before = (await posts()).length;
      await page.evaluate(async () => {
        console.log('after-document-open-marker');
        await fetch(location.href).catch(() => undefined);
      });
      await expect
        .poll(
          async () =>
            (await posts())
              .slice(before)
              .filter((m) => m.k === 'entry')
              .map((m) => m.t),
          { timeout: 15_000 },
        )
        .toEqual(expect.arrayContaining(['log', 'network']));
      expect((await posts()).filter((m) => m.k === 'hello').length).toBe(1);
    } finally {
      await page.close();
    }
  }, 120_000);
});
