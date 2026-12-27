// @vitest-environment jsdom
//
// WebView bridge protocol CONFORMANCE harness (slice 7).
//
// THIS HARNESS IS THE REFERENCE SPEC handed to the native (Android) team: it boots the REAL @bugsee/webview SDK
// against a MOCK NATIVE RECEIVER + a real DOM (jsdom), drives a full session (handshake -> capture -> obscuring
// -> control commands -> teardown), and asserts (a) every JS->native message validates against the machine-
// checkable JSON Schema (`packages/webview/bridge-protocol.schema.json`), and (b) the exact semantic round-trips
// native must implement. The schema + this scenario together define the wire contract the native receiver
// consumes; if this is green, a conforming native receiver can be written against the same schema.
// First, before the SDK: the SDK reads a frame's `contentWindow` through the platform getter (#907), and this jsdom
// harness stands a sub-frame's window in as the element's own property.
import '../../webview/src/frame-stand-ins.test-helper';
import {
  type Bugsee,
  encode,
  frameMessage,
  launchWithSeams as launch,
  PROTOCOL_VERSION,
} from '@bugsee/webview';
import { Ajv } from 'ajv';
import { afterEach, describe, expect, it } from 'vitest';
// The machine-checkable JSON Schema (the cross-language artifact handed to the native team). Imported directly so
// the harness validates against the SAME file shipped in the @bugsee/webview package — they cannot drift.
import schema from '../../webview/bridge-protocol.schema.json';

/** The two secrets native mints and injects. */
const CONTROL_NONCE = 'conformance-control-nonce';
const CAPTURE_NONCE = 'conformance-capture-nonce';

// Compiled once: validates any JS<->native message against the protocol schema.
const validateMessage = new Ajv({ allErrors: true }).compile(schema);

// --- the mock native receiver --------------------------------------------------------------------------------
// Mirrors the Android side: `window.BugseeBridge.post(json)` collects each JS->native crossing; native drives JS
// via `__bugsee_bridge.control(json)`. Every received message is validated against the schema on demand.
type AnyMessage = Record<string, unknown> & { k: string };
interface BridgeHost {
  BugseeBridge: { post(raw: string): void };
  __bugsee_bridge?: { control(raw: string): void; snapshot(): string };
}
function createReceiver() {
  const raw: string[] = [];
  const host: BridgeHost = { BugseeBridge: { post: (s) => raw.push(s) } };
  const messages = (): AnyMessage[] => raw.map((s) => JSON.parse(s) as AnyMessage);
  return {
    host,
    messages,
    byKind: (k: string): AnyMessage[] => messages().filter((m) => m.k === k),
    entries: (t: string): AnyMessage[] =>
      messages().filter((m) => m.k === 'entry' && (m as { t?: string }).t === t),
    /** Validate EVERY collected message against the protocol schema (the core conformance assertion). */
    assertAllConform(): void {
      for (const m of messages()) {
        const ok = validateMessage(m);
        if (!ok) {
          throw new Error(
            `protocol VIOLATION: ${JSON.stringify(m)}\n${JSON.stringify(validateMessage.errors, null, 2)}`,
          );
        }
        // native DROPS anything without the capture nonce, so an unstamped message is not merely
        // off-contract — it is capture that silently never arrives. Schema-valid is not sufficient here,
        // because the field is optional on the wire (a host that mints no nonce still conforms).
        const stamped = (m as { n?: unknown }).n;
        if (stamped !== CAPTURE_NONCE) {
          throw new Error(`UNSTAMPED message — native would drop this: ${JSON.stringify(m)}`);
        }
      }
    },
    /** native -> JS control. The control message itself is schema-checked (it is part of the contract). */
    sendControl(msg: Record<string, unknown>): void {
      // Native stamps every control message with the secret it minted and injected. The SDK
      // requires it from the FIRST message — there is no open period — so a harness that omitted it was
      // exercising a channel real native never speaks on.
      const control = { b: 1, k: 'control', tok: CONTROL_NONCE, ...msg };
      expect(validateMessage(control)).toBe(true); // native must also speak valid control
      host.__bugsee_bridge?.control(JSON.stringify(control));
    },
  };
}

