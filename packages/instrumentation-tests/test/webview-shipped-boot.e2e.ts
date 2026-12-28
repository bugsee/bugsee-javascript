// @vitest-environment node
//
// The SHIPPED WebView IIFE, booted: the guard that makes the lean build safe.
//
// The injectable bundle swaps shared-core modules it never reaches for throwing stubs (packages/webview/build/lean-core-plugin.ts).
// Nothing in the type system proves the WebView never takes those paths, and the conformance harness runs the SOURCE, not the
// artifact. This test evaluates the artifact `pnpm build` ships (tsup, into a temp dir) in a real DOM, the way native does
// (`BugseeBridge.post` on the page, `BugseeWebView.launch(token, {transport, controlNonce, captureNonce})`), and drives a full
// session: handshake, capture, an incident, masking, every control command, teardown. A stub that is reached fails loud with
// a distinctive error; this asserts none was, through `onError`, and that every message is schema-valid.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import schema from '../../webview/bridge-protocol.schema.json';
import { scanFloor } from '../../webview/build/scan-floor';
import {
  buildShipped,
  emulateFloor,
  FRAME_MASK_NAME,
  FRAME_NAME,
  type Shipped,
} from './webview-shipped';

const CONTROL_NONCE = 'boot-control-nonce';
const CAPTURE_NONCE = 'boot-capture-nonce';
const STUB_MARKER = 'is not part of the injectable bundle';
const validate = new Ajv({ allErrors: true }).compile(schema);

type Msg = Record<string, unknown> & { k: string };
interface BootedWindow {
  BugseeBridge: { post(raw: string): void };
  __bugsee_bridge?: { control(raw: string): void; snapshot(): string | null };
  BugseeWebView: {
    launch(
      token: string,
      options: Record<string, unknown>,
    ): { logException(error: Error): Promise<unknown>; stop(): Promise<boolean> };
  };
  eval(code: string): unknown;
  dispatchEvent(event: Event): boolean;
  document: Document;
  console: Console;
}

