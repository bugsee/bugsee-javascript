// REAL-BROWSER e2e for #896: a frame that reported through its own frame script navigates to a document with NO script, same-origin or cross-origin,
// whose `load` happens or is held by a subresource that never answers. The new document's password field sits elsewhere: the mask must cover it,
// in the last `secure` push and in a `snapshot()` pull, with no launch option set. The frame script is in the first document of the frame only.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, firefox, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME, NATIVE_PULLS, type Shipped } from './webview-shipped';

const ENGINES = [
  {
    name: 'Chromium',
    launch: () => chromium.launch({ headless: true, args: ['--site-per-process'] }),
  },
  { name: 'Firefox', launch: () => firefox.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

const field = (at: number) =>
  `<!doctype html><body style="margin:0"><input type="password" style="position:absolute;left:${at}px;top:${at}px;width:100px;height:30px"></body>`;
const AT = { left: 50, top: 80 }; // the iframe in the top page
const NEW_FIELD = {
  left: AT.left + 30,
  top: AT.top + 30,
  right: AT.left + 130,
  bottom: AT.top + 60,
};
const WHOLE = {
  type: 'hidden',
  left: AT.left,
  top: AT.top,
  right: AT.left + 300,
  bottom: AT.top + 300,
};

interface Area {
  type: string;
  top: number;
  left: number;
  bottom: number;
  right: number;
}
const covers = (areas: Area[]): boolean =>
  areas.some(
    (a) =>
      a.left <= NEW_FIELD.left &&
      a.top <= NEW_FIELD.top &&
      a.right >= NEW_FIELD.right &&
      a.bottom >= NEW_FIELD.bottom,
  );

const BY_FIELD = expect.objectContaining({
  type: 'text',
  left: NEW_FIELD.left,
  top: NEW_FIELD.top,
});

describe.each(ENGINES)('a frame leaving for a document with no script - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let frame: Shipped;
  let browser: Browser;
  const servers: Server[] = [];
  const origins = { same: '', cross: '' };
  const hung: Array<{ destroy(): void }> = [];
  let topBody = '';

  const serve = async (host: string): Promise<string> => {
    const server = createServer((req, res) => {
      if (req.url === '/hang') {
        hung.push(res);
        return;
      }
      res.setHeader('content-type', 'text/html');
      if (req.url === '/top') res.end(topBody);
      else if (req.url === '/first') res.end(field(10));
      else
        res.end(
          req.url === '/held'
            ? field(30).replace('</body>', '<img src="/hang"></body>')
            : field(30),
        );
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return `http://${host}:${(server.address() as AddressInfo).port}`;
  };

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-departed-'));
    full = await buildShipped(outDir);
    frame = await buildShipped(outDir, FRAME_NAME);
    // two SITES, not only two origins: Chromium then runs them in two processes
    origins.same = await serve('127.0.0.1');
    origins.cross = await serve('localhost');
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    for (const r of hung) r.destroy();
    for (const s of servers) {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  const snapshot = async (page: Page): Promise<Area[]> =>
    JSON.parse(
      await page.evaluate(() =>
        (
          window as unknown as { __bugsee_bridge: { snapshot(): string } }
        ).__bugsee_bridge.snapshot(),
      ),
    ) as Area[];
  const lastPush = async (page: Page): Promise<Area[]> => {
    const posts = await page.evaluate(() => (window as unknown as { __posts: string[] }).__posts);
    const sets = posts
      .map((raw) => JSON.parse(raw) as { k?: string; p?: string | Area[] })
      .filter((m) => m.k === 'secure')
      .map((m) => (typeof m.p === 'string' ? (JSON.parse(m.p) as Area[]) : (m.p ?? [])));
    return sets[sets.length - 1] ?? [];
  };

  /** A launched top page whose iframe has loaded `/first` with the frame script in it. */
  async function boot(old: 'same' | 'cross'): Promise<Page> {
    topBody = `<!doctype html><body style="margin:0"><iframe id="child" src="${origins[old]}/first" style="position:absolute;left:${AT.left}px;top:${AT.top}px;width:300px;height:300px;border:0"></iframe></body>`;
    const page = await browser.newPage();
    await page.addInitScript({ content: NATIVE_PULLS }); // the host answers each `secure` with a pull (#962)
    await page.goto(`${origins.same}/top`);
    await page.evaluate(() => {
      const w = window as unknown as { __posts: string[]; BugseeBridge: { post(s: string): void } };
      w.__posts = [];
      w.BugseeBridge = { post: (s) => w.__posts.push(s) };
    });
    await page.addScriptTag({ content: full.code });
    await page.evaluate(() => {
      (
        window as unknown as {
          BugseeWebView: { launch(token: string, options: Record<string, unknown>): unknown };
        }
      ).BugseeWebView.launch('app-token', {
        transport: 'android',
        controlNonce: 'departed-control-nonce',
        captureNonce: 'departed-capture-nonce',
        captureNetwork: false,
      });
    });
    const child = page.frames().find((f) => f !== page.mainFrame());
    await child?.addScriptTag({ content: frame.code });
    await child?.evaluate(() =>
      (
        window as unknown as { BugseeWebViewFrame: { launch(): unknown } }
      ).BugseeWebViewFrame.launch(),
    );
    // masked by field: the frame's script reports
    await expect
      .poll(() => snapshot(page), { timeout: 15_000 })
      .toEqual([expect.objectContaining({ type: 'text', left: AT.left + 10, top: AT.top + 10 })]);
    return page;
  }

  for (const old of ['same', 'cross'] as const) {
    for (const next of ['same', 'cross'] as const) {
      for (const load of ['done', 'held'] as const) {
        it(`${old} -> ${next} origin, load ${load}: the new document's field is covered`, async () => {
          const page = await boot(old);
          try {
            await page.evaluate((url) => {
              (document.getElementById('child') as HTMLIFrameElement).src = url;
            }, `${origins[next]}/${load}`);
            // the new document is in place
            await expect
              .poll(async () => page.frames()[1]?.url(), { timeout: 15_000 })
              .toBe(`${origins[next]}/${load}`);
            await page.waitForTimeout(600);
            expect(covers(await snapshot(page))).toBe(true);
            expect(covers(await lastPush(page))).toBe(true);
            if (next === 'cross') {
              // unreadable and silent: masked whole for as long as it is there
              expect(await snapshot(page)).toEqual([expect.objectContaining(WHOLE)]);
            } else {
              // readable: the parent attaches and masks its field, not the whole frame
              await expect.poll(() => snapshot(page), { timeout: 15_000 }).toEqual([BY_FIELD]);
              // the last push has the field, not the whole frame; the place the old field left may be listed in it, where a
              // pull and no later message gave it back (#1021)
              const pushed = await lastPush(page);
              expect(pushed).toContainEqual(BY_FIELD);
              expect(pushed).not.toContainEqual(expect.objectContaining(WHOLE));
            }
          } finally {
            await page.close();
          }
        }, 60_000);
      }
    }
  }

  // The old document's process is busy when the next one commits, so its farewell arrives AFTER the parent has attached to the new document.
  it('a farewell that arrives late leaves a readable document masked by field', async () => {
    const page = await boot('cross');
    try {
      await page.frames()[1]?.evaluate(() => {
        setTimeout(() => {
          const until = performance.now() + 500;
          while (performance.now() < until) {
            // busy
          }
        }, 30);
      });
      await page.waitForTimeout(80);
      await page.evaluate((url) => {
        (document.getElementById('child') as HTMLIFrameElement).src = url;
      }, `${origins.same}/done`);
      await page.waitForTimeout(2000);
      expect(await snapshot(page)).toEqual([BY_FIELD]);
      expect(await lastPush(page)).toEqual([BY_FIELD]);
    } finally {
      await page.close();
    }
  }, 60_000);
});