// --- booting the real SDK against the receiver + jsdom DOM ----------------------------------------------------
const tickers: Array<() => void> = [];
function boot(options: Parameters<typeof launch>[1] = {}): {
  client: Bugsee;
  rx: ReturnType<typeof createReceiver>;
} {
  const rx = createReceiver();
  tickers.length = 0;
  const client = launch('app-token', {
    global: rx.host,
    // Boot the way native actually boots the SDK: both secrets arrive through the injected
    // bootstrap. Without them the harness exercised an unstamped wire that production never emits — and
    // since native now DROPS unstamped messages, a green harness would have meant nothing about the bytes
    // a real receiver sees.
    transport: 'android' as const,
    controlNonce: CONTROL_NONCE,
    captureNonce: CAPTURE_NONCE,
    carrier: {}, // fresh per-WebView carrier so the singleton + shared interceptors are isolated per test
    captureNetwork: false, // don't patch jsdom's fetch/XHR; network capture is covered by unit tests
    // a deterministic system-traces sampler + a captured scheduler so a tick produces a traces.system entry
    systemMetricsSampler: () => [{ name: 'wv_mem', value: 42 }],
    scheduler: {
      setInterval: (cb) => {
        tickers.push(cb as () => void);
        return 0 as unknown as ReturnType<NonNullable<typeof options.scheduler>['setInterval']>;
      },
      clearInterval: () => {},
    },
    ...options,
  });
  return { client, rx };
}
const tickScheduler = (): void => {
  for (const t of tickers) t();
};

const clients: Bugsee[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.stop()));
  document.body.innerHTML = '';
});
const track = (b: ReturnType<typeof boot>): ReturnType<typeof boot> => {
  clients.push(b.client);
  return b;
};

