// Sub-frame NETWORK capture (#828) in REAL engines: the SHIPPED frame script, injected into every frame the way the native hosts do
// (document start, all frames), posting to a `BugseeFrame` sink. `page.exposeBinding` stands in for the native listener: its `source.frame`
// is what the platform hands native for authentication (frame url/origin/main-frame flag), so the test authenticates rows the way native does.
//
// Covers: same-origin, cross-origin and nested frames; sibling frames never colliding; a page that forges the sink getting only its own
// frame's identity; the top frame's own message listener seeing no capture traffic (the privacy reason for the direct sink); masking being
// independent of capture (a capture start made to throw leaves masking running); a frame without the `capture` option staying silent.

import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, type BrowserContext, chromium, type Page, webkit } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildShipped, FRAME_NAME } from './webview-shipped';

interface Row {
  frameUrl: string;
  isMain: boolean;
  raw: string;
  msg: {
    b: number;
    k: string;
    f: string;
    t: string;
    s: number;
    p: { data: { id: string; type: string; url?: string } };
  };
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
  const shipped = await buildShipped(mkdtempSync(join(tmpdir(), 'sub-capture-')), FRAME_NAME);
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

describe.each(ENGINES)('sub-frame network capture - real $name', (engine) => {
  let browser: Browser;
  let portA = 0;
  let portB = 0;

  const cors = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
  beforeAll(async () => {
    browser = await engine.launch();
    // origin A (127.0.0.1:portA): the top page and an API; origin B (a different port = a different origin): frames and an API.
    const frameBody = (kind: string): string => `<!doctype html><body>
      <input type="password" id="pw" style="width:100px;height:20px">
      <script>
        window.__tops = []; addEventListener('message', (e) => window.__tops.push(typeof e.data === 'string' ? e.data : JSON.stringify(e.data)));
        (async () => {
          const base = location.origin;
          await fetch(base + '/api/${kind}?token=hunter2');
          const x = new XMLHttpRequest(); x.open('GET', base + '/api/${kind}-xhr'); x.send();
          ${kind === 'same' ? `new WebSocket('ws://127.0.0.1:${portA}/ws');` : ''}
        })();
      </script>
      ${kind === 'outer' ? `<iframe src="http://127.0.0.1:${portA}/frame-nested"></iframe>` : ''}
    </body>`;
    portA = await listen((req, res) => {
      const url = req.url ?? '/';
      if (url.startsWith('/api/')) {
        res.writeHead(200, cors).end('{"ok":true}');
      } else if (url === '/') {
        res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><body>
          <script>window.__tops = []; fetch('/api/top').catch(() => {}); addEventListener('message', (e) => window.__tops.push(typeof e.data === 'string' ? e.data : JSON.stringify(e.data)));</script>
          <iframe id="same" src="/frame-same"></iframe>
          <iframe id="cross" src="http://127.0.0.1:${portB}/frame-outer"></iframe>
          <iframe id="sib1" src="http://127.0.0.1:${portB}/frame-sib"></iframe>
          <iframe id="sib2" src="http://127.0.0.1:${portB}/frame-sib"></iframe>
          <iframe id="forger" src="http://127.0.0.1:${portB}/frame-forger"></iframe>
        </body>`);
      } else if (url === '/frame-nested') {
        res.writeHead(200, { 'content-type': 'text/html' }).end(frameBody('nested'));
      } else {
        res.writeHead(200, { 'content-type': 'text/html' }).end(frameBody('same'));
      }
    });
    // A minimal RFC 6455 server on origin A: accept, send one text message, then close (enough to see create/open/message/close).
    servers[servers.length - 1]?.on('upgrade', (req, socket) => {
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.write(Buffer.from([0x81, 0x05, 0x68, 0x65, 0x6c, 0x6c, 0x6f])); // text frame "hello"
      setTimeout(() => {
        socket.write(Buffer.from([0x88, 0x02, 0x03, 0xe8])); // close, code 1000
        socket.end();
      }, 200);
      socket.on('error', () => undefined);
    });
    portB = await listen((req, res) => {
      const url = req.url ?? '/';
      if (url.startsWith('/api/')) {
        res.writeHead(200, cors).end('{"ok":true}');
      } else if (url === '/frame-forger') {
        res.writeHead(200, { 'content-type': 'text/html' }).end(
          `<!doctype html><body><script>
            // a hostile page replays someone else's frame id on the sink it can reach
            try { window.BugseeFrame.postMessage(JSON.stringify({ b: 2, k: 'frame', f: 'aaaaaaaaaaaaaaaa', t: 'network', s: 0, ts: 1, mono: 1, o: 1, red: true, p: { timestamp: 1, data: { id: 'forged', type: 'complete' } } })); } catch (e) {}
          </script></body>`,
        );
      } else if (url === '/frame-outer') {
        res.writeHead(200, { 'content-type': 'text/html' }).end(frameBody('outer'));
      } else {
        res.writeHead(200, { 'content-type': 'text/html' }).end(frameBody('sib'));
      }
    });
  });
  afterAll(async () => {
    await browser.close();
  });

  const open = async (
    launchArg: string,
    rows: Row[],
  ): Promise<{ page: Page; context: BrowserContext }> => {
    const context = await browser.newContext();
    await context.exposeBinding('__sink', ({ frame }, raw: string) => {
      let msg: Row['msg'];
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      rows.push({ frameUrl: frame.url(), isMain: frame.parentFrame() === null, raw, msg });
    });
    await context.addInitScript(SINK_SHIM);
    await context.addInitScript(
      `${frameScript}\n;try{BugseeWebViewFrame.launch(${launchArg});}catch(e){}`,
    );
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${portA}/`);
    await page.waitForTimeout(1500);
    return { page, context };
  };
  const CAPTURE = `{capture:{transport:'android'}}`;

  it('captures same-origin, cross-origin and nested frames, each row attributed by the platform frame info, never the top frame', async () => {
    const rows: Row[] = [];
    const { context } = await open(CAPTURE, rows);
    const bySource = (needle: string): Row[] => rows.filter((r) => r.frameUrl.includes(needle));
    expect(rows.every((r) => !r.isMain)).toBe(true); // the top frame never captures (it fetches /api/top itself)
    expect(rows.some((r) => (r.msg.p.data.url ?? '').includes('/api/top'))).toBe(false);
    for (const [needle, kind] of [
      [`${portA}/frame-same`, 'same'],
      [`${portB}/frame-outer`, 'outer'],
      [`${portA}/frame-nested`, 'nested'],
    ] as const) {
      const mine = bySource(needle);
      const urls = mine.map((r) => r.msg.p.data.url ?? '');
      expect(mine.length, `${needle} sent no rows`).toBeGreaterThan(0);
      expect(
        urls.some((u) => u.includes(`/api/${kind}`)),
        `${needle} did not report its fetch`,
      ).toBe(true);
      expect(
        urls.some((u) => u.includes(`/api/${kind}-xhr`)),
        `${needle} did not report its XHR`,
      ).toBe(true);
      const stages = mine
        .filter((r) => (r.msg.p.data.url ?? '').includes(`/api/${kind}?`))
        .map((r) => r.msg.p.data.type);
      expect(stages).toContain('before');
      expect(stages).toContain('complete');
      for (const r of mine) {
        expect(r.msg).toMatchObject({ b: 2, k: 'frame', t: 'network' });
        expect(r.msg.f).toMatch(/^[0-9a-f]{16}$/);
        expect(r.raw).not.toContain('hunter2'); // the default sanitizer ran in the frame
        expect('n' in r.msg).toBe(false); // no nonce
      }
    }
    await context.close();
  });

  it('captures a real WebSocket in a frame: before, open, message and close rows under the frame id, as one admitted stream', async () => {
    const rows: Row[] = [];
    const { context } = await open(CAPTURE, rows);
    const ws = rows.filter(
      (r) =>
        r.frameUrl.includes(`${portA}/frame-same`) &&
        (r.msg.p.data as { mechanism?: string }).mechanism === 'ws',
    );
    const stages = ws.map((r) => r.msg.p.data.type);
    for (const stage of ['before', 'open', 'message', 'close']) {
      expect(stages, `no ${stage} row for the WebSocket`).toContain(stage);
    }
    expect(new Set(ws.map((r) => r.msg.p.data.id)).size).toBe(1); // one connection id
    expect(new Set(ws.map((r) => r.msg.f)).size).toBe(1);
    const seqs = ws.map((r) => r.msg.s);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    await context.close();
  });

  it('sibling frames of one origin mint different frame ids, and each frame counts its own sequence from 0', async () => {
    const rows: Row[] = [];
    const { context } = await open(CAPTURE, rows);
    const sib = rows.filter((r) => r.frameUrl.includes('/frame-sib'));
    const ids = [...new Set(sib.map((r) => r.msg.f))];
    expect(ids).toHaveLength(2);
    for (const id of ids) {
      const seqs = sib.filter((r) => r.msg.f === id).map((r) => r.msg.s);
      expect(seqs).toEqual(seqs.map((_, i) => i));
    }
    await context.close();
  });

  it('a replayed frame id arrives attributed (by the platform frame info the test models) to the forger own frame, while the victim frame keeps rows of its own id; native keys by (webView, origin, f)', async () => {
    const rows: Row[] = [];
    const { context } = await open(CAPTURE, rows);
    const forged = rows.filter((r) => r.msg.p.data.id === 'forged');
    expect(forged).toHaveLength(1);
    expect(forged[0]?.frameUrl).toContain(`${portB}/frame-forger`); // native keys by (webView, origin, f): the forger cannot reach a victim's key
    const victim = rows.filter((r) => r.frameUrl.includes('/frame-same'));
    expect(victim.length).toBeGreaterThan(0); // the SDK really captured the victim, under its own random id
    expect(victim.some((r) => r.msg.f === 'aaaaaaaaaaaaaaaa')).toBe(false);
    await context.close();
  });

  it('the top frame (the embedder) sees NO capture traffic on its message listener: rows go straight to native, never up the parent chain', async () => {
    const rows: Row[] = [];
    const { page, context } = await open(CAPTURE, rows);
    const tops = await page.evaluate(() => (window as unknown as { __tops: string[] }).__tops);
    expect(rows.length).toBeGreaterThan(0);
    // an intermediate frame (the parent of the nested one) sees nothing either
    const outer = page.frames().find((f) => f.url().includes('/frame-outer'));
    const outerTops = (await outer?.evaluate(
      () => (window as unknown as { __tops: string[] }).__tops,
    )) ?? ['missing'];
    for (const t of [...tops, ...outerTops]) {
      expect(t).not.toContain('"k":"frame"');
      expect(t).not.toContain('api/same');
      expect(t).not.toContain('api/outer');
    }
    await context.close();
  });

  it('without a `capture` option the frame script stays masking-only: no rows, masking still reaches the parent', async () => {
    const rows: Row[] = [];
    const { page, context } = await open('{}', rows);
    // (the forger page's own hand-made row is the only thing on the sink: the frame script sent none)
    expect(rows.filter((r) => r.msg.p.data.id !== 'forged')).toEqual([]);
    const tops = await page.evaluate(() => (window as unknown as { __tops: string[] }).__tops);
    expect(tops.some((t) => t.includes('__bugsee_secure_bubble'))).toBe(true);
    await context.close();
  });

  it('masking does not depend on capture: a capture start that throws (hostile carrier) leaves the secure rects posting to the parent', async () => {
    const rows: Row[] = [];
    const context = await browser.newContext();
    await context.exposeBinding('__sink', (_s, raw: string) =>
      rows.push({ frameUrl: '', isMain: false, raw, msg: JSON.parse(raw) }),
    );
    await context.addInitScript(SINK_SHIM);
    await context.addInitScript(
      `try { Object.defineProperty(window, '__BUGSEE__', { get() { throw new Error('hostile carrier'); }, set() { throw new Error('hostile carrier'); }, configurable: true }); } catch (e) {}`,
    );
    await context.addInitScript(
      `${frameScript}\n;window.__launchErrors = []; try{BugseeWebViewFrame.launch({capture:{transport:'android'}, onError: (e) => window.__launchErrors.push(String(e && e.message || e))});}catch(e){}`,
    );
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${portA}/`);
    await page.waitForTimeout(1500);
    const tops = await page.evaluate(() => (window as unknown as { __tops: string[] }).__tops);
    expect(tops.some((t) => t.includes('__bugsee_secure_bubble'))).toBe(true); // masking kept going
    // ... and is STILL alive after the capture failure: a new secure field makes it post a FRESH bubble (not the initial one)
    const bubbles = (): Promise<number> =>
      page.evaluate(
        () =>
          (window as unknown as { __tops: string[] }).__tops.filter((t) =>
            t.includes('__bugsee_secure_bubble'),
          ).length,
      );
    const before = await bubbles();
    await page
      .frames()
      .find((f) => f.url().includes('/frame-same'))
      ?.evaluate(() => {
        const input = document.createElement('input');
        input.type = 'password';
        input.style.cssText = 'display:block;width:120px;height:24px';
        document.body.appendChild(input);
      });
    await page.waitForTimeout(1000);
    expect(await bubbles()).toBeGreaterThan(before);
    const told = await page
      .frames()
      .find((f) => f.url().includes('/frame-same'))
      ?.evaluate(() => (window as unknown as { __launchErrors: string[] }).__launchErrors);
    expect(told?.some((m) => m.includes('hostile carrier'))).toBe(true); // capture really did throw, and was told
    expect(rows.filter((r) => r.msg.p.data.id !== 'forged')).toEqual([]); // and capture stayed off
    await context.close();
  });
});
