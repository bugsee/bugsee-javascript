// REAL-BROWSER e2e for the late transport of a top frame loaded BEFORE the SDK (#840): the SHIPPED full bundle injected into an already-loaded page
// with NO native sink, in headless Chromium, Firefox and WebKit. Native PULLS the held rows through `__bugsee_bridge.drain(controlNonce, maxChars)` and a
// MessagePort handed over with a one-time token is only a doorbell (the string "1", nothing else). Proves what the unit fakes cannot:
// - a drain returns the held hello (nonce-stamped) and takes what it returns out of the queue (the running SDK goes on adding rows); `sink()` is none, then port once adopted;
// - the doorbell rings once per empty to non-empty transition, at once if rows wait at adoption, and carries nothing but "1", also after the page
//   replaced `MessagePort.prototype.postMessage` (pinned at load);
// - a hijacking page listener registered first (stopImmediatePropagation) blocks the adoption, and the poll (drain) still gets every row;
// - a page that learned the token and posts its own port with a REAL `window.postMessage` is rejected (a real event has the page's origin and a
//   window source, native's has `""` and null), and its port hears nothing;
// - a row held longer than 4 s is dropped at drain, hello is exempt, and the drop is reported;
// - stop() then a relaunch with the bundle still in the page: a drain never mixes the stopped session's leftovers with the new hello.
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

const TOKEN = 'dG9rZW4tdG9rZW4tdG9rZW4';
const CAPTURE_NONCE = 'late-capture-nonce';
const CONTROL_NONCE = 'late-control-nonce';

interface Row {
  k: string;
  n?: string;
  t?: string;
  p?: unknown;
}
interface Drained {
  m: Row[];
  more: boolean;
}

/**
 * A row the running SDK may add on its own between two drains of the idle page: a sampled system trace (every second),
 * or the layout observer's one post of the page's secure areas shortly after launch (this page has none).
 */
const isBackgroundRow = (row: Row): boolean =>
  (row.k === 'entry' && row.t === 'traces.system') ||
  (row.k === 'secure' && Array.isArray(row.p) && row.p.length === 0);