describe('WebView bridge protocol conformance (the native-team reference spec)', () => {
  it('opens with a schema-valid hello declaring sdk + caps (incl. obscuring) + a session', () => {
    const { rx } = track(boot());
    const hello = rx.messages()[0];
    expect(hello?.k).toBe('hello');
    expect(validateMessage(hello)).toBe(true);
    expect(hello).toMatchObject({ b: PROTOCOL_VERSION, sdk: expect.any(String) });
    // jsdom provides a real top-frame DOM, so obscuring is declared alongside the capture caps.
    expect(hello?.caps).toEqual(
      expect.arrayContaining([
        'log',
        'network',
        'traces.system',
        'events.system',
        'events.user',
        'input',
        'breadcrumbs',
        'crash',
        'obscuring',
      ]),
    );
    rx.assertAllConform();
  });

  it('accepts the native control reply — applies the session + the reportTrigger config', async () => {
    const { client, rx } = track(boot());
    // Native replies to the handshake with its session + config. Off by default -> an incident does NOT trigger.
    rx.sendControl({ accept: 1, session: 'native-9', config: { reportTrigger: false } });
    await client.logException(new Error('before-toggle'));
    expect(rx.byKind('report')).toHaveLength(0); // gate off -> crash entry only, no report trigger
    // Native flips the gate on; the next incident ALSO emits a report trigger.
    rx.sendControl({ config: { reportTrigger: true } });
    await client.logException(new Error('after-toggle'));
    expect(rx.byKind('report')).toHaveLength(1);
    rx.assertAllConform();
  });

  it('streams each capture FileType as a schema-valid entry (log / traces.system / events.system / input)', () => {
    const { rx } = track(boot());
    console.log('conformance-log-marker');
    // The system-traces provider emits an initial snapshot at start AND on each scheduler tick — assert the tick
    // path specifically by proving the traces.system count STRICTLY INCREASES across a tick (an initial-snapshot-
    // only path would not grow).
    const beforeTick = rx.entries('traces.system').length;
    tickScheduler();
    expect(rx.entries('traces.system').length).toBeGreaterThan(beforeTick);
    // A real DOM interaction -> an `input` entry. Re-pointed from `events.user`: what this assertion is
    // for is that a genuine DOM press survives the whole SDK->bridge path and validates against the
    // shipped schema. It must do so on the dedicated input stream — `events.user` is the embedded app's
    // own `client.event()` data, and a schema-valid record on the wrong stream is still the wrong stream.
    const button = document.createElement('button');
    button.textContent = 'Buy';
    document.body.appendChild(button);
    // jsdom has no PointerEvent constructor; a MouseEvent typed `pointerdown` carries the coordinates and
    // button, and the pointer-specific fields are attached explicitly.
    const press = new window.MouseEvent('pointerdown', {
      bubbles: true,
      clientX: 3,
      clientY: 4,
      button: 0,
    });
    for (const [k, value] of Object.entries({ pointerId: 1, pointerType: 'touch', pressure: 1 })) {
      Object.defineProperty(press, k, { value });
    }
    button.dispatchEvent(press);

    expect(
      rx.entries('log').some((e) => JSON.stringify(e.p).includes('conformance-log-marker')),
    ).toBe(true);
    expect(rx.entries('traces.system').some((e) => JSON.stringify(e.p).includes('wv_mem'))).toBe(
      true,
    );
    expect(
      rx.entries('events.system').some((e) => JSON.stringify(e.p).includes('process_started')),
    ).toBe(true);
    const pressed = rx.entries('input');
    expect(pressed).toHaveLength(1);
    expect(pressed[0]?.p).toMatchObject({
      data: { type: 'begin', x: 3, y: 4, tool: 1, view_tag: 'button', target: { text: 'Buy' } },
    });
    // ...and the app's own event stream stayed empty: nothing SDK-captured leaked into it.
    expect(rx.entries('events.user')).toStrictEqual([]);
    rx.assertAllConform();
  });

  // The OTHER half of the DOM interaction split, and the reason the native receivers may stop looking for
  // semantic `input` records: `change`/`submit`/`focus` are state-change signals, not device presses, and
  // are not members of Android's `InputEventStage`. They arrive as `breadcrumbs` entries in
  // `BreadcrumbInputGesture`'s shape — `ui.<signal>`, type `user`, level `info`, `view.*` data.
  it('streams change / submit / focus as schema-valid ui.* breadcrumb entries, never as input', () => {
    const { rx } = track(boot());
    const field = document.createElement('input');
    field.type = 'number';
    field.id = 'qty';
    field.className = 'field';
    document.body.appendChild(field);
    field.dispatchEvent(new window.Event('focusin', { bubbles: true }));
    field.dispatchEvent(new window.Event('change', { bubbles: true }));

    const crumbs = rx.entries('breadcrumbs');
    expect(crumbs.map((e) => (e.p as { data: { category: string } }).data.category)).toStrictEqual([
      'ui.focus',
      'ui.change',
    ]);
    expect(crumbs[0]?.p).toMatchObject({
      data: {
        type: 'user', // user-ORIGINATED (Android's literal), NOT the `*.user` stream
        category: 'ui.focus',
        level: 'info',
        data: { 'view.id': 'qty', 'view.class': 'field', 'view.tag': 'input' },
      },
    });
    // Not device input, and not the app's own event stream.
    expect(rx.entries('input')).toStrictEqual([]);
    expect(rx.entries('events.user')).toStrictEqual([]);
    rx.assertAllConform();
  });

  it('withholds the ui.* breadcrumb for a sensitive field (the secure-field exclusion)', () => {
    const { rx } = track(boot());
    const secret = document.createElement('input');
    secret.type = 'password';
    secret.id = 'login-pw';
    document.body.appendChild(secret);
    secret.dispatchEvent(new window.Event('focusin', { bubbles: true }));
    expect(rx.entries('breadcrumbs')).toStrictEqual([]);
    expect(JSON.stringify(rx.messages())).not.toContain('login-pw');
  });

  it('streams an incident as a crash entry (always) + a report trigger when gated on', async () => {
    const { client, rx } = track(boot({ reportTrigger: true }));
    await client.logException(new Error('conformance-boom'));
    const crash = rx.entries('crash').find((e) => JSON.stringify(e.p).includes('conformance-boom'));
    expect(crash).toBeDefined();
    const report = rx.byKind('report')[0];
    expect(report?.t).toBe('crash');
    expect(JSON.stringify(report?.p)).toContain('conformance-boom');
    rx.assertAllConform();
  });

  it("a report handler that removes a global attribute: the page's result is final, the trigger carries no removal list", async () => {
    const { client, rx } = track(boot({ reportTrigger: true }));
    client.setAttribute('secret', 's');
    client.setAttribute('kept', 'k');
    client.setReportHandler({
      before: (request) => {
        delete request.report.attributes.secret;
        return request;
      },
    });
    await client.logException(new Error('conformance-attrs'));
    const report = rx.byKind('report')[0] as {
      p?: { report?: { attributes?: Record<string, unknown> } };
    };
    expect(report).not.toHaveProperty('ad');
    expect(report.p?.report?.attributes).toEqual({ kept: 'k' });
    rx.assertAllConform();
  });

  it('streams a schema-valid secure message + answers the native snapshot pull (obscuring)', () => {
    const { rx } = track(boot());
    const input = document.createElement('input');
    input.type = 'password';
    document.body.appendChild(input);
    document.dispatchEvent(new window.Event('focus')); // a tracked change recomputes the secure areas

    // The LAST secure message: [0] is the initial push emitted at start(), which precedes this password
    // input existing. An initial push is required either way — an older receiver masks from the payload,
    // a current one re-pulls on receipt — so no push means no mask. See
    // packages/webview/src/obscuring-composer.ts start().
    const secures = rx.byKind('secure');
    const secure = secures[secures.length - 1];
    expect(secure).toBeDefined();
    const areas = secure?.p as unknown as Array<{ type: string }>;
    expect(areas.some((a) => a.type === 'text')).toBe(true); // the password input is a secure 'text' area
    // The synchronous native pull returns the serialized rects too.
    const pulled = JSON.parse(rx.host.__bugsee_bridge?.snapshot() ?? '[]') as unknown[];
    expect(pulled.length).toBeGreaterThan(0);
    rx.assertAllConform();
  });

  it('masks a secure input inside a CLOSED shadow root created after launch, and keeps masking as it changes', async () => {
    const { rx } = track(boot());
    const host = document.body.appendChild(document.createElement('div'));
    const root = host.attachShadow({ mode: 'closed' }); // no property on `host` reveals it
    expect(host.shadowRoot).toBeNull();
    root.innerHTML = '<input type="password" id="pw"><div class="bugsee-hide">x</div>';
    await new Promise((r) => setTimeout(r, 0)); // the root's own MutationObserver
    const secure = rx.byKind('secure').at(-1);
    const areas = secure?.p as unknown as Array<{ type: string }>;
    expect(areas.map((a) => a.type).sort()).toEqual(['hidden', 'text']);
    const pulled = JSON.parse(rx.host.__bugsee_bridge?.snapshot() ?? '[]') as unknown[];
    expect(pulled).toHaveLength(2);
    rx.assertAllConform();
  });

  it('signals secure-field focus and blur on the secure message and the snapshot pull (the `focused` flag)', () => {
    const { rx } = track(boot());
    const input = document.createElement('input');
    input.type = 'password';
    document.body.appendChild(input);
    const flags = (): unknown[] =>
      (rx.byKind('secure').at(-1)?.p as unknown as Array<{ focused?: boolean }>).map(
        (a) => a.focused,
      );
    document.dispatchEvent(new window.Event('blur'));
    expect(flags()).toEqual([undefined]); // present only when true
    input.focus();
    expect(flags()).toEqual([true]);
    expect(
      (JSON.parse(rx.host.__bugsee_bridge?.snapshot() ?? '[]') as Array<{ focused?: boolean }>)[0]
        ?.focused,
    ).toBe(true);
    input.blur();
    expect(flags()).toEqual([undefined]);
    rx.assertAllConform(); // and every one of those validates against the schema
  });

  it('the schema validates each secure area: `focused` is only ever `true`, and unknown fields are rejected', () => {
    const base = { b: 1, k: 'secure', n: CAPTURE_NONCE, s: 0, ts: 1, mono: 1, o: 0 };
    const area = { type: 'text', top: 1, left: 2, bottom: 3, right: 4 };
    expect(validateMessage({ ...base, p: [{ ...area, focused: true }] })).toBe(true);
    expect(validateMessage({ ...base, p: [area] })).toBe(true);
    expect(validateMessage({ ...base, p: [{ ...area, focused: false }] })).toBe(false);
    expect(validateMessage({ ...base, p: [{ ...area, focused: 'yes' }] })).toBe(false);
    expect(validateMessage({ ...base, p: [{ ...area, type: 'nope' }] })).toBe(false);
    expect(validateMessage({ ...base, p: [{ ...area, extra: 1 }] })).toBe(false);
    expect(validateMessage({ ...base, p: [{ type: 'text' }] })).toBe(false);
  });

  it('no host option switches masking off: captureObscuring:false is ignored and obscuring is still declared and pulled', () => {
    const input = document.createElement('input');
    input.type = 'password';
    document.body.appendChild(input);
    const errors: unknown[] = [];
    const { rx } = track(boot({ captureObscuring: false, onError: (e) => errors.push(e) }));
    expect(rx.byKind('hello')[0]?.caps).toContain('obscuring');
    expect(JSON.parse(rx.host.__bugsee_bridge?.snapshot() ?? '[]')).toHaveLength(1);
    expect(
      errors.filter((e) =>
        String((e as Error).message).startsWith('captureObscuring is deprecated'),
      ),
    ).toHaveLength(1);
    input.remove();
  });

  it('no control message, however authenticated, switches masking off', () => {
    const { rx } = track(boot());
    const input = document.createElement('input');
    input.type = 'password';
    document.body.appendChild(input);
    // Not schema-valid on purpose (the schema forbids unknown config keys, so native cannot even send these): the
    // SDK must ignore them anyway. Sent raw, with the real secret, so only the SDK's own handling is under test.
    rx.host.__bugsee_bridge?.control(
      JSON.stringify({
        b: 1,
        k: 'control',
        tok: CONTROL_NONCE,
        session: 'native-session',
        config: { captureObscuring: false, obscuring: false, capture: { obscuring: false } },
      }),
    );
    rx.sendControl({ command: 'pause' });
    const pulled = JSON.parse(rx.host.__bugsee_bridge?.snapshot() ?? '[]') as unknown[];
    expect(pulled).toHaveLength(1);
    const before = rx.byKind('secure').length;
    rx.sendControl({ command: 'snapshot' });
    expect(rx.byKind('secure').length).toBe(before + 1);
    rx.assertAllConform();
  });

  it('native switches a capture source off and on over a schema-valid control.config.capture, and the stream follows', () => {
    const { rx } = track(boot());
    const logs = (): number => rx.entries('log').length;
    console.log('wv-log-1');
    const first = logs();
    expect(first).toBeGreaterThan(0);
    rx.sendControl({ config: { capture: { captureLogs: false } } }); // sendControl asserts the message validates
    console.log('wv-log-2');
    expect(logs()).toBe(first); // from the next entry, nothing
    rx.sendControl({ config: { capture: { captureLogs: true } } });
    console.log('wv-log-3');
    expect(logs()).toBeGreaterThan(first);
    rx.assertAllConform();
  });

  it('the schema pins the capture map: the seven sources, booleans only, nothing else (no masking key)', () => {
    const msg = (capture: unknown) => ({ b: 1, k: 'control', config: { capture } });
    expect(
      validateMessage(
        msg({
          captureNetwork: false,
          captureWebSocket: false,
          captureLogs: false,
          captureBreadcrumbs: true,
          captureSystemTraces: false,
          captureSystemEvents: false,
          detectCrashes: false,
        }),
      ),
    ).toBe(true);
    expect(validateMessage(msg({}))).toBe(true);
    expect(validateMessage(msg({ captureLogs: 'false' }))).toBe(false); // a boolean, not a string
    expect(validateMessage(msg({ captureLogs: 0 }))).toBe(false);
    expect(validateMessage(msg({ obscuring: false }))).toBe(false); // masking has no key
    expect(validateMessage(msg({ secure: false }))).toBe(false);
    expect(validateMessage(msg({ captureTeleport: false }))).toBe(false);
    expect(validateMessage(msg('captureLogs'))).toBe(false);
    expect(validateMessage(msg([]))).toBe(false);
  });

  it('composes a SUB-frame bubble into the top frame secure message (sub-frame composition)', () => {
    const { rx } = track(boot());
    // A real sub-frame in the page; the top SDK is the receiving (top) frame.
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    expect(iframe.contentWindow).toBeTruthy();
    // A browser guarantees `frame.contentWindow.parent === window` (a bubble is accepted from a DIRECT child, #784). jsdom does not:
    // its `parent` is the Window object, which is not the global `window` the SDK holds here. Stand in a child that has the browser's identity.
    const childWindow = { parent: window } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { value: childWindow });
    // jsdom lays nothing out (a 0 x 0 box), and the top composer clips a child's areas to its frame box (#793): give the frame a real one.
    // jsdom also applies the iframe UA border (2px), which the composer adds to the placement, so it is cleared here.
    iframe.style.border = '0';
    iframe.getBoundingClientRect = () =>
      ({ top: 0, left: 0, bottom: 300, right: 300, width: 300, height: 300 }) as DOMRect;
    // ... with the matching untransformed layout size (jsdom answers 0, which a 300px rect would read as a scale: #792)
    Object.defineProperty(iframe, 'offsetWidth', { value: 300 });
    Object.defineProperty(iframe, 'offsetHeight', { value: 300 });
    // The sub-frame's SDK bubbles its (viewport) secure rects up; the top composer re-maps by the iframe offset
    // (zero here: the stub box sits at the origin with no border) + page scroll and folds them into the whole-page mask.
    window.dispatchEvent(
      new window.MessageEvent('message', {
        data: {
          __bugsee_secure_bubble: 1,
          areas: [{ type: 'hidden', top: 11, left: 22, bottom: 33, right: 44 }],
        },
        source: childWindow,
      }),
    );
    const secure = rx.byKind('secure').at(-1);
    expect(secure).toBeDefined();
    const areas = secure?.p as unknown as Array<{
      type: string;
      top: number;
      left: number;
    }>;
    expect(areas).toContainEqual({ type: 'hidden', top: 11, left: 22, bottom: 33, right: 44 });
    rx.assertAllConform(); // the composed secure message still validates against the protocol schema
  });

  it('honors pause/resume control commands (drops then resumes the capture stream)', () => {
    const { rx } = track(boot());
    rx.sendControl({ command: 'pause' });
    console.log('while-paused');
    expect(rx.entries('log').some((e) => JSON.stringify(e.p).includes('while-paused'))).toBe(false);
    rx.sendControl({ command: 'resume' });
    console.log('after-resume');
    expect(rx.entries('log').some((e) => JSON.stringify(e.p).includes('after-resume'))).toBe(true);
    rx.assertAllConform();
  });

  // The control-channel token.
  //
  // THIS IS THE PART THE NATIVE RECEIVER MUST IMPLEMENT: mint a per-WebView secret from a CSPRNG,
  // interpolate it into the bundle it injects (`BugseeWebView.launch(token,{transport,controlNonce,captureNonce})`),
  // and put the control one on EVERY control message as `tok`.
  //
  // Do NOT store and echo `hello.tok`. That was the earlier scheme and it authenticated nobody: `hello`
  // arrives on the same interface any frame can post to, so native cannot tell the SDK's token from a page
  // script's — which is why the channel had to start OPEN and wait to latch, and why any script could stop
  // capture inside that window. A receiver that mints its own secret has no such window.

  it('requires the NATIVE-minted control secret, from the very first message', async () => {
    // THIS IS THE PART THE NATIVE RECEIVER MUST IMPLEMENT: mint a per-WebView secret, interpolate it into
    // the bundle it injects (`BugseeWebView.launch(token, {transport, controlNonce, captureNonce})`), and put the
    // control one on EVERY control message as `tok`.
    //
    // It replaces the earlier scheme, where the SDK minted a token, published it in `hello`, and native
    // echoed it back. That authenticated nobody: `hello` arrives on an interface any frame can post to, so
    // native could not tell the SDK's token from a page script's — which is why the channel had to start
    // OPEN and wait to latch, and why any script could `control({cmd:'stop'})` inside that window. A secret
    // native mints and delivers inside the injected script is one the page never sees.
    const { client, rx } = track(boot());
    const hello = rx.messages()[0] as { tok?: string };
    expect(hello.tok, 'hello must NOT carry a secret — native already has its own').toBeUndefined();
    rx.assertAllConform();

    // A correctly-stamped control is accepted: the gate turns ON.
    rx.sendControl({ config: { reportTrigger: true } });
    await client.logException(new Error('gate-on'));
    expect(rx.byKind('report')).toHaveLength(1);

    // An UNSTAMPED control — what any page script can send — must be refused, with no open period to
    // exploit and no latch to race.
    rx.sendControl({ tok: undefined, config: { reportTrigger: false } });
    await client.logException(new Error('gate-still-on'));
    expect(rx.byKind('report'), 'an unstamped control message reconfigured the SDK').toHaveLength(
      2,
    );
  });

  it('keeps accepting native control AFTER the first authenticated message', async () => {
    // The canary that was found missing: every tokened test sent exactly ONE message, so
    // `if (tok === secret && !authenticated)` — a one-word change — would lock native permanently out of
    // its own channel while the suite stayed green. Native sends many control messages over a session.
    //
    // A review caught this test itself having gone vacuous. It read `hello.tok` and passed it back — but
    // under the current design `hello` carries no token, so it was spreading `tok: undefined`, which overrode the
    // harness default and got BOTH messages rejected. It then asserted zero reports and passed because
    // nothing was applied at all, which is the opposite of what it is named for.
    const { client, rx } = track(boot());

    rx.sendControl({ config: { reportTrigger: true } }); // first — gate ON
    rx.sendControl({ config: { reportTrigger: false } }); // second — must still be applied
    await client.logException(new Error('after-second'));

    expect(
      rx.byKind('report'),
      'native was locked out of its own channel after the first authenticated message',
    ).toHaveLength(0);

    // ...and prove the gate was genuinely reachable, so the assertion above is not "nothing worked".
    rx.sendControl({ config: { reportTrigger: true } });
    await client.logException(new Error('gate-back-on'));
    expect(rx.byKind('report'), 'the control channel stopped working entirely').toHaveLength(1);
  });

  it('never puts the CONTROL secret on the wire at all', () => {
    // The constraint the whole scheme rests on. `BugseeBridge` is a page global, so any script loading
    // after the SDK can wrap it and read every subsequent message. Under the original design the token rode `hello` and
    // the guarantee was only "never REPEATED after hello"; under the current design native already holds the secret, so
    // it need never be sent — a strictly stronger property, and this asserts that one.
    //
    // A review caught the previous version asserting `includes(token)` where `token` was `undefined`, i.e.
    // searching every message for the literal substring "undefined". It could not fail.
    const { rx } = track(boot());
    console.log('post-hello-traffic');

    const all = rx.messages();
    expect(all.length).toBeGreaterThan(1); // else vacuous
    expect(
      all.some((m) => JSON.stringify(m).includes(CONTROL_NONCE)),
      'the control secret reached the wire, where a page script can read it',
    ).toBe(false);
    // The CAPTURE nonce, by contrast, must be on every message — that is how native authenticates them.
    expect(all.every((m) => (m as { n?: string }).n === CAPTURE_NONCE)).toBe(true);
  });

  it('emits a schema-valid bye on stop (teardown signal) and makes the control global inert', async () => {
    const { client, rx } = boot();
    await client.stop();
    const bye = rx.byKind('bye')[0];
    expect(bye).toEqual({ b: PROTOCOL_VERSION, k: 'bye', n: CAPTURE_NONCE });
    // The control entry sits on a NON-CONFIGURABLE binding — a removable global was a
    // replaceable one, which is the defect — so teardown makes it inert instead of deleting it.
    const before = rx.messages().length;
    rx.host.__bugsee_bridge?.control(JSON.stringify({ b: 1, k: 'control', command: 'snapshot' }));
    expect(rx.host.__bugsee_bridge?.snapshot()).toBe('[]');
    expect(rx.messages().length, 'a stopped session still put messages on the wire after bye').toBe(
      before,
    );
    rx.assertAllConform();
  });

  it('the schema REJECTS a malformed `tok` in BOTH directions', () => {
    // The schema pins `tok` as a non-empty string, and nothing asserted it — so relaxing
    // `"type":"string","minLength":1` would have gone unnoticed. An empty token matters concretely: the
    // JS side treats a present-but-wrong token as an ATTACK and rejects the message, so a receiver
    // echoing `""` would break the handshake it was meant to authenticate.
    const hello = { b: 1, k: 'hello', sdk: 'x', caps: [], session: 's' };
    expect(validateMessage({ ...hello, tok: 'ok' })).toBe(true); // canary: a good token still validates
    expect(validateMessage({ ...hello, tok: '' })).toBe(false);
    expect(validateMessage({ ...hello, tok: 42 })).toBe(false);

    expect(validateMessage({ b: 1, k: 'control', tok: 'ok' })).toBe(true);
    expect(validateMessage({ b: 1, k: 'control', tok: '' })).toBe(false);
    expect(validateMessage({ b: 1, k: 'control', tok: 42 })).toBe(false);
  });

  it('blackout messages are schema-valid, stamped, ordered after hello, and the a:false state is restated at launch', () => {
    const { client, rx } = track(boot());
    client.startBlackout();
    client.endBlackout();
    const kinds = rx.messages().map((m) => m.k);
    expect(kinds.slice(0, 2)).toEqual(['hello', 'blackout']); // the post-hello state comes right after hello
    const blackouts = rx.byKind('blackout');
    expect(blackouts.map((m) => m.a)).toEqual([false, true, false]);
    for (const message of blackouts) {
      expect(validateMessage(message), JSON.stringify(validateMessage.errors)).toBe(true);
      expect(message).toMatchObject({ b: PROTOCOL_VERSION, k: 'blackout', n: CAPTURE_NONCE });
      expect(typeof message.ts).toBe('number');
    }
    rx.assertAllConform(); // every message (blackout included) validates AND carries the capture nonce
    // the schema discriminates: a blackout without its state, or with a non-boolean one, is not valid
    expect(validateMessage({ b: 1, k: 'blackout', ts: 1 })).toBe(false);
    expect(validateMessage({ b: 1, k: 'blackout', a: 'yes', ts: 1 })).toBe(false);
  });

  it('the schema REJECTS a malformed message (the guard actually discriminates)', () => {
    // a meta-check that conformance is real: a wrong-typed field / unknown kind must fail validation.
    expect(validateMessage({ b: 1, k: 'entry', t: 'log' })).toBe(false); // missing required fields
    expect(
      validateMessage({
        b: 1,
        k: 'entry',
        t: 'not-a-filetype',
        s: 0,
        ts: 0,
        mono: 0,
        o: 0,
        red: false,
        p: '',
      }),
    ).toBe(false); // bad FileType
    expect(validateMessage({ b: 1, k: 'bye', extra: true })).toBe(false); // additionalProperties
    expect(validateMessage({ b: 1, k: 'unknown-kind' })).toBe(false); // no matching kind
  });

  it('a sub-frame `frame` message round-trips: the real encoder output validates, and the schema discriminates (#828)', () => {
    const wire = encode(
      frameMessage({
        frameId: '9f3c1a0b7d2e44a1',
        seq: 4,
        timestamp: 1766700000123,
        mono: 812.4,
        timeOrigin: 1766699999000.5,
        payload: '{"timestamp":1766700000123,"data":{"url":"https://a.test/x","method":"GET"}}',
        redacted: false,
      }),
    );
    const message = JSON.parse(wire) as Record<string, unknown>;
    expect(validateMessage(message), JSON.stringify(validateMessage.errors)).toBe(true);
    expect(message).toMatchObject({
      b: PROTOCOL_VERSION,
      k: 'frame',
      t: 'network',
      f: '9f3c1a0b7d2e44a1',
      s: 4,
    });
    expect('n' in message).toBe(false); // a frame is never given a nonce
    // the schema rejects what native must reject
    expect(validateMessage({ ...message, t: 'log' })).toBe(false); // only network in v1
    expect(validateMessage({ ...message, t: 'crash' })).toBe(false);
    expect(validateMessage({ ...message, f: '9F3C1A0B7D2E44A1' })).toBe(false); // lowercase hex only
    expect(validateMessage({ ...message, f: '9f3c1a0b7d2e44a' })).toBe(false); // 16 characters
    for (const required of ['b', 'k', 'f', 't', 's', 'ts', 'mono', 'o', 'red', 'p']) {
      const { [required]: _dropped, ...without } = message;
      expect(validateMessage(without), `a frame message without \`${required}\``).toBe(false);
    }
    expect(validateMessage({ ...message, n: 'a-nonce' })).toBe(false); // never a nonce
    expect(validateMessage({ ...message, s: -1 })).toBe(false);
    expect(validateMessage({ ...message, s: 1.5 })).toBe(false);
    expect(validateMessage({ ...message, red: 'no' })).toBe(false);
    expect(validateMessage({ ...message, ts: '1' })).toBe(false);
    expect(validateMessage({ ...message, mono: '1' })).toBe(false);
    expect(validateMessage({ ...message, o: '1' })).toBe(false);
    expect(validateMessage({ ...message, f: 1234567890123456 })).toBe(false); // f is a string
    expect(validateMessage({ ...message, b: 2.5 })).toBe(false); // b is an integer
    expect(validateMessage({ ...message, k: 'entry' })).toBe(false); // the kind decides the shape
    expect(validateMessage({ ...message, extra: 1 })).toBe(false); // additionalProperties
    expect(validateMessage({ ...message, b: 1 })).toBe(false); // a frame message exists from version 2
    expect(validateMessage({ ...message, p: 'text' })).toBe(false); // p is an inline object
  });
});
