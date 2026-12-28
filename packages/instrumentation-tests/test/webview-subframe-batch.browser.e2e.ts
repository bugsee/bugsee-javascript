// Several sub-frame rows in one message (#915, `capture.frameBatchMs`) in REAL engines: the SHIPPED frame script in every frame, posting
// to a `BugseeFrame` sink. What a native host relies on: every message is schema-valid, no row is lost or repeated, `s` rises across
// both kinds, a page that breaks `setTimeout` after load holds nothing back, and rows held when the frame navigates away still leave.

import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { type Browser, chromium, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME, WEBVIEW_DIR } from './webview-shipped';

interface Row {
  s: number;
  ts: number;
  mono: number;
  p: { data: { type: string; url?: string } };
}
type Msg = (Row & { k: 'frame' }) | { k: 'frames'; e: Row[]; end?: true; at: number; o: number };

const validate = new Ajv({ allErrors: true }).compile(
  JSON.parse(readFileSync(join(WEBVIEW_DIR, 'bridge-protocol.schema.json'), 'utf8')),
);
let server: Server;
let port = 0;
let frameScript = '';

beforeAll(async () => {
  frameScript = (await buildShipped(mkdtempSync(join(tmpdir(), 'sub-batch-')), FRAME_NAME)).code;
  server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url.startsWith('/api')) {
      res
        .writeHead(url.includes('missing') ? 404 : 200, { 'content-type': 'text/plain' })
        .end('ok');
    } else {
      const body = url.startsWith('/frame') ? '' : '<iframe src="/frame"></iframe>';
      res
        .writeHead(200, { 'content-type': 'text/html' })
        .end(`<!doctype html><body>${body}</body>`);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.close();
});

const SINK = `
  (() => { try { Object.defineProperty(window, 'BugseeFrame', { value: { postMessage: (s) => window.__sink(String(s)) }, configurable: false }); } catch (e) {} })();`;

const rowsOf = (messages: Msg[]): Row[] => messages.flatMap((m) => (m.k === 'frames' ? m.e : [m]));

describe.each([
  { name: 'Chromium', launch: () => chromium.launch({ headless: true }) },
  { name: 'WebKit', launch: () => webkit.launch() },
])('sub-frame rows in one message - real $name', (engine) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await engine.launch();
  });
  afterAll(async () => {
    await browser.close();
  });

  const open = async (capture: Record<string, unknown>, before = '') => {
    const messages: Msg[] = [];
    const invalid: string[] = [];
    const context = await browser.newContext();
    await context.exposeBinding('__sink', (_source, raw: string) => {
      const message = JSON.parse(raw) as Msg;
      if (!validate(message)) invalid.push(raw);
      messages.push(message);
    });
    await context.addInitScript(SINK);
    await context.addInitScript(
      `if (window !== window.top) { ${before}${frameScript}\n;BugseeWebViewFrame.launch({ capture: ${JSON.stringify({ transport: 'android', ...capture })} }); }`,
    );
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    const frame = page.frames()[1];
    if (frame === undefined) throw new Error('no sub-frame');
    return { context, frame, messages, invalid };
  };
  const fetchAll = `Promise.all([0, 1, 2, 3].map((i) => fetch('/api?i=' + i).then((r) => r.text())))`;
  const until = async (read: () => number, atLeast: number): Promise<void> => {
    await expect.poll(read, { timeout: 10_000 }).toBeGreaterThanOrEqual(atLeast);
  };
  const completes = (messages: Msg[]): number =>
    new Set(
      rowsOf(messages)
        .filter((row) => row.p.data.type === 'complete')
        .map((row) => row.p.data.url),
    ).size;

  it('without `frameBatchMs`: `frame` messages only', async () => {
    const h = await open({});
    await h.frame.evaluate(fetchAll);
    await until(() => completes(h.messages), 4);
    expect(h.messages.every((m) => m.k === 'frame')).toBe(true);
    expect(h.invalid).toEqual([]);
    await h.context.close();
  });

  it('with it: valid `frames`, every row once, `s` rising, fewer messages than rows', async () => {
    const h = await open({ frameBatchMs: 250 });
    await h.frame.evaluate(fetchAll);
    await until(() => completes(h.messages), 4);
    const rows = rowsOf(h.messages);
    const s = rows.map((row) => row.s);
    expect(s).toEqual(s.map((_, i) => i));
    expect(rows.filter((row) => row.p.data.type === 'before')).toHaveLength(4);
    expect(h.messages.every((m) => m.k === 'frames')).toBe(true);
    expect(h.messages.length).toBeLessThan(rows.length);
    expect(h.invalid).toEqual([]);
    await h.context.close();
  });

  it('a `setTimeout` that never fires: an HTTP error still sends the list, itself included', async () => {
    // in place before the script runs, so the script's own timer is this one
    const h = await open({ frameBatchMs: 250 }, 'window.setTimeout = () => 1;');
    await h.frame.evaluate(`fetch('/api?missing').then((r) => r.text())`);
    await until(() => completes(h.messages), 1);
    expect(rowsOf(h.messages).map((row) => row.p.data.type)).toContain('before');
    expect(h.invalid).toEqual([]);
    await h.context.close();
  });

  it('a page that breaks `setTimeout` after load holds nothing back', async () => {
    const h = await open({ frameBatchMs: 100 });
    await h.frame.evaluate(`window.setTimeout = () => { throw new Error('broken'); }`);
    await h.frame.evaluate(fetchAll);
    await until(() => completes(h.messages), 4);
    expect(h.invalid).toEqual([]);
    await h.context.close();
  });

  it('a frame blocked past the window: the held row leaves at the first chance after, in order, its times those of its capture', async () => {
    const h = await open({ frameBatchMs: 50 });
    // the fetch starts, then the frame's thread is blocked: no timer of this frame can run
    await h.frame.evaluate(
      `void fetch('/api?blocked').then((r) => r.text()); const until = performance.now() + 1500; while (performance.now() < until);`,
    );
    await until(() => completes(h.messages), 1);
    await h.frame.evaluate(`new Promise((r) => setTimeout(r, 300))`); // whatever follows the response
    const rows = rowsOf(h.messages);
    expect(rows.map((row) => row.s)).toEqual(rows.map((_, i) => i)); // none lost, none doubled
    expect(rows[0]?.p.data.type).toBe('before');
    expect(rows.filter((row) => row.p.data.type === 'before')).toHaveLength(1);
    const first = h.messages[0];
    if (first?.k !== 'frames') throw new Error('the first message is a list');
    const before = first.e[0] as Row;
    const waited = first.at - before.mono;
    expect(waited).toBeGreaterThanOrEqual(1400);
    expect(waited).toBeLessThan(2500);
    // `ts` and `mono` are of the capture, on one time line with `o`
    expect(Math.abs(before.ts - (first.o + before.mono))).toBeLessThan(100);
    expect(h.invalid).toEqual([]);
    await h.context.close();
  });

  it('rows held when the frame navigates away still leave', async () => {
    const h = await open({ frameBatchMs: 250 });
    await h.frame
      .evaluate(
        `fetch('/api?leaving').then((r) => r.text()).then(() => { location.href = '/frame?next'; })`,
      )
      .catch(() => undefined);
    await h.frame.waitForURL(/\/frame\?next$/); // the context can go before `evaluate` answers: that it did navigate is checked here
    await until(() => completes(h.messages), 1);
    expect(h.invalid).toEqual([]);
    await h.context.close();
  });
});
