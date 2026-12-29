// REAL-BROWSER e2e for #1000: a sub-frame's own script is stopped while its document stays. A parent that can read the document
// reads it from then on; one that cannot masks the frame whole.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Frame, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME, NATIVE_PULLS, type Shipped } from './webview-shipped';

const ENGINES = [
  {
    name: 'Chromium',
    launch: () => chromium.launch({ headless: true, args: ['--site-per-process'] }),
  },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

interface Area {
  type: string;
  top: number;
  left: number;
  bottom: number;
  right: number;
}

const input = (top: number) =>
  `<input type="password" style="position:absolute;left:10px;top:${top}px;width:100px;height:30px">`;
const doc = (body: string) => `<!doctype html><body style="margin:0">${body}</body>`;
const iframe = (src: string, width: number, height: number) =>
  `<iframe src="${src}" style="position:absolute;left:50px;top:80px;width:${width}px;height:${height}px;border:0"></iframe>`;
/** A field `top` px into the frame at (50,80). */
const field = (top: number, depth = 1) =>
  expect.objectContaining({ type: 'text', left: 50 * depth + 10, top: 80 * depth + top });
const WHOLE = expect.objectContaining({ type: 'hidden', left: 50, top: 80, bottom: 480 });

type Handles = { __client: { stop(): unknown }; __frame: { stop(): void }; __posts: string[] };
const sets = (posts: string[]): Area[][] =>
  posts
    .map((raw) => JSON.parse(raw) as { k?: string; p?: string | Area[] })
    .filter((m) => m.k === 'secure')
    .map((m) => (typeof m.p === 'string' ? (JSON.parse(m.p) as Area[]) : (m.p ?? [])));

describe.each(ENGINES)('a frame whose own script stops - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let frame: Shipped;
  let browser: Browser;
  const servers: Server[] = [];
  const origins = { same: '', cross: '' };
  let topBody = '';

  const serve = async (host: string): Promise<string> => {
    const server = createServer((req, res) => {
      if (req.url === '/hang') return; // a frame that stays on its initial document
      res.setHeader('content-type', 'text/html');
      if (req.url === '/top') res.end(topBody);
      else if (req.url === '/next') res.end(doc(input(200)));
      else if (req.url === '/middle') res.end(doc(input(10) + iframe('/leaf', 200, 200)));
      else if (req.url === '/outer')
        res.end(doc(input(10) + iframe(`${origins.cross}/leaf`, 200, 200)));
      else res.end(doc(input(10)));
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return `http://${host}:${(server.address() as AddressInfo).port}`;
  };

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-stopped-'));
    full = await buildShipped(outDir);
    frame = await buildShipped(outDir, FRAME_NAME);
    // two SITES, not only two origins: Chromium then runs them in two processes
    origins.same = await serve('127.0.0.1');
    origins.cross = await serve('localhost');
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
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
  const pushes = async (page: Page): Promise<Area[][]> =>
    sets(await page.evaluate(() => (window as unknown as Handles).__posts));

  const launchFrame = async (child: Frame): Promise<void> => {
    await child.addScriptTag({ content: frame.code });
    await child.evaluate(() => {
      const w = window as unknown as Handles & {
        BugseeWebViewFrame: { launch(): Handles['__frame'] };
      };
      w.__frame = w.BugseeWebViewFrame.launch();
    });
  };

  /** A launched top page over one frame with the frame script in it (and in the frame's own child, for `/middle`). */
  async function boot(origin: 'same' | 'cross', path = '/first'): Promise<Page> {
    topBody = doc(iframe(`${origins[origin]}${path}`, 300, 400));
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
      const w = window as unknown as Handles & {
        BugseeWebView: {
          launch(token: string, options: Record<string, unknown>): Handles['__client'];
        };
      };
      w.__client = w.BugseeWebView.launch('app-token', {
        transport: 'android',
        controlNonce: 'stopped-control-nonce',
        captureNonce: 'stopped-capture-nonce',
        captureNetwork: false,
      });
    });
    for (const child of page.frames().slice(1)) await launchFrame(child);
    return page;
  }
  const stopFrame = (child: Frame): Promise<void> =>
    child.evaluate(() => (window as unknown as Handles).__frame.stop());
  const addField = (child: Frame, html: string): Promise<void> =>
    child.evaluate((h) => document.body.insertAdjacentHTML('beforeend', h), html);
  /** Until start-up is over: for a few seconds after it the parent still reconciles on its own, which would do the takeover for us. */
  const quiet = (page: Page) => page.waitForTimeout(3_000);
  const settled = (page: Page, areas: unknown[]) =>
    expect.poll(() => snapshot(page), { timeout: 15_000 }).toEqual(areas);
  /** By what was PUSHED, for after a stop: a pull reconciles the frames by itself, so it would hide a parent that never noticed. */
  const pushed = (page: Page, areas: unknown[]) =>
    expect.poll(async () => (await pushes(page)).at(-1), { timeout: 5_000 }).toEqual(areas);

  it('same origin: the parent reads the frame from then on, with no mask of the whole frame on the way, and follows its navigation', async () => {
    const page = await boot('same');
    try {
      const child = page.frames()[1] as Frame;
      await settled(page, [field(10)]);
      await quiet(page);
      const from = (await pushes(page)).length;
      await stopFrame(child);
      await addField(child, input(100));
      await pushed(page, [field(10), field(100)]);
      await page.waitForTimeout(300);
      const after = (await pushes(page)).slice(from);
      expect(after.at(-1)).toEqual([field(10), field(100)]);
      expect(after.flat().filter((a) => a.type === 'hidden')).toEqual([]);
      // taken over, then navigating: the new document is read, as for any frame the parent attached to
      await page.evaluate(() => {
        (document.querySelector('iframe') as HTMLIFrameElement).src = '/next';
      });
      await pushed(page, [field(200)]);
      expect(await snapshot(page)).toEqual([field(200)]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it('cross origin: the frame is masked whole and stays so', async () => {
    const page = await boot('cross');
    try {
      const child = page.frames()[1] as Frame;
      await settled(page, [field(10)]);
      await stopFrame(child);
      await addField(child, input(100));
      await pushed(page, [WHOLE]);
      await page.waitForTimeout(600);
      expect((await pushes(page)).at(-1)).toEqual([WHOLE]);
      expect(await snapshot(page)).toEqual([WHOLE]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it('a stopped frame between two scripted ones: the fields of both stay masked', async () => {
    const page = await boot('same', '/middle');
    try {
      const middle = page.frames()[1] as Frame;
      await settled(page, [field(10), field(10, 2)]);
      await quiet(page);
      await stopFrame(middle);
      await addField(middle, input(150));
      await pushed(page, [field(10), field(150), field(10, 2)]);
      await page.waitForTimeout(600);
      expect(await snapshot(page)).toEqual([field(10), field(150), field(10, 2)]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it.each([
    ['', false],
    [' (its document frozen by the page: the stamp cannot be deleted)', true],
  ] as const)(
    'a stopped frame holding a scripted one of another origin%s: that one is masked whole, never bare',
    async (_name, frozen) => {
      const page = await boot('same', '/outer');
      try {
        const middle = page.frames()[1] as Frame;
        await settled(page, [field(10), field(10, 2)]);
        await quiet(page);
        const from = (await pushes(page)).length;
        if (frozen) await middle.evaluate(() => void Object.freeze(document));
        await stopFrame(middle);
        const leaf = expect.objectContaining({ type: 'hidden', left: 100, top: 160, bottom: 360 });
        await pushed(page, [field(10), leaf]);
        await page.waitForTimeout(600);
        expect(await snapshot(page)).toEqual([field(10), leaf]);
        // every push after the stop covers the leaf's field (110,170 to 210,200)
        for (const set of (await pushes(page)).slice(from)) {
          const covers = (a: Area) =>
            a.left <= 110 && a.top <= 170 && a.right >= 210 && a.bottom >= 200;
          expect(set.some(covers)).toBe(true);
        }
      } finally {
        await page.close();
      }
    },
    60_000,
  );

  it('a stopped frame holding one still loading: that one stays masked', async () => {
    const page = await boot('same');
    try {
      const child = page.frames()[1] as Frame;
      await settled(page, [field(10)]);
      await addField(child, iframe(`${origins.cross}/hang`, 200, 200));
      const pending = expect.objectContaining({ type: 'hidden', left: 100, top: 160, bottom: 360 });
      await pushed(page, [field(10), pending]);
      await quiet(page);
      const from = (await pushes(page)).length;
      await stopFrame(child);
      await addField(child, input(300));
      await pushed(page, [field(10), field(300), pending]);
      for (const set of (await pushes(page)).slice(from)) expect(set).toContainEqual(pending);
      expect(await snapshot(page)).toEqual([field(10), field(300), pending]);
    } finally {
      await page.close();
    }
  }, 60_000);

  // Native stops every script at once. `top first` is one turn; `frame first` is the order with a turn between.
  it.each([
    ['same', 'top first'],
    ['same', 'frame first'],
    ['cross', 'top first'],
    ['cross', 'frame first'],
  ] as const)(
    '%s origin, the whole SDK stops, %s: nothing is pushed after the top stopped',
    async (origin, order) => {
      const page = await boot(origin);
      try {
        const child = page.frames()[1] as Frame;
        await settled(page, [field(10)]);
        await quiet(page); // start-up pushes the same set again; `from` must come after them
        const from = (await pushes(page)).length;
        const stopTop = () =>
          page.evaluate(async () => {
            const w = window as unknown as Handles & { __atStop: number };
            await w.__client.stop();
            w.__atStop = w.__posts.length;
          });
        if (order === 'top first') {
          await stopTop();
          await stopFrame(child);
        } else {
          await stopFrame(child);
          // the farewell crosses processes: the top must have acted on it before it is stopped
          if (origin === 'cross') await pushed(page, [WHOLE]);
          await stopTop();
        }
        await page.waitForTimeout(600);
        const [atStop, total] = await page.evaluate(() => {
          const w = window as unknown as Handles & { __atStop: number };
          return [w.__atStop, w.__posts.length];
        });
        expect(total).toBe(atStop);
        const after = (await pushes(page)).slice(from);
        // the accepted limit: a cross-origin frame stopped before the top is masked whole until the top stops
        if (origin === 'cross' && order === 'frame first') expect(after).toEqual([[WHOLE]]);
        else expect(after.flat().filter((a) => a.type === 'hidden')).toEqual([]);
      } finally {
        await page.close();
      }
    },
    60_000,
  );
});
