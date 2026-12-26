// Sub-frame RESOURCE rows (#831 R5) in REAL engines: the SHIPPED frame script injected in every frame (as the native hosts do), several
// iframes loading scripts, styles and images concurrently, posting to a `BugseeFrame` sink. Asserts the native-facing rules: in each
// frame a `before` is followed by ITS `complete` with nothing of that frame between them, the same `o`/`id`, one `mono` per pair,
// `finish` on the before, `initiator` on both rows, `s` strictly increasing in send order, and that a frame that does not opt in is silent.

import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME } from './webview-shipped';

interface Msg {
  k: string;
  f: string;
  s: number;
  ts: number;
  mono: number;
  o: number;
  p: { timestamp: number; data: Record<string, unknown> };
}
interface Row {
  frameUrl: string;
  msg: Msg;
}

const servers: Server[] = [];
const listen = (handler: Parameters<typeof createServer>[1]): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer(handler);
    servers.push(server);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });

let frameScript = '';
beforeAll(async () => {
  const shipped = await buildShipped(mkdtempSync(join(tmpdir(), 'sub-res-')), FRAME_NAME);
  frameScript = shipped.code;
});
afterAll(() => {
  for (const server of servers) server.close();
});

const ENGINES = [
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
] as const;

const SINK_SHIM = `
  (() => { try { Object.defineProperty(window, 'BugseeFrame', { value: { postMessage: (s) => window.__sink(String(s)) }, configurable: false }); } catch (e) {} })();`;

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

describe.each(ENGINES)('sub-frame resource rows - real $name', (engine) => {
  let browser: Browser;
  let port = 0;

  beforeAll(async () => {
    browser = await engine.launch();
    port = await listen((req, res) => {
      const url = req.url ?? '/';
      const delay = 5 + (url.length % 7) * 11;
      const send = (type: string, body: string | Buffer): void => {
        setTimeout(() => res.writeHead(200, { 'content-type': type }).end(body), delay);
      };
      if (url.startsWith('/r/') && url.includes('.js')) send('text/javascript', '/* r */');
      else if (url.startsWith('/r/') && url.includes('.css')) send('text/css', 'b{color:red}');
      else if (url.startsWith('/r/') && url.includes('.png')) send('image/png', PNG);
      else if (url.startsWith('/frame-')) {
        const n = url.slice('/frame-'.length).split('?')[0];
        const tags = Array.from(
          { length: 6 },
          (_, i) =>
            `<script src="/r/${n}-${i}.js"></script><link rel="stylesheet" href="/r/${n}-${i}.css"><img src="/r/${n}-${i}.png">`,
        ).join('');
        res
          .writeHead(200, { 'content-type': 'text/html' })
          .end(`<!doctype html><body>${tags}</body>`);
      } else {
        res
          .writeHead(200, { 'content-type': 'text/html' })
          .end(
            `<!doctype html><body><iframe src="/frame-a"></iframe><iframe src="/frame-b"></iframe><iframe src="/frame-c"></iframe></body>`,
          );
      }
    });
  });
  afterAll(async () => {
    await browser.close();
  });

  const open = async (launchArg: string): Promise<Row[]> => {
    const rows: Row[] = [];
    const context = await browser.newContext();
    await context.exposeBinding('__sink', ({ frame }, raw: string) => {
      try {
        rows.push({ frameUrl: frame.url(), msg: JSON.parse(raw) });
      } catch {
        /* not ours */
      }
    });
    await context.addInitScript(SINK_SHIM);
    await context.addInitScript(
      `${frameScript}\n;try{BugseeWebViewFrame.launch(${launchArg});}catch(e){}`,
    );
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    // Wait for the rows to arrive (WebKit holds element entries 100 ms) instead of a fixed sleep: until the count is stable for 1 s.
    let last = -1;
    let stableSince = Date.now();
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      await page.waitForTimeout(250);
      if (rows.length !== last) {
        last = rows.length;
        stableSince = Date.now();
      } else if (
        Date.now() - stableSince >= 1000 &&
        (last > 0 || Date.now() - stableSince >= 2500)
      ) {
        break;
      }
    }
    await context.close();
    return rows;
  };
  const resourceRows = (rows: Row[]): Row[] =>
    rows.filter((r) => r.msg.p.data.mechanism === 'resource');

  it('opted-in frames send whole before/complete pairs that never interleave within a frame, with s in send order', async () => {
    const rows = await open(`{capture:{transport:'android',captureResourceTiming:true}}`);
    const frames = [...new Set(rows.map((r) => r.msg.f))];
    expect(frames.length).toBeGreaterThanOrEqual(3); // three iframes, each its own id
    let pairs = 0;
    for (const f of frames) {
      const mine = rows.filter((r) => r.msg.f === f);
      // s is the order the rows arrived in (the sink is called in send order) and strictly increasing without gaps
      expect(mine.map((r) => r.msg.s)).toEqual(mine.map((_, i) => i));
      const res = mine.filter((r) => r.msg.p.data.mechanism === 'resource');
      expect(res.length % 2).toBe(0);
      // nothing of THIS frame between a before and its complete: they are adjacent in the frame's own sequence
      for (let i = 0; i < res.length; i += 2) {
        const b = res[i] as Row;
        const c = res[i + 1] as Row;
        expect(c.msg.s).toBe(b.msg.s + 1);
        expect(b.msg.p.data.type).toBe('before');
        expect(c.msg.p.data.type).toBe('complete');
        expect(c.msg.p.data.id).toBe(b.msg.p.data.id);
        expect(c.msg.o).toBe(b.msg.o);
        expect(c.msg.mono).toBe(b.msg.mono); // read once for the pair
        expect(b.msg.p.data.finish).toBe(c.msg.ts); // finish on the before, equal to the complete's time
        expect(Number(b.msg.p.data.finish)).toBeGreaterThanOrEqual(b.msg.ts);
        expect(c.msg.p.data).not.toHaveProperty('finish');
        const initiator = b.msg.p.data.initiator;
        expect(typeof initiator).toBe('string');
        expect(String(initiator).length).toBeLessThanOrEqual(64);
        expect(c.msg.p.data.initiator).toBe(initiator);
        expect(Math.abs(b.msg.o)).toBeLessThanOrEqual(8.64e15);
        pairs++;
      }
    }
    expect(pairs).toBeGreaterThanOrEqual(30); // scripts, styles and images from the frames
    const kinds = new Set(resourceRows(rows).map((r) => r.msg.p.data.initiator));
    for (const k of ['script', 'img']) expect(kinds.has(k), `no ${k} rows`).toBe(true);
    expect(kinds.has('link') || kinds.has('css')).toBe(true);
  });

  it('a frame without captureResourceTiming (absent or false) sends no resource rows', async () => {
    expect(resourceRows(await open(`{capture:{transport:'android'}}`))).toEqual([]);
    expect(
      resourceRows(await open(`{capture:{transport:'android',captureResourceTiming:false}}`)),
    ).toEqual([]);
  });

  it('a non-boolean captureResourceTiming fails closed (off)', async () => {
    expect(
      resourceRows(await open(`{capture:{transport:'android',captureResourceTiming:'yes'}}`)),
    ).toEqual([]);
  });
});