describe.each(ENGINES)('WebView late port - real $name', (engine) => {
  let outDir = '';
  let full: Shipped;
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-late-'));
    full = await buildShipped(outDir);
    browser = await engine.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  /** A page with NO native interface; `before` runs first (a page script that ran before the SDK). */
  async function boot(before?: string): Promise<void> {
    page = await browser.newPage();
    await page.setContent('<!doctype html><html><body></body></html>');
    if (before) {
      await page.addScriptTag({ content: before });
    }
    await page.addScriptTag({ content: full.code });
    await page.evaluate(
      ([token, capture, control]) => {
        const w = window as unknown as Record<string, unknown> & {
          BugseeWebView: { launch(t: string, o: Record<string, unknown>): unknown };
        };
        w.__errs = [];
        w.__c = w.BugseeWebView.launch('app-token', {
          transport: 'android',
          controlNonce: control,
          captureNonce: capture,
          captureNetwork: false,
          latePortToken: token,
          onError: (e: unknown) => (w.__errs as unknown[]).push(e),
        });
      },
      [TOKEN, CAPTURE_NONCE, CONTROL_NONCE],
    );
  }

  /** `m` of the answer holds STRINGS (the exact `post` text); they are parsed here, and asserted to be strings first. */
  const drain = async (max = 262144): Promise<Drained> => {
    const answer = JSON.parse(
      await page.evaluate(
        ([s, m]) =>
          (
            window as unknown as {
              __bugsee_bridge: { drain(s: string, n: number): string };
            }
          ).__bugsee_bridge.drain(s as string, m as number),
        [CONTROL_NONCE, max] as const,
      ),
    ) as { m: unknown[]; more: boolean };
    for (const element of answer.m) {
      expect(typeof element).toBe('string');
    }
    return {
      m: (answer.m as string[]).map((row) => JSON.parse(row) as Row),
      more: answer.more,
    };
  };
  const sink = (): Promise<string> =>
    page.evaluate(() =>
      (window as unknown as { __bugsee_bridge: { sink(): string } }).__bugsee_bridge.sink(),
    );
  const event = (name: string): Promise<void> =>
    page.evaluate(
      (n) => (window as unknown as { __c: { event(x: string): void } }).__c.event(n),
      name,
    );

  /** Native's handshake as the platform delivers it: data = token, origin "", source null, one port. A synthetic event can carry that; a page's own postMessage cannot. */
  const nativeHandshake = (): Promise<void> =>
    page.evaluate((token) => {
      const w = window as unknown as Record<string, unknown>;
      const channel = new MessageChannel();
      w.__heard = [];
      channel.port2.onmessage = (e) => (w.__heard as unknown[]).push(e.data);
      w.__ch = channel;
      window.dispatchEvent(
        new MessageEvent('message', {
          data: token,
          origin: '',
          source: null,
          ports: [channel.port1],
        }),
      );
    }, TOKEN);
  const heard = async (): Promise<unknown[]> => {
    await page.waitForTimeout(150);
    return page.evaluate(() => (window as unknown as { __heard: unknown[] }).__heard);
  };

  it('late attach: sink is none, a drain returns the nonce-stamped hello and takes what it returns out of the queue', async () => {
    await boot();
    expect(await sink()).toBe('none');
    const first = await drain();
    expect(first.m[0]?.k).toBe('hello');
    expect(first.m[0]?.n).toBe(CAPTURE_NONCE);
    expect(first.more).toBe(false);
    // At once: a row left behind is still there (a later post of the secure areas would replace a leftover one).
    const atOnce = await drain();
    await page.waitForTimeout(1200); // past a sampling tick: the queue is NOT empty, as on a slow machine
    const later = await drain();
    expect([atOnce.more, later.more]).toEqual([false, false]);
    const after = [...atOnce.m, ...later.m];
    expect(after.filter((row) => !isBackgroundRow(row))).toEqual([]); // no hello, nor any other launch row
    const rows = [...first.m, ...after].map((row) => JSON.stringify(row));
    expect(new Set(rows).size).toBe(rows.length); // nothing was handed over twice
    await page.close();
  });

  it('the doorbell: adopted once, rings at once for the waiting hello, once per empty to non-empty, only "1", even after the page replaced postMessage', async () => {
    await boot();
    await page.evaluate(() => {
      // the page replaces the prototype method AFTER the bundle loaded: the pinned one is what rings
      (MessagePort.prototype as unknown as { postMessage: unknown }).postMessage = () => {
        throw new Error('page replaced postMessage');
      };
    });
    await nativeHandshake();
    expect(await sink()).toBe('port');
    expect(await heard()).toEqual(['1']);
    await event('a');
    await event('b');
    expect(await heard()).toEqual(['1']); // the queue was not empty
    await drain();
    await event('c');
    expect(await heard()).toEqual(['1', '1']); // emptied by the pull, then held again
    await page.close();
  });

  it('a hijacking listener registered first blocks the handshake: the poll still gets the rows, and nothing was handed to the page port', async () => {
    await boot(`
      window.__stolen = [];
      window.__hijackPort = new MessageChannel();
      window.__hijackHeard = [];
      window.__hijackPort.port2.onmessage = function (e) { window.__hijackHeard.push(e.data); };
      window.addEventListener('message', function (e) {
        if (typeof e.data === 'string') { window.__stolen.push(e.data); e.stopImmediatePropagation(); }
      }, true);
    `);
    await nativeHandshake();
    expect(await sink()).toBe('none'); // never adopted
    await event('x');
    const out = await drain();
    expect(out.m.map((m) => m.k)).toContain('hello');
    expect(JSON.stringify(out.m)).toContain('"x"');
    const stolen = await page.evaluate(
      () => (window as unknown as { __stolen: string[] }).__stolen,
    );
    expect(stolen).toEqual([TOKEN]); // the page saw the token (that is the threat)...
    expect(
      await page.evaluate(() => (window as unknown as { __hijackHeard: unknown[] }).__hijackHeard),
    ).toEqual([]); // ...and heard nothing
    await page.close();
  });

  it('a page that learned the token and posts its own port with a REAL postMessage is rejected, and its port hears nothing', async () => {
    await boot();
    await page.evaluate((token) => {
      const w = window as unknown as Record<string, unknown>;
      const channel = new MessageChannel();
      w.__forgedHeard = [];
      channel.port2.onmessage = (e) => (w.__forgedHeard as unknown[]).push(e.data);
      window.postMessage(token, '*', [channel.port1]);
    }, TOKEN);
    await page.waitForTimeout(200);
    expect(await sink()).toBe('none');
    const errs = await page.evaluate(
      () => (window as unknown as { __errs: Array<{ kind?: string }> }).__errs,
    );
    expect(errs.some((e) => e && e.kind === 'late_port_rejected')).toBe(true);
    expect(
      await page.evaluate(() => (window as unknown as { __forgedHeard: unknown[] }).__forgedHeard),
    ).toEqual([]);
    // native's genuine handshake still works afterwards (the listener kept listening)
    await nativeHandshake();
    expect(await sink()).toBe('port');
    await page.close();
  });

  it('a page script that calls drain without the controlNonce (or with the latePortToken) gets null and the rows stay', async () => {
    await boot();
    await event('kept');
    const attempts = await page.evaluate(
      ([token]) => {
        const b = (window as unknown as { __bugsee_bridge: { drain(...a: unknown[]): unknown } })
          .__bugsee_bridge;
        return [b.drain(), b.drain(token), b.drain('nope', 1e6), b.drain(7)];
      },
      [TOKEN] as const,
    );
    expect(attempts).toEqual([null, null, null, null]);
    const out = await drain();
    expect(out.m[0]?.k).toBe('hello');
    expect(JSON.stringify(out.m)).toContain('kept');
    await page.close();
  });

  it('a row held longer than 4 s is dropped at drain and reported; hello is exempt', async () => {
    await boot();
    await event('old');
    await page.waitForTimeout(4300);
    const out = await drain();
    expect(out.m[0]?.k).toBe('hello');
    expect(JSON.stringify(out.m)).not.toContain('"old"');
    const errs = await page.evaluate(
      () => (window as unknown as { __errs: Array<{ kind?: string; count?: number }> }).__errs,
    );
    expect(errs.some((e) => e && e.kind === 'stale_rows_dropped' && (e.count ?? 0) >= 1)).toBe(
      true,
    );
    await page.close();
  }, 30_000);

  it('stop then a relaunch with the bundle in the page: a drain never mixes the stopped session with the new hello', async () => {
    await boot();
    await page.evaluate(() =>
      (window as unknown as { __c: { stop(): Promise<boolean> } }).__c.stop(),
    );
    await page.evaluate(
      ([token, capture, control]) => {
        const w = window as unknown as Record<string, unknown> & {
          BugseeWebView: { launch(t: string, o: Record<string, unknown>): unknown };
        };
        w.__c = w.BugseeWebView.launch('app-token', {
          transport: 'android',
          controlNonce: control,
          captureNonce: capture,
          captureNetwork: false,
          latePortToken: token,
        });
      },
      [TOKEN, CAPTURE_NONCE, CONTROL_NONCE],
    );
    const first = await drain();
    expect(first.m.map((m) => m.k)).toEqual(['hello', 'bye']);
    expect(first.more).toBe(true);
    const second = await drain();
    expect(second.m[0]?.k).toBe('hello');
    expect(second.m.map((m) => m.k)).not.toContain('bye');
    await page.close();
  });
});