let outDir = '';
let shipped: Shipped;
let frame: Shipped;
let mask: Shipped;
beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'bugsee-webview-boot-'));
  shipped = await buildShipped(outDir);
  frame = await buildShipped(outDir, FRAME_NAME);
  mask = await buildShipped(outDir, FRAME_MASK_NAME);
}, 120_000);
afterAll(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

function boot(floor = false): {
  win: BootedWindow;
  raw: string[];
  errors: unknown[];
  messages: () => Msg[];
  control: (msg: Record<string, unknown>) => void;
  launch: (extra?: Record<string, unknown>) => ReturnType<BootedWindow['BugseeWebView']['launch']>;
  close: () => void;
} {
  const dom = new JSDOM('<!doctype html><body></body>', {
    runScripts: 'outside-only',
    url: 'https://example.test/',
    virtualConsole: new VirtualConsole(), // the page's own console output is not echoed (a test may log 20,000 lines)
  });
  const win = dom.window as unknown as BootedWindow;
  const raw: string[] = [];
  const errors: unknown[] = [];
  win.BugseeBridge = { post: (s) => raw.push(s) };
  // The floor realm: a script reaching for a builtin newer than the engine floor fails here, as it would there.
  if (floor) expect(emulateFloor(win)).toContain('Object.hasOwn');
  win.eval(shipped.code);
  return {
    win,
    raw,
    errors,
    messages: () => raw.map((s) => JSON.parse(s) as Msg),
    control: (msg) =>
      win.__bugsee_bridge?.control(
        JSON.stringify({ b: 1, k: 'control', tok: CONTROL_NONCE, ...msg }),
      ),
    launch: (extra = {}) =>
      win.BugseeWebView.launch('app-token', {
        transport: 'android',
        controlNonce: CONTROL_NONCE,
        captureNonce: CAPTURE_NONCE,
        captureNetwork: false,
        onError: (e: unknown) => errors.push(e),
        ...extra,
      }),
    close: () => dom.window.close(),
  };
}

describe.each([
  ['on this engine', false],
  ['in a realm without the builtins newer than the engine floor', true],
])('the shipped WebView IIFE, booted in a real DOM, %s', (_label, floor) => {
  it('runs a full session without ever reaching a lean stub, and every message is schema-valid', async () => {
    const b = boot(floor);
    const client = b.launch();
    const hello = b.messages().find((m) => m.k === 'hello');
    expect(hello?.caps).toContain('obscuring');

    b.win.console.log('shipped-boot-log');
    expect(b.raw.some((s) => s.includes('shipped-boot-log'))).toBe(true);

    // masking: a secure field is found and pulled
    const input = b.win.document.createElement('input');
    input.type = 'password';
    b.win.document.body.appendChild(input);
    expect(JSON.parse(b.win.__bugsee_bridge?.snapshot() ?? '[]')).toHaveLength(1);

    // an incident crosses (crash entry); the report trigger is gated on by native's reply
    b.control({ command: 'snapshot' });
    await client.logException(new Error('shipped-boot-incident'));
    expect(b.raw.some((s) => s.includes('shipped-boot-incident'))).toBe(true);

    // every control command
    b.control({ command: 'pause' });
    b.control({ command: 'resume' });
    b.control({ command: 'flush' });
    b.control({ config: { reportTrigger: true }, session: 'native-session' });
    await client.logException(new Error('shipped-boot-triggered'));
    expect(b.messages().some((m) => m.k === 'report')).toBe(true);

    await client.stop();
    expect(b.messages().at(-1)).toEqual({ b: 2, k: 'bye', n: CAPTURE_NONCE });

    for (const message of b.messages()) {
      expect(validate(message), JSON.stringify([message, validate.errors])).toBe(true);
    }
    expect(
      b.errors.filter((e) => String((e as Error)?.message ?? e).includes(STUB_MARKER)),
      'the shipped bundle reached a lean stub: a module that is not part of it is needed after all',
    ).toEqual([]);
    // a clean session tells nothing at all (a stub error re-wrapped under another message would show here)
    expect(b.errors.map((e) => String((e as Error)?.message ?? e))).toEqual([]);
    b.close();
  });

  // #749: the WebView has no report-assembly long task to pace. A report crosses to native as ONE small message and the captured
  // data was streamed as it happened (the zip assembler, whose sliced read the scheduler's `yield` paces on every other runtime, is a
  // lean stub here and this file asserts it is never reached). So what a report posts is independent of how much was captured: a
  // regression that re-sent the captured window, or assembled it, at report time would grow with the volume and fail here.
  it('a launch that THROWS after the bridge was published leaves snapshot() === null (native masks the whole view), never "[]" ("nothing to mask")', () => {
    const b = boot(floor);
    // The page breaks `crypto` (the SDK mints its ids from it) AFTER the bundle evaluated: the launch dies half way, the binding already published.
    Object.defineProperty(b.win, 'crypto', {
      configurable: true,
      get() {
        throw new Error('crypto is gone');
      },
    });
    expect(() => b.launch()).toThrow('crypto is gone');
    expect(b.win.__bugsee_bridge?.snapshot()).toBeNull();
    expect(() => b.control({ command: 'snapshot' })).not.toThrow();
    b.close();
    const healthy = boot(floor);
    const client = healthy.launch();
    expect(healthy.win.__bugsee_bridge?.snapshot()).toBe('[]'); // a launch that finished and has nothing sensitive to mask
    void client.stop();
    healthy.close();
  });

  it('a report posts a small message, however much was captured before it (nothing to assemble, nothing to pace)', async () => {
    const reportBytes = async (captured: number): Promise<number> => {
      const b = boot(floor);
      const client = b.launch();
      b.control({ config: { reportTrigger: true }, session: 'native-session' });
      for (let i = 0; i < captured; i += 1) {
        b.win.console.log(`webview-pace-line ${i} ${'x'.repeat(90)} user=alice@example.com`);
      }
      const before = b.raw.reduce((sum, m) => sum + m.length, 0);
      const count = b.raw.length;
      await client.logException(new Error('webview-report-size'));
      const posted = b.raw.slice(count);
      expect(posted.some((m) => m.includes('webview-report-size'))).toBe(true);
      expect(b.raw.slice(count).some((m) => m.includes('webview-pace-line'))).toBe(false); // the captured window is not re-sent
      // The crash entry and the report: nothing per captured line. A `secure` message may land among them (the page's `load` composes
      // once more; an empty repeat waits 250 ms, #911), so it is not counted.
      expect(posted.filter((m) => !m.includes('"k":"secure"'))).toHaveLength(2);
      expect(posted.filter((m) => m.includes('"k":"secure"')).length).toBeLessThanOrEqual(1);
      const delta = b.raw.reduce((sum, m) => sum + m.length, 0) - before;
      expect(b.errors.map((e) => String((e as Error)?.message ?? e))).toEqual([]); // and no lean stub was reached
      await client.stop();
      b.close();
      return delta;
    };
    const small = await reportBytes(10);
    const large = await reportBytes(20_000);
    expect(small).toBeGreaterThan(0);
    // The same report: its size does not follow the 2,000x larger capture (20,000 lines are ~2.2 MB; the stack text and ids of the
    // report differ by a few KB at most).
    expect(large).toBeLessThan(small + 16 * 1024);
    expect(large).toBeLessThan(64 * 1024);
  });

  it('detects window errors and unhandled rejections, captures network, and ends on the control stop, never reaching a lean stub', async () => {
    const b = boot(floor);
    const win = b.win as unknown as {
      dispatchEvent(e: Event): boolean;
      ErrorEvent: typeof ErrorEvent;
      Event: typeof Event;
      fetch?: unknown;
    };
    win.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Map(),
      clone() {
        return this;
      },
      text: async () => '',
    });
    b.launch({ captureNetwork: true });
    win.dispatchEvent(
      new win.ErrorEvent('error', {
        message: 'boot-window-error',
        error: new Error('boot-window-error'),
      }),
    );
    const rejection = new win.Event('unhandledrejection') as Event & {
      reason?: unknown;
      promise?: unknown;
    };
    rejection.reason = new Error('boot-rejection');
    rejection.promise = Promise.resolve();
    win.dispatchEvent(rejection);
    await (win.fetch as (u: string) => Promise<unknown>)('https://example.test/x');
    b.control({ command: 'flush' });
    b.control({ command: 'stop' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(b.raw.some((s) => /example\.test\/x/.test(s))).toBe(true); // the network capture saw the request
    expect(b.raw.some((s) => s.includes('boot-window-error'))).toBe(true);
    expect(b.raw.some((s) => s.includes('boot-rejection'))).toBe(true);
    expect(b.messages().at(-1)).toEqual({ b: 2, k: 'bye', n: CAPTURE_NONCE });
    for (const message of b.messages()) {
      expect(validate(message), JSON.stringify([message, validate.errors])).toBe(true);
    }
    expect(
      b.errors.filter((e) => String((e as Error)?.message ?? e).includes(STUB_MARKER)),
    ).toEqual([]);
    b.close();
  });

  it('does not carry the modules it stubs or their weight (fflate, the zip assemblers, the disk-pressure backend)', () => {
    expect(shipped.inputs.length).toBeGreaterThan(50);
    const carried = (needle: string): string[] => shipped.inputs.filter((f) => f.includes(needle));
    for (const gone of [
      'fflate',
      'core/src/bundle-assembler',
      'core/src/bundle-writer',
      'core/src/disk-pressure-backend',
    ]) {
      expect(carried(gone), `${gone} is carried`).toEqual([]);
    }
  });
});

describe.each(
  [
    { variant: 'with capture', script: () => frame },
    { variant: 'masking only', script: () => mask },
  ].flatMap((variant) => [
    { ...variant, label: 'on this engine', floor: false },
    {
      ...variant,
      label: 'in a realm without the builtins newer than the engine floor',
      floor: true,
    },
  ]),
)('the shipped SUB-FRAME script ($variant), booted in a real sub-frame, $label', ({
  script,
  floor,
}) => {
  it('masks the frame and composes its rects into the top frame secure message, without any SDK in the frame', async () => {
    const top = boot(floor);
    top.launch();
    const iframe = top.win.document.createElement('iframe');
    top.win.document.body.appendChild(iframe);
    // jsdom lays nothing out (a 0 x 0 box) and the top composer clips a child's areas to its frame box (#793): give the frame a real one.
    iframe.getBoundingClientRect = () =>
      ({ top: 0, left: 0, bottom: 300, right: 300, width: 300, height: 300 }) as DOMRect;
    // ... with the matching untransformed layout size (jsdom answers 0, which a 300px rect would read as a scale: #792)
    Object.defineProperty(iframe, 'offsetWidth', { value: 300 });
    Object.defineProperty(iframe, 'offsetHeight', { value: 300 });
    const sub = (iframe as HTMLIFrameElement).contentWindow as unknown as BootedWindow & {
      BugseeWebViewFrame: {
        launch(options?: Record<string, unknown>): { active: boolean; stop(): void };
      };
    };
    // jsdom's postMessage delivers no `source`, which is what a top frame composes by: deliver it the way a browser does.
    (top.win as unknown as { postMessage: (data: unknown) => void }).postMessage = (data) => {
      top.win.dispatchEvent(
        new (top.win as unknown as { MessageEvent: typeof MessageEvent }).MessageEvent('message', {
          data,
          source: sub as unknown as MessageEventSource,
        }),
      );
    };
    if (floor) expect(emulateFloor(sub)).toContain('Object.hasOwn');
    sub.eval(script().code);
    const input = sub.document.createElement('input');
    input.type = 'password';
    // a real box too: a zero-size area in the frame is clipped away by the top composer (#793)
    input.getBoundingClientRect = () =>
      ({ top: 10, left: 10, bottom: 40, right: 110, width: 100, height: 30 }) as DOMRect;
    sub.document.body.appendChild(input);
    const errors: unknown[] = [];
    const handle = sub.BugseeWebViewFrame.launch({ onError: (e: unknown) => errors.push(e) });
    expect(handle.active).toBe(true);
    expect(JSON.parse(top.win.__bugsee_bridge?.snapshot() ?? '[]')).toHaveLength(1);
    // the sub-frame owns no session: it opened no handshake and exposes no bridge of its own
    expect(top.messages().filter((m) => m.k === 'hello')).toHaveLength(1);
    expect(sub.__bugsee_bridge).toBeUndefined();
    expect(errors).toEqual([]);
    handle.stop();
    for (const message of top.messages()) {
      expect(validate(message), JSON.stringify([message, validate.errors])).toBe(true);
    }
    top.close();
  });

  it('is inert if a host injects it into the top frame by mistake (the full bundle masks there)', () => {
    const top = boot();
    const topWin = top.win as unknown as BootedWindow & {
      BugseeWebViewFrame?: unknown;
    };
    topWin.eval(script().code);
    const api = (topWin as unknown as { BugseeWebViewFrame: { launch(): { active: boolean } } })
      .BugseeWebViewFrame;
    expect(api.launch().active).toBe(false);
    top.close();
  });
});

describe('the shipped SUB-FRAME script with capture', () => {
  it('is a fraction of the full bundle and carries none of the client, bridge or control', () => {
    expect(frame.externalImports).toEqual([]);
    // Budget guard. Loosened from 1/20 to 1/15 of the full bundle (2026-12-25, #773, measured: 16,446 B / 294,737 B = 1/17.9; 1/20 needed
    // a sub-frame script under 14,736 B). The absolute limit is in webview-bundle.e2e.ts (FRAME_RAW_BUDGET). Not to be loosened past 1/15 without the owner.
    // Loosened again from 1/15 to 1/13 (2026-12-26, #803 item 3, owner decision: no strict size cap; minification stays on): 21,718 B / 300,403 B = 1/13.8.
    // Budget guard. 1/15 of the full bundle until #828 (sub-frame network capture), then 1/4 on purpose (owner-approved growth, measured 63,107 B / 297,415 B = 1/4.7).
    // The absolute limit is in webview-bundle.e2e.ts (FRAME_RAW_BUDGET).
    // 1/3 (2026-12-26, #831/#834): Resource Timing source in the frame script; measured 79,208 / 313,899 = 1/3.96; owner decision: no strict size cap, minification stays on; not past 1/3 without the owner.
    expect(frame.bytes * 3).toBeLessThan(shipped.bytes);
    const carried = (needle: string): string[] => frame.inputs.filter((f) => f.includes(needle));
    for (const gone of [
      'core/src/client',
      'browser/src',
      'webview/src/launch.ts',
      'webview/src/host-bridge',
      'webview/src/obscuring-channel',
    ]) {
      expect(carried(gone), `${gone} is carried by the sub-frame script`).toEqual([]);
    }
    expect(carried('webview/src/obscuring-composer')).toHaveLength(1); // the masking code is the same code
    // network capture IS carried now (#828), through the same providers as the top frame
    expect(carried('capture/src/network-provider')).toHaveLength(1);
    expect(carried('webview/src/frame-capture')).toHaveLength(1);
    expect(carried('webview/src/frame-sink')).toHaveLength(1);
  });

  it('is never given a secret and never speaks to the top-frame bridge: no BugseeBridge, no nonce, no control channel', () => {
    for (const forbidden of [
      'BugseeBridge',
      '__bugsee_bridge',
      'captureNonce',
      'controlNonce',
      '"hello"',
    ]) {
      for (const code of [frame.code, mask.code]) {
        expect(code.includes(forbidden), `a sub-frame script contains ${forbidden}`).toBe(false);
      }
    }
    // the sink it DOES speak to
    expect(frame.code.includes('BugseeFrame')).toBe(true);
  });
});

describe('the shipped scripts and the engine floor (Chromium 91, WebKit 15.0)', () => {
  it.each([
    ['the full bundle', () => shipped.code],
    ['the sub-frame script', () => frame.code],
    ['the masking-only sub-frame script', () => mask.code],
  ])('%s holds no syntax or builtin beyond the floor: no lookbehind, no static block, no unguarded post-floor builtin', (_name, code) => {
    expect(scanFloor(code())).toEqual([]);
  });

  it('would notice one: the scan reports a lookbehind and an unguarded Object.hasOwn if either is appended', () => {
    const found = scanFloor(`${shipped.code};var r=/(?<=a)b/;var h=Object.hasOwn;`);
    expect(found.map((f) => f.kind).sort()).toEqual(['builtin', 'lookbehind']);
  });
});
