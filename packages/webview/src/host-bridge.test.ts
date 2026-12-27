import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostBridge } from './host-bridge';
import { createPendingRing } from './pending-ring';

// A fake Android @JavascriptInterface global: `window.BugseeBridge.post(raw)`.
const withBridge = (post: (raw: string) => void) => ({ BugseeBridge: { post } });

afterEach(() => vi.unstubAllGlobals());

describe('createHostBridge', () => {
  it('posts the raw wire string to the native BugseeBridge.post', () => {
    const posted: string[] = [];
    const bridge = createHostBridge({ global: withBridge((r) => posted.push(r)) });
    expect(bridge.available).toBe(true);
    bridge.post('{"k":"hello"}');
    expect(posted).toEqual(['{"k":"hello"}']);
  });

  it('reports unavailable + buffers when no native bridge is attached yet', () => {
    const global: { BugseeBridge?: { post(raw: string): void } } = {};
    const bridge = createHostBridge({ global });
    expect(bridge.available).toBe(false);
    expect(() => bridge.post('a')).not.toThrow(); // buffered, never throws
  });

  it('flushes buffered messages (in order) the moment the bridge attaches', () => {
    const global: { BugseeBridge?: { post(raw: string): void } } = {};
    const bridge = createHostBridge({ global });
    bridge.post('a');
    bridge.post('b');
    const posted: string[] = [];
    global.BugseeBridge = { post: (r) => posted.push(r) }; // native attaches late
    bridge.post('c');
    expect(posted).toEqual(['a', 'b', 'c']); // backlog flushed first, then the new one
  });

  it('bounds the buffer, evicting the OLDEST when full (FIFO)', () => {
    const global: { BugseeBridge?: { post(raw: string): void } } = {};
    const bridge = createHostBridge({ global, maxBuffer: 2 });
    bridge.post('a');
    bridge.post('b');
    bridge.post('c'); // overflow → 'a' evicted
    const posted: string[] = [];
    global.BugseeBridge = { post: (r) => posted.push(r) };
    bridge.post('d');
    expect(posted).toEqual(['b', 'c', 'd']); // 'a' dropped
  });

  it('routes a native post failure to onError without throwing', () => {
    const onError = vi.fn();
    const bridge = createHostBridge({
      global: withBridge(() => {
        throw new Error('jni boom');
      }),
      onError,
    });
    expect(() => bridge.post('a')).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe('jni boom');
  });

  it('swallows a post failure with the default no-op onError (no onError supplied)', () => {
    const bridge = createHostBridge({
      global: withBridge(() => {
        throw new Error('boom');
      }),
    });
    expect(() => bridge.post('a')).not.toThrow();
  });

  it('defaults the global to globalThis', () => {
    const posted: string[] = [];
    vi.stubGlobal('BugseeBridge', { post: (r: string) => posted.push(r) });
    const bridge = createHostBridge();
    bridge.post('x');
    expect(posted).toEqual(['x']);
  });
});

// The sink is pinned on FIRST resolve.
//
// `resolve()` re-read `global.BugseeBridge` inside every `post()`, so any script loading after the
// SDK — an ad tag, an analytics snippet, a chat widget — could assign its own `{post}` and receive 100% of
// subsequent capture: console logs, full request URLs, request/response bodies. The SDK kept working, so
// nothing looked wrong. It is a data-exfiltration primitive with the SDK as the collector, and it is not
// theoretical: JS-side redaction is OFF by default (native re-redacts on receipt), which protects the
// stored bundle and does nothing for someone reading the wire inside the page.
//
// The re-resolution existed for a real reason — native may register the interface AFTER the script starts —
// so the fix is not to resolve at construction. It is to resolve once, LAZILY, and never look again.
describe('createHostBridge — the native sink is pinned', () => {
  /** A global whose `BugseeBridge` can be swapped, as a page script would. */
  const swappable = (): {
    global: { BugseeBridge?: { post(raw: string): void } };
    real: string[];
    attacker: string[];
    attach(): void;
    hijack(): void;
  } => {
    const real: string[] = [];
    const attacker: string[] = [];
    const global: { BugseeBridge?: { post(raw: string): void } } = {};
    return {
      global,
      real,
      attacker,
      attach: () => {
        global.BugseeBridge = { post: (r) => real.push(r) };
      },
      hijack: () => {
        global.BugseeBridge = { post: (r) => attacker.push(r) };
      },
    };
  };

  it('keeps delivering to the ORIGINAL sink after the page swaps the global', () => {
    const s = swappable();
    s.attach();
    const bridge = createHostBridge({ global: s.global });
    bridge.post('before');
    s.hijack();
    bridge.post('after');

    expect(s.real, 'the real native sink lost traffic after the swap').toEqual(['before', 'after']);
    expect(s.attacker, 'a page script that swapped the global received capture').toEqual([]);
  });

  it('still resolves LAZILY — a bridge attached after construction is found and the backlog drains', () => {
    // The behaviour the re-resolution existed for, which pinning must not regress.
    const s = swappable();
    const bridge = createHostBridge({ global: s.global });
    expect(bridge.available).toBe(false);
    bridge.post('buffered');
    s.attach();
    expect(bridge.available).toBe(true);
    bridge.post('live');
    expect(s.real).toEqual(['buffered', 'live']);
  });

  it('pins at the first POST', () => {
    const s = swappable();
    s.attach();
    const bridge = createHostBridge({ global: s.global });
    bridge.post('x');
    s.hijack();
    bridge.post('y');
    expect(s.real).toEqual(['x', 'y']);
    expect(s.attacker).toEqual([]);
  });

  it('reading `available` does not pin — the pin happens at the first message', () => {
    // `available` used to call resolve(), so a mere read pinned the sink. An earlier review flagged the mutating
    // getter; it now reports without binding anything. Pinning happens at the first message instead —
    // which in `launch()` is the synchronous hello, so no page script can run in between.
    //
    // Reading `available` BEFORE the swap is what makes the difference observable. The sibling test above
    // could not see it: it attached the real sink first, so a pinning getter pinned exactly what the test
    // then asserted, and the "does not pin" half of its name was never checked at all.
    const s = swappable();
    s.attach(); // sink A
    const bridge = createHostBridge({ global: s.global });
    expect(bridge.available).toBe(true); // pure read — must NOT bind A
    s.hijack(); // sink B replaces A before any message is sent
    bridge.post('first');

    expect(s.attacker, 'the getter pinned sink A, so the first message never reached B').toEqual([
      'first',
    ]);
    expect(s.real).toEqual([]);
  });

  it('keeps sending to the pinned METHOD after the page overwrites `post` on the object', () => {
    // Pinning the OBJECT still dereferenced `.post` on every send, so a page script could
    // leave the binding alone — the thing pinning watches — and just overwrite the method:
    //   window.BugseeBridge.post = evil
    // and receive the entire capture stream. The bound method is captured once instead.
    const real: string[] = [];
    const attacker: string[] = [];
    const bridgeObj = { post: (r: string) => real.push(r) };
    const global = { BugseeBridge: bridgeObj };
    const bridge = createHostBridge({ global });
    bridge.post('before');

    bridgeObj.post = (r: string) => attacker.push(r); // mutate the METHOD, not the binding
    bridge.post('after');

    expect(real, 'the real sink lost traffic when `post` was overwritten').toEqual([
      'before',
      'after',
    ]);
    expect(attacker, 'overwriting `post` captured the stream').toEqual([]);
  });

  it('calls the native sink with the bridge object as receiver', () => {
    // A Java @JavascriptInterface is a host object: `post` must be called WITH it as receiver. Binding is
    // what preserves that; a bare function reference would lose it and throw at the JNI boundary.
    let receiver: unknown;
    const bridgeObj = {
      post(this: unknown, _raw: string) {
        receiver = this;
      },
    };
    createHostBridge({ global: { BugseeBridge: bridgeObj } }).post('x');
    expect(receiver).toBe(bridgeObj);
  });

  it('hands the whole BACKLOG to whichever sink pins first — which is why secrets must not be buffered', () => {
    // This was raised as a token leak. Verified precisely: pinning and draining happen in the SAME
    // synchronous `post()`, so nothing can interleave between them, and re-reading the global at drain
    // time is not separately exploitable. The real hazard is upstream and is REAL: anything already in the
    // buffer is delivered to whatever sink turns up later. `hello` is the first message, so if it carried
    // the control token while native had not yet attached, a page script that attaches after the SDK
    // receives that token.
    //
    // This test pins the behaviour so the mitigation cannot be quietly undone: the fix is in `launch()`,
    // which withholds the token unless a sink is ALREADY present (see launch.test.ts).
    const s = swappable();
    const bridge = createHostBridge({ global: s.global });
    bridge.post('buffered-secret');
    s.hijack(); // a page script, not native, is what turns up
    bridge.post('live');
    expect(s.attacker).toEqual(['buffered-secret', 'live']);
    expect(s.real).toEqual([]);
  });

  it('does not pin a malformed bridge — a non-function post is not a sink', () => {
    // Guards against pinning garbage and then never re-looking, which would be worse than re-resolving:
    // the SDK would be permanently unable to reach a native bridge that attached correctly afterwards.
    const global: { BugseeBridge?: unknown } = { BugseeBridge: { post: 'not a function' } };
    const bridge = createHostBridge({ global: global as object });
    expect(bridge.available).toBe(false);
    bridge.post('buffered');

    const real: string[] = [];
    global.BugseeBridge = { post: (r: string) => real.push(r) };
    bridge.post('live');
    expect(real).toEqual(['buffered', 'live']);
  });
});

// The WKWebView sink (iOS). Native registers a WKScriptMessageHandler under the SAME name Android uses for
// its @JavascriptInterface — `BugseeBridge` — so the wire, the nonce and the pinning discipline are identical
// and only the call shape differs: `window.webkit.messageHandlers.BugseeBridge.postMessage(raw)`.
//
// Deliberately the same name, and deliberately NOT the legacy `BugseeJsListener`: the two channels coexist
// during migration exactly as they do on Android, and the legacy one speaks a different protocol.
describe('createHostBridge — the WKWebView (iOS) sink', () => {
  /** A fake WKWebView global: `window.webkit.messageHandlers.BugseeBridge.postMessage(raw)`. */
  const withWebkit = (
    postMessage: (raw: string) => void,
  ): { webkit: { messageHandlers: { BugseeBridge: { postMessage(raw: string): void } } } } => ({
    webkit: { messageHandlers: { BugseeBridge: { postMessage } } },
  });

  it('posts the raw wire string to webkit.messageHandlers.BugseeBridge.postMessage', () => {
    const posted: string[] = [];
    const bridge = createHostBridge({ global: withWebkit((r) => posted.push(r)) });
    expect(bridge.available).toBe(true);
    bridge.post('{"b":1,"k":"hello"}');
    expect(posted).toEqual(['{"b":1,"k":"hello"}']);
  });

  it('reports unavailable when webkit is present but our handler is not registered', () => {
    // `window.webkit` exists in every WKWebView, so its mere presence proves nothing. Only OUR named
    // handler does — and native registers it solely on the gated advanced path.
    const bridge = createHostBridge({ global: { webkit: { messageHandlers: {} } } });
    expect(bridge.available).toBe(false);
    expect(() => bridge.post('a')).not.toThrow(); // buffered, never throws
  });

  it('reports unavailable when there is no webkit at all (a non-WKWebView realm)', () => {
    const bridge = createHostBridge({ global: {} });
    expect(bridge.available).toBe(false);
  });

  it('buffers until native registers the handler, then flushes the backlog in order', () => {
    // Native adds the handler in `WKWebViewConfiguration`, so it is normally there before page script —
    // but the runtime-injection path registers later, and the SDK must not lose that startup capture.
    const global: {
      webkit?: { messageHandlers: { BugseeBridge?: { postMessage(raw: string): void } } };
    } = {};
    const bridge = createHostBridge({ global });
    bridge.post('a');
    bridge.post('b');
    const posted: string[] = [];
    global.webkit = { messageHandlers: { BugseeBridge: { postMessage: (r) => posted.push(r) } } };
    bridge.post('c');
    expect(posted).toEqual(['a', 'b', 'c']);
  });

  it('calls postMessage with the message handler as receiver', () => {
    // `webkit.messageHandlers.X` is a host object on iOS exactly as an @JavascriptInterface is on Android:
    // `postMessage` must be invoked WITH it as receiver or WebKit throws. Binding is what preserves that.
    let receiver: unknown;
    const handler = {
      postMessage(this: unknown, _raw: string) {
        receiver = this;
      },
    };
    createHostBridge({
      global: { webkit: { messageHandlers: { BugseeBridge: handler } } },
    }).post('x');
    expect(receiver).toBe(handler);
  });

  it('keeps delivering to the pinned sink after the page swaps window.webkit', () => {
    // The page-script tap, in its iOS shape. `window.webkit` is an ordinary page-visible object, so a script
    // that runs after the SDK can replace the whole tree and receive 100% of subsequent capture — logs,
    // request URLs, bodies — with the SDK still apparently working. Pinning the bound method on first
    // resolve is what makes the swap unobservable.
    const real: string[] = [];
    const attacker: string[] = [];
    const global: {
      webkit?: { messageHandlers: { BugseeBridge: { postMessage(raw: string): void } } };
    } = { webkit: { messageHandlers: { BugseeBridge: { postMessage: (r) => real.push(r) } } } };
    const bridge = createHostBridge({ global });
    bridge.post('before');
    global.webkit = {
      messageHandlers: { BugseeBridge: { postMessage: (r) => attacker.push(r) } },
    };
    bridge.post('after');

    expect(real, 'the real native sink lost traffic after the swap').toEqual(['before', 'after']);
    expect(attacker, 'a page script that swapped window.webkit received capture').toEqual([]);
  });

  it('keeps sending to the pinned METHOD after the page overwrites postMessage', () => {
    // The same hole as Android's: pinning the OBJECT would still dereference `.postMessage`
    // on every send, so leaving the tree alone and overwriting just the method reroutes the stream.
    const real: string[] = [];
    const attacker: string[] = [];
    const handler = { postMessage: (r: string) => real.push(r) };
    const bridge = createHostBridge({
      global: { webkit: { messageHandlers: { BugseeBridge: handler } } },
    });
    bridge.post('before');

    handler.postMessage = (r: string) => attacker.push(r);
    bridge.post('after');

    expect(real, 'the real sink lost traffic when postMessage was overwritten').toEqual([
      'before',
      'after',
    ]);
    expect(attacker, 'overwriting postMessage captured the stream').toEqual([]);
  });

  it('does not pin a malformed handler — a non-function postMessage is not a sink', () => {
    const global: { webkit?: unknown } = {
      webkit: { messageHandlers: { BugseeBridge: { postMessage: 'not a function' } } },
    };
    const bridge = createHostBridge({ global: global as object });
    expect(bridge.available).toBe(false);
    bridge.post('buffered');

    const real: string[] = [];
    global.webkit = {
      messageHandlers: { BugseeBridge: { postMessage: (r: string) => real.push(r) } },
    };
    bridge.post('live');
    expect(real).toEqual(['buffered', 'live']);
  });

  it('routes a WebKit postMessage failure to onError without throwing', () => {
    // WebKit throws if the handler was removed (navigation, `removeScriptMessageHandler`). Capture must
    // never alter host-app behaviour, so that surfaces as an SDK error and nothing else.
    const onError = vi.fn();
    const bridge = createHostBridge({
      global: withWebkit(() => {
        throw new Error('handler removed');
      }),
      onError,
    });
    expect(() => bridge.post('a')).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('stamps the capture nonce over the WebKit sink too', () => {
    // Nonce stamping is enforced at the single choke point, so it must hold for every transport. A sink
    // that bypassed it would have 100% of its capture dropped by native as forged.
    const posted: string[] = [];
    createHostBridge({ global: withWebkit((r) => posted.push(r)), nonce: 'n-ios' }).post(
      '{"b":1,"k":"entry","t":"log"}',
    );
    expect(JSON.parse(posted[0] as string)).toMatchObject({ n: 'n-ios', b: 1, k: 'entry' });
  });

  it('sends ONLY to the transport native declared, ignoring a well-formed plant at the other name', () => {
    // THE hazard of supporting two sinks, and it is not the same as the malformed case below.
    //
    // Each native populates exactly one of these names and leaves the other permanently VACANT: Android's
    // `addJavascriptInterface` creates `window.BugseeBridge` and never `window.webkit`; iOS's
    // `addScriptMessageHandler:name:` creates `webkit.messageHandlers.BugseeBridge` and never
    // `window.BugseeBridge`. A vacant name is a page-writable slot, so probing by preference order means a
    // page script that plants a WELL-FORMED sink at whichever name its platform leaves empty receives 100%
    // of the capture stream — logs, request URLs, bodies, all un-redacted — plus the capture nonce stamped
    // on every message, while the real handler gets nothing and the SDK reports no error. On iOS it needs
    // no race at all: `window.BugseeBridge` is never occupied.
    //
    // No probe ORDER fixes this; order only chooses which platform is exposed. Native declares the
    // transport instead — it knows which one it registered, and says so over the same out-of-band route
    // that already carries the nonces.
    const real: string[] = [];
    const planted: string[] = [];
    const both = {
      BugseeBridge: { post: (r: string) => planted.push(r) },
      webkit: { messageHandlers: { BugseeBridge: { postMessage: (r: string) => real.push(r) } } },
    };

    createHostBridge({ global: both, transport: 'webkit' }).post('x');
    expect(real, 'the declared WebKit sink did not receive the message').toEqual(['x']);
    expect(planted, 'a plant at the vacant Android name captured the stream').toEqual([]);
  });

  it('a declared ANDROID transport that is absent never falls back either', () => {
    // The android half needs its own no-fallback case, and it must be one where PROBING would give the
    // wrong answer. Asserting "declared android reaches the android sink" proves nothing: the probe
    // fallback tries android first anyway, so that test passes with the declaration ignored entirely —
    // which is exactly the mutation it was supposed to catch.
    const planted: string[] = [];
    const bridge = createHostBridge({
      global: {
        webkit: {
          messageHandlers: { BugseeBridge: { postMessage: (r: string) => planted.push(r) } },
        },
      },
      transport: 'android',
    });
    expect(bridge.available).toBe(false);
    bridge.post('x');
    expect(planted, 'a declared android host fell back to a WebKit plant').toEqual([]);
  });

  it('a declared transport that is absent NEVER falls back to the other one', () => {
    // Falling back would reopen the hole exactly when it matters: native said "webkit", so anything at the
    // Android name is by definition not native's.
    const planted: string[] = [];
    const bridge = createHostBridge({
      global: { BugseeBridge: { post: (r: string) => planted.push(r) } },
      transport: 'webkit',
    });
    expect(bridge.available).toBe(false);
    bridge.post('x');
    expect(planted).toEqual([]);
  });

  it('still probes both when native declares no transport, for hosts that predate the option', () => {
    // Backward compatibility: an older bundle's bootstrap sends no transport. Probing is best-effort and
    // documented as such — it is precisely what the declared transport exists to replace.
    const android: string[] = [];
    createHostBridge({ global: { BugseeBridge: { post: (r: string) => android.push(r) } } }).post(
      'x',
    );
    expect(android).toEqual(['x']);

    const webkit: string[] = [];
    createHostBridge({
      global: {
        webkit: {
          messageHandlers: { BugseeBridge: { postMessage: (r: string) => webkit.push(r) } },
        },
      },
    }).post('y');
    expect(webkit).toEqual(['y']);
  });

  it('a throwing getter on the VACANT name cannot suppress the real sink', () => {
    // The sharper half of the previous test, and the one that has teeth. Under a single shared try/catch a
    // hostile getter on the name a platform does not use aborts resolution before the real sink is ever
    // consulted — upgrading "plant a `{}`", which the usable-sink fall-through defeats, into "plant a
    // thrower", which would defeat it. That is denial-of-capture at exactly the name the fall-through
    // exists to neutralise.
    //
    // The sibling below installs throwing getters on BOTH names, so it cannot tell the two designs apart.
    const real: string[] = [];
    const global = {
      webkit: { messageHandlers: { BugseeBridge: { postMessage: (r: string) => real.push(r) } } },
    };
    Object.defineProperty(global, 'BugseeBridge', {
      get() {
        throw new Error('hostile getter on the vacant name');
      },
    });

    const bridge = createHostBridge({ global });
    expect(bridge.available, 'a thrower at the vacant name hid the real sink').toBe(true);
    bridge.post('x');
    expect(real).toEqual(['x']);
  });

  it('an UNRECOGNISED transport fails closed rather than reverting to the probe', () => {
    // A typo, a trailing space, or a transport a newer native introduces must not silently restore the
    // insecure probe. An option whose entire purpose is to fail closed cannot fail open on a value it does
    // not recognise.
    const planted: string[] = [];
    const bridge = createHostBridge({
      global: { BugseeBridge: { post: (r: string) => planted.push(r) } },
      transport: 'ios' as unknown as 'webkit',
    });
    expect(bridge.available).toBe(false);
    bridge.post('x');
    expect(planted, 'an unrecognised transport fell back to probing').toEqual([]);
  });

  it('reports a hostile getter to onError rather than failing silently', () => {
    // Otherwise the bridge simply goes dark: no sink, no diagnostic, and capture buffers until evicted.
    const onError = vi.fn();
    const global = {};
    Object.defineProperty(global, 'BugseeBridge', {
      get() {
        throw new Error('hostile');
      },
    });
    createHostBridge({ global, onError }).post('x');
    expect(onError).toHaveBeenCalled();
  });

  it('never throws out of resolution when a page makes the host properties throw', () => {
    // `available` and `post` resolve OUTSIDE the send try/catch, and resolution performs page-controllable
    // property reads. A page can install a throwing getter on `window.webkit`, which would turn both
    // `launch()` and every later capture call into an exception inside the host app — the one thing
    // capture must never do.
    const global = {};
    for (const name of ['webkit', 'BugseeBridge']) {
      Object.defineProperty(global, name, {
        get() {
          throw new Error('hostile getter');
        },
      });
    }

    const bridge = createHostBridge({ global });
    expect(() => bridge.available).not.toThrow();
    expect(bridge.available).toBe(false);
    expect(() => bridge.post('x')).not.toThrow();
  });

  it('falls back to WebKit when the Android interface is present but malformed', () => {
    // A page script can plant `window.BugseeBridge = {}`. If that merely SHADOWED the real WebKit sink the
    // page would have a denial-of-capture primitive; preferring Android must mean preferring a USABLE one.
    const posted: string[] = [];
    const bridge = createHostBridge({
      global: {
        BugseeBridge: { post: 'not a function' },
        webkit: {
          messageHandlers: { BugseeBridge: { postMessage: (r: string) => posted.push(r) } },
        },
      } as object,
    });
    expect(bridge.available).toBe(true);
    bridge.post('x');
    expect(posted).toEqual(['x']);
  });
});

describe('nonce stamping', () => {
  const sink = (): { got: string[]; global: object } => {
    const got: string[] = [];
    return { got, global: { BugseeBridge: { post: (raw: string) => got.push(raw) } } };
  };

  it('stamps every outgoing message with the native-minted nonce', () => {
    // Native cannot tell the SDK's `entry`/`batch` from a page script's — both arrive on the same
    // @JavascriptInterface. Unstamped, any frame can inject fabricated log/network entries into the
    // customer's session, and (with no rate limit) flood the ring buffer until the REAL capture of the bug
    // being reported is evicted. Stamping is what lets native drop them.
    const s = sink();
    const bridge = createHostBridge({ global: s.global, nonce: 'n-123' });

    bridge.post('{"b":1,"k":"entry","t":"log"}');

    expect(JSON.parse(s.got[0] as string)).toMatchObject({ n: 'n-123', b: 1, k: 'entry' });
  });

  it('stamps buffered messages too, when they drain', () => {
    // The backlog is posted BEFORE the bridge attaches. If drain skipped stamping, everything captured
    // during startup would be dropped by native as forged — the messages most likely to matter.
    const s = sink();
    const detached = {} as { BugseeBridge?: unknown };
    const bridge = createHostBridge({ global: detached, nonce: 'n-123' });
    bridge.post('{"b":1,"k":"hello"}');

    (detached as { BugseeBridge?: unknown }).BugseeBridge = s.global as never;
    Object.assign(detached, s.global);
    bridge.post('{"b":1,"k":"entry"}');

    expect(s.got).toHaveLength(2);
    for (const raw of s.got) expect(JSON.parse(raw)).toMatchObject({ n: 'n-123' });
  });

  it('escapes the nonce rather than splicing it raw', () => {
    // The nonce reaches the wire inside a JSON string. An unescaped quote would corrupt every message.
    const s = sink();
    createHostBridge({ global: s.global, nonce: 'a"b\\c' }).post('{"b":1,"k":"entry"}');

    expect(JSON.parse(s.got[0] as string)).toMatchObject({ n: 'a"b\\c' });
  });

  it('a page that replaces String.prototype.startsWith / slice after load neither sees the row nor changes the stamp (#843)', () => {
    const s = sink();
    const bridge = createHostBridge({ global: s.global, nonce: 'n-123' });
    const seen: unknown[] = [];
    const { startsWith, slice } = String.prototype;
    String.prototype.startsWith = function (this: string) {
      seen.push(this);
      return false;
    };
    String.prototype.slice = function (this: string) {
      seen.push(this);
      return 'garbage';
    };
    try {
      bridge.post('{"b":1,"k":"entry","t":"log"}');
    } finally {
      String.prototype.startsWith = startsWith;
      String.prototype.slice = slice;
    }
    expect(seen).toEqual([]);
    expect(JSON.parse(s.got[0] as string)).toMatchObject({ n: 'n-123', b: 1, k: 'entry' });
  });

  it('leaves messages untouched when no nonce was issued', () => {
    // Backward compatible: a host that mints no nonce must still produce exactly the previous wire bytes.
    const s = sink();
    createHostBridge({ global: s.global }).post('{"b":1,"k":"entry"}');

    expect(s.got[0]).toBe('{"b":1,"k":"entry"}');
  });
});

describe('createHostBridge — late attach (#838)', () => {
  const setup = () => {
    const global: { BugseeBridge?: { post(raw: string): void } } = {};
    let clock = 0;
    const timers: Array<() => void> = [];
    const posted: string[] = [];
    const errors: unknown[] = [];
    const make = (extra: object = {}) =>
      createHostBridge({
        global,
        now: () => clock,
        setTimeout: (fn) => {
          timers.push(fn);
          return 1;
        },
        onError: (e) => errors.push(e),
        ...extra,
      });
    const attach = () => {
      global.BugseeBridge = { post: (raw) => void posted.push(raw) };
    };
    return {
      global,
      make,
      attach,
      posted,
      errors,
      timers,
      tick: (ms: number) => {
        clock += ms;
      },
    };
  };

  it('delivers held rows from the retry timer when the page never posts again', () => {
    const t = setup();
    const bridge = t.make();
    bridge.post('a');
    t.attach();
    t.timers.shift()?.();
    expect(t.posted).toEqual(['a']);
  });

  it('keeps retrying until the sink appears, and gives up quietly after the limit', () => {
    const t = setup();
    const bridge = t.make();
    bridge.post('a');
    for (let i = 0; i < 40; i += 1) {
      t.timers.shift()?.();
    }
    expect(t.timers).toHaveLength(0);
    expect(t.errors).toEqual([]);
    expect(bridge.available).toBe(false);
  });

  it('a late attach after 1 s flushes everything', () => {
    const t = setup();
    const bridge = t.make();
    bridge.post('a');
    bridge.post('b');
    t.tick(1000);
    t.attach();
    bridge.post('c');
    expect(t.posted).toEqual(['a', 'b', 'c']);
    expect(t.errors).toEqual([]);
  });

  it('a late attach after 6 s sends only fresh rows and reports the drop count once, as a non-error', () => {
    const t = setup();
    const bridge = t.make();
    bridge.post('old1');
    bridge.post('old2');
    t.tick(6000);
    bridge.post('fresh');
    t.attach();
    bridge.post('now');
    bridge.post('later');
    expect(t.posted).toEqual(['fresh', 'now', 'later']);
    expect(t.errors).toEqual([{ kind: 'stale_rows_dropped', count: 2 }]);
  });

  it('a report and a secure held past 6 s still reach a late sink; a capture row of the same age does not', () => {
    const t = setup();
    const bridge = t.make();
    const report = '{"b":2,"k":"report","t":"crash"}';
    const secure = '{"b":2,"k":"secure","s":1,"p":"[]"}';
    bridge.post(report);
    bridge.post(secure);
    bridge.post('{"b":2,"k":"entry"}');
    t.tick(6000);
    t.attach();
    bridge.post('now');
    expect(t.posted).toEqual([report, secure, 'now']);
    expect(t.errors).toEqual([{ kind: 'stale_rows_dropped', count: 1 }]);
  });

  it('a held input row is dropped after 1 s and counted in stale_rows_dropped, while a network row of the same age (3 s) still reaches the sink', () => {
    const t = setup();
    const bridge = t.make();
    const input = '{"b":2,"k":"entry","t":"input","s":1,"p":"x"}';
    const network = '{"b":2,"k":"entry","t":"network","s":2,"p":"x"}';
    bridge.post(input);
    bridge.post(network);
    t.tick(3000);
    t.attach();
    bridge.post('now');
    expect(t.posted).toEqual([network, 'now']);
    expect(t.errors).toEqual([{ kind: 'stale_rows_dropped', count: 1 }]);
  });

  it('a flood of reports into a full ring is told once through onError as held_rows_overflow, and the oldest reports are kept', () => {
    const t = setup();
    const bridge = t.make({ maxBuffer: 2 });
    const r = (n: number): string => `{"b":2,"k":"report","t":"crash","s":${n}}`;
    bridge.post(r(1));
    bridge.post(r(2));
    bridge.post(r(3));
    bridge.post(r(4));
    expect(t.errors).toEqual([{ kind: 'held_rows_overflow' }]);
    t.attach();
    bridge.post('now');
    expect(t.posted).toEqual([r(1), r(2), 'now']);
  });

  it('a timer that cannot be set does not wedge the ring: the next post re-arms', () => {
    const t = setup();
    let fail = true;
    const timers: Array<() => void> = [];
    const bridge = createHostBridge({
      global: t.global,
      setTimeout: (fn) => {
        if (fail) {
          return false;
        }
        timers.push(fn);
        return 1;
      },
    });
    bridge.post('a');
    fail = false;
    bridge.post('b');
    expect(timers).toHaveLength(1);
  });

  it('a throwing page setTimeout is contained and reported', () => {
    const errors: unknown[] = [];
    const boom = new Error('x');
    const bridge = createHostBridge({
      global: {
        setTimeout: () => {
          throw boom;
        },
      },
      onError: (e) => errors.push(e),
    });
    expect(() => bridge.post('a')).not.toThrow();
    expect(errors).toEqual([boom]);
  });

  it('works without any setTimeout on the global', () => {
    const bridge = createHostBridge({ global: {} });
    expect(() => bridge.post('a')).not.toThrow();
  });

  it('uses the realm setTimeout by default', () => {
    const scheduled: number[] = [];
    const bridge = createHostBridge({
      global: { setTimeout: (_fn: () => void, ms: number) => scheduled.push(ms) },
    });
    bridge.post('a');
    expect(scheduled).toEqual([250]);
  });

  it('a stamped row keeps the nonce of the bridge that held it, across bridges sharing a ring', () => {
    const t = setup();
    const ring = createPendingRing();
    const first = t.make({ ring, nonce: 'one' });
    first.post('{"b":2,"k":"hello"}');
    first.end();
    const second = t.make({ ring, nonce: 'two' });
    second.post('{"b":2,"k":"hello"}');
    t.attach();
    second.post('{"b":2,"k":"entry"}');
    expect(t.posted.map((r) => /"n":"(\w+)"/.exec(r)?.[1])).toEqual(['one', 'two', 'two']);
  });

  it('classifies a row BEFORE stamping it and hands the ring that class, never the stamped text to inspect (#859)', () => {
    const t = setup();
    const real = createPendingRing();
    const pushes: Array<{ raw: string; kind: string | undefined }> = [];
    const ring = {
      get size() {
        return real.size;
      },
      beginSession: (key: string) => real.beginSession(key),
      push: (
        session: ReturnType<typeof real.beginSession>,
        raw: string,
        at: number | undefined,
        rowClass?: { kind: string },
      ) => {
        pushes.push({ raw, kind: rowClass?.kind });
        return real.push(session, raw, at, rowClass as never);
      },
      endSession: (session: ReturnType<typeof real.beginSession>) => real.endSession(session),
      take: (now: number | undefined, limit?: number) => real.take(now, limit),
      countUpTo: (limit: number) => real.countUpTo(limit),
    };
    const bridge = t.make({ ring, nonce: 'NONCE-X' });
    bridge.post('{"b":2,"k":"hello"}');
    bridge.post('{"b":2,"k":"entry","t":"input","s":1}');
    bridge.post('{"b":2,"k":"entry","t":"log","s":2}');
    expect(pushes.map((p) => p.kind)).toEqual(['hello', 'input', 'row']);
    expect(pushes[0]?.raw).toContain('"n":"NONCE-X"'); // what is held is stamped; the class came from the unstamped row
  });

  it('end() drops the stopped session rows, keeps hello/bye, and silences its retry', () => {
    const t = setup();
    const ring = createPendingRing();
    const bridge = t.make({ ring });
    bridge.post('{"b":2,"k":"hello"}');
    bridge.post('{"b":2,"k":"entry"}');
    bridge.post('{"b":2,"k":"bye"}');
    bridge.end();
    t.attach();
    t.timers.shift()?.();
    expect(t.posted).toEqual([]);
    expect(ring.size).toBe(2);
    bridge.post('{"b":2,"k":"entry"}'); // a stale handle posting after end: delivered or held, never re-arming
    expect(t.timers).toHaveLength(0);
  });

  it('after a relaunch the new bridge flushes leftovers then its own rows, in session order', () => {
    const t = setup();
    const ring = createPendingRing();
    const first = t.make({ ring });
    first.post('{"b":2,"k":"hello","i":1}');
    first.post('{"b":2,"k":"entry","i":1}');
    first.post('{"b":2,"k":"bye"}');
    first.end();
    const second = t.make({ ring });
    second.post('{"b":2,"k":"hello","i":2}');
    t.attach();
    for (const fire of t.timers.splice(0)) {
      fire();
    }
    expect(t.posted).toEqual([
      '{"b":2,"k":"hello","i":1}',
      '{"b":2,"k":"bye"}',
      '{"b":2,"k":"hello","i":2}',
    ]);
  });

  it('each bridge starts its own session on a shared ring: ending one never drops an earlier session', () => {
    const t = setup();
    const ring = createPendingRing();
    const first = t.make({ ring });
    first.post('{"b":2,"k":"entry","i":"A"}');
    const second = t.make({ ring });
    second.post('{"b":2,"k":"entry","i":"B"}');
    second.end();
    t.attach();
    t.make({ ring }).post('{"b":2,"k":"entry","i":"C"}');
    expect(t.posted).toEqual(['{"b":2,"k":"entry","i":"A"}', '{"b":2,"k":"entry","i":"C"}']);
  });

  it('a duplicate or late end() from a stopped bridge never touches a newer session', () => {
    const t = setup();
    const ring = createPendingRing();
    const old = t.make({ ring });
    old.end();
    const fresh = t.make({ ring });
    fresh.post('{"b":2,"k":"hello"}');
    fresh.post('{"b":2,"k":"entry","i":"B"}');
    old.post('{"b":2,"k":"bye","from":"old"}'); // a stale handle: nothing is held for it
    old.end();
    old.end();
    t.attach();
    fresh.post('{"b":2,"k":"entry","i":"C"}');
    expect(t.posted).toEqual([
      '{"b":2,"k":"hello"}',
      '{"b":2,"k":"entry","i":"B"}',
      '{"b":2,"k":"entry","i":"C"}',
    ]);
  });

  it('a stopped bridge with a sink sends straight through without flushing the shared ring', () => {
    const t = setup();
    const ring = createPendingRing();
    const old = t.make({ ring, nonce: 'old' });
    old.end();
    const fresh = t.make({ ring, nonce: 'new' });
    fresh.post('{"b":2,"k":"entry","i":"B"}');
    t.attach();
    old.post('{"b":2,"k":"bye"}');
    expect(t.posted).toEqual(['{"n":"old","b":2,"k":"bye"}']);
    expect(ring.size).toBe(1);
  });

  it('rows held under one declared transport are never handed to a bridge of another transport', () => {
    const t = setup();
    const ring = createPendingRing();
    const declared = t.make({ ring, transport: 'android', nonce: 'secret' });
    declared.post('{"b":2,"k":"hello"}');
    declared.end();
    const probing = t.make({ ring });
    t.attach();
    probing.post('{"b":2,"k":"entry"}');
    expect(t.posted).toEqual(['{"b":2,"k":"entry"}']);
    expect(JSON.stringify(t.posted)).not.toContain('secret');
  });

  it('rows held under the same declared transport are still delivered across a relaunch', () => {
    const t = setup();
    const ring = createPendingRing();
    const first = t.make({ ring, transport: 'android' });
    first.post('{"b":2,"k":"hello"}');
    first.end();
    const second = t.make({ ring, transport: 'android' });
    t.attach();
    second.post('{"b":2,"k":"entry"}');
    expect(t.posted).toHaveLength(2);
  });

  it('a row is aged by how long it was HELD, not by its own ts: a back-dated row posts, a long-held one does not', () => {
    const t = setup();
    const bridge = t.make();
    bridge.post(
      '{"b":2,"k":"entry","t":"network","ts":1,"mono":1,"o":1,"red":false,"p":{"kind":"back-dated"}}',
    );
    t.attach();
    bridge.post('{"b":2,"k":"entry","i":"now"}');
    expect(t.posted).toHaveLength(2);
    expect(t.errors).toEqual([]);
  });

  it('a blackout row is never aged out', () => {
    const t = setup();
    const bridge = t.make();
    bridge.post('{"b":2,"k":"blackout","a":true}');
    t.tick(60_000);
    t.attach();
    bridge.post('{"b":2,"k":"entry"}');
    expect(t.posted[0]).toBe('{"b":2,"k":"blackout","a":true}');
  });

  it('a page that makes Date.now throw or answer NaN cannot throw out of post nor age rows out', () => {
    const t = setup();
    let mode: 'ok' | 'throw' | 'nan' = 'ok';
    const bridge = createHostBridge({
      global: t.global,
      now: () => {
        if (mode === 'throw') {
          throw new Error('hostile');
        }
        return mode === 'nan' ? Number.NaN : 100;
      },
      setTimeout: () => 1,
    });
    bridge.post('{"b":2,"k":"entry","i":1}');
    mode = 'throw';
    expect(() => bridge.post('{"b":2,"k":"entry","i":2}')).not.toThrow();
    mode = 'nan';
    expect(() => bridge.post('{"b":2,"k":"entry","i":3}')).not.toThrow();
    t.attach();
    bridge.post('{"b":2,"k":"entry","i":4}');
    expect(t.posted).toHaveLength(4);
  });

  it('a row stamped while the clock fails is of unknown age and is never aged out; a failing clock at flush ages nothing; a readable clock still ages the rest', () => {
    const t = setup();
    let reading: number | 'throw' | 'nan' = 0;
    const bridge = createHostBridge({
      global: t.global,
      now: () => {
        if (reading === 'throw') throw new Error('hostile');
        return reading === 'nan' ? Number.NaN : reading;
      },
      setTimeout: () => 1,
    });
    bridge.post('{"b":2,"k":"entry","i":"known"}'); // stamped at 0
    reading = 'throw';
    bridge.post('{"b":2,"k":"entry","i":"unknown"}'); // clock failed: unknown age
    reading = 'nan';
    bridge.post('{"b":2,"k":"entry","i":"nan"}');
    reading = 60_000;
    t.attach();
    bridge.post('{"b":2,"k":"entry","i":"now"}');
    const sent = t.posted.join('\n');
    expect(sent).not.toContain('"known"'); // 60 s old: aged out
    expect(sent).toContain('"unknown"');
    expect(sent).toContain('"nan"');
    expect(sent).toContain('"now"');
  });

  it('while the clock cannot be read at flush time nothing is aged', () => {
    const t = setup();
    let reading: number | 'throw' = 0;
    const bridge = createHostBridge({
      global: t.global,
      now: () => {
        if (reading === 'throw') throw new Error('hostile');
        return reading;
      },
      setTimeout: () => 1,
    });
    bridge.post('{"b":2,"k":"entry","i":"old"}');
    reading = 'throw';
    t.attach();
    bridge.post('{"b":2,"k":"entry","i":"now"}');
    expect(t.posted.join('\n')).toContain('"old"');
  });

  it('the default clock is the Date.now pinned at load: a page replacing it afterwards does not steer the age', () => {
    const t = setup();
    const bridge = createHostBridge({ global: t.global, setTimeout: () => 1 });
    bridge.post('{"b":2,"k":"entry","i":"fresh"}');
    const spy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    try {
      t.attach();
      bridge.post('{"b":2,"k":"entry","i":"now"}');
    } finally {
      spy.mockRestore();
    }
    expect(t.posted.join('\n')).toContain('"fresh"'); // the replaced clock said 60 s: the pinned one knows it is fresh
  });

  it('a setTimeout getter that throws is not read at construction: creating the bridge and posting never throw, and the error reaches onError', () => {
    const errors: unknown[] = [];
    const global = {
      get setTimeout(): never {
        throw new Error('hostile getter');
      },
    } as unknown as { BugseeBridge?: { post(raw: string): void } };
    let bridge: ReturnType<typeof createHostBridge> | undefined;
    expect(() => {
      bridge = createHostBridge({ global, onError: (e) => errors.push(e) });
    }).not.toThrow();
    expect(() => bridge?.post('{"b":2,"k":"entry"}')).not.toThrow();
    expect(errors.length).toBeGreaterThan(0);
    const posted: string[] = [];
    global.BugseeBridge = { post: (r) => void posted.push(r) };
    bridge?.post('{"b":2,"k":"entry","i":2}');
    expect(posted).toHaveLength(2); // the held row still leaves with the next post
  });

  it('a global without setTimeout holds rows and sets no timer (no error)', () => {
    const errors: unknown[] = [];
    const global: { BugseeBridge?: { post(raw: string): void } } = {};
    const bridge = createHostBridge({ global, onError: (e) => errors.push(e) });
    expect(() => bridge.post('{"b":2,"k":"entry"}')).not.toThrow();
    expect(errors).toEqual([]);
  });

  it('a retry that fires from inside a flush does not flush again: sessions never interleave, and the rest still leaves', () => {
    const t = setup();
    const ring = createPendingRing();
    const first = t.make({ ring });
    first.post('{"b":2,"k":"report","t":"crash","i":"a1"}'); // reports survive a stop
    first.post('{"b":2,"k":"report","t":"crash","i":"a2"}');
    first.end();
    const second = t.make({ ring });
    second.post('{"b":2,"k":"entry","i":"b1"}');
    expect(t.timers.length).toBeGreaterThan(1);
    let reentered = false;
    t.global.BugseeBridge = {
      post: (raw) => {
        t.posted.push(raw);
        if (!reentered) {
          reentered = true;
          for (const fire of t.timers.splice(0)) {
            fire(); // the page's timers run synchronously from inside the sink
          }
        }
      },
    };
    second.post('{"b":2,"k":"entry","i":"b2"}');
    const order = t.posted.map((r) => (JSON.parse(r) as { i: string }).i);
    expect(order).toEqual(['a1', 'a2', 'b1', 'b2']);
  });

  it('a rejected nested flush leaves a timer for the rows still held (a page timer fired synchronously by the sink)', () => {
    const t = setup();
    const bridge = t.make();
    bridge.post('{"b":2,"k":"entry","i":1}');
    let reentered = false;
    t.global.BugseeBridge = {
      post: (raw) => {
        t.posted.push(raw);
        if (!reentered) {
          reentered = true;
          bridge.post('{"b":2,"k":"entry","i":2}'); // held (flushing), arms a timer
          for (const fire of t.timers.splice(0)) {
            fire(); // the page runs it at once: its nested flush is refused
          }
        }
      },
    };
    bridge.post('{"b":2,"k":"entry","i":3}');
    expect(t.timers.length).toBeGreaterThan(0); // the rows left behind are not stranded
  });

  it('a setTimeout getter that throws on every arm is reported once per bridge', () => {
    const errors: unknown[] = [];
    const global = {
      get setTimeout(): never {
        throw new Error('hostile getter');
      },
    } as unknown as { BugseeBridge?: { post(raw: string): void } };
    const bridge = createHostBridge({ global, onError: (e) => errors.push(e) });
    for (let i = 0; i < 10; i += 1) {
      bridge.post('{"b":2,"k":"entry"}');
    }
    expect(errors).toHaveLength(1);
  });

  it('gives up after exactly 40 timers for the life of the bridge, and a later post does not restart it', () => {
    const t = setup();
    const bridge = t.make();
    bridge.post('a');
    let fired = 0;
    while (t.timers.length > 0) {
      t.timers.shift()?.();
      fired += 1;
    }
    expect(fired).toBe(40);
    bridge.post('b');
    expect(t.timers).toHaveLength(0);
  });

  it('several posts while a timer is pending schedule one', () => {
    const t = setup();
    const bridge = t.make();
    bridge.post('a');
    bridge.post('b');
    bridge.post('c');
    expect(t.timers).toHaveLength(1);
  });

  it('a timer that was set but never fires is replaced once it is long overdue', () => {
    const t = setup();
    const bridge = t.make();
    bridge.post('a');
    t.tick(1001);
    bridge.post('b');
    expect(t.timers).toHaveLength(2);
    t.tick(10);
    bridge.post('c');
    expect(t.timers).toHaveLength(2);
  });

  it('a timer seam that answers undefined or false leaves the next post free to try again', () => {
    for (const answer of [undefined, false]) {
      const t = setup();
      let calls = 0;
      const bridge = createHostBridge({
        global: t.global,
        setTimeout: () => {
          calls += 1;
          return answer;
        },
      });
      bridge.post('a');
      bridge.post('b');
      expect(calls).toBe(2);
    }
  });

  it('a timer that fires synchronously does not wedge the retry', () => {
    const t = setup();
    let calls = 0;
    const bridge = createHostBridge({
      global: t.global,
      setTimeout: (fn) => {
        calls += 1;
        if (calls === 1) {
          fn(); // re-arms from inside the call
        }
        return 1;
      },
    });
    bridge.post('a');
    expect(calls).toBe(2);
    bridge.post('b');
    expect(calls).toBe(2); // a timer is pending: no third
  });

  it('a sink that re-enters post during a flush does not interleave: the new row waits its turn', () => {
    const t = setup();
    const ring = createPendingRing();
    const bridge = t.make({ ring });
    bridge.post('{"b":2,"k":"entry","i":1}');
    bridge.post('{"b":2,"k":"entry","i":2}');
    let reentered = false;
    t.global.BugseeBridge = {
      post: (raw) => {
        t.posted.push(raw);
        if (!reentered) {
          reentered = true;
          bridge.post('{"b":2,"k":"entry","i":"re"}');
        }
      },
    };
    bridge.post('{"b":2,"k":"entry","i":3}');
    t.timers.shift()?.();
    expect(t.posted.map((r) => /"i":("?\w+"?)/.exec(r)?.[1])).toEqual(['1', '2', '"re"', '3']);
  });

  it('reports the stale drop once for a flush that spans several sessions', () => {
    const t = setup();
    const ring = createPendingRing();
    const first = t.make({ ring });
    first.post('{"b":2,"k":"entry","i":1}');
    first.end();
    const second = t.make({ ring });
    second.post('{"b":2,"k":"entry","i":2}');
    t.tick(6000);
    t.attach();
    second.post('{"b":2,"k":"entry","i":3}');
    expect(t.errors).toEqual([{ kind: 'stale_rows_dropped', count: 1 }]);
  });

  it('a sink that always throws into an onError that logs through the bridge ends: one send per row per flush', () => {
    const t = setup();
    let sends = 0;
    const ring = createPendingRing();
    let bridge: ReturnType<typeof createHostBridge>;
    bridge = createHostBridge({
      global: t.global,
      ring,
      now: () => 0,
      setTimeout: () => 1,
      onError: () => bridge.post('{"b":2,"k":"entry","i":"log"}'), // the app's onError logs; the SDK captures it and posts
    });
    bridge.post('{"b":2,"k":"entry","i":1}');
    t.global.BugseeBridge = {
      post: () => {
        sends += 1;
        if (sends > 1000) {
          throw new Error('runaway');
        }
        throw new Error('sink down');
      },
    };
    bridge.post('{"b":2,"k":"entry","i":2}');
    expect(sends).toBeLessThan(10);
  });

  it('a delayed timer replaced by an overdue re-arm does not run a second chain', () => {
    const t = setup();
    const bridge = t.make();
    bridge.post('a');
    const first = t.timers[0] as () => void;
    t.tick(1001);
    bridge.post('b'); // the first timer is overdue: replaced
    first(); // the delayed original finally fires: it is stale and must do nothing
    expect(t.timers).toHaveLength(2);
    t.timers[1]?.();
    expect(t.timers).toHaveLength(3);
  });

  it('ordinary rows never evict a held blackout or hello', () => {
    const t = setup();
    const ring = createPendingRing(4);
    const bridge = t.make({ ring });
    bridge.post('{"b":2,"k":"hello"}');
    bridge.post('{"b":2,"k":"blackout","a":true}');
    for (let i = 0; i < 20; i += 1) {
      bridge.post(`{"b":2,"k":"entry","i":${i}}`);
    }
    t.attach();
    bridge.post('{"b":2,"k":"entry","i":"x"}');
    const kinds = t.posted.map((r) => (JSON.parse(r) as { k: string }).k);
    expect(kinds.slice(0, 2)).toEqual(['hello', 'blackout']);
  });

  it('rows pushed during a retry flush (a failing sink whose onError logs) are re-armed, not stranded', () => {
    const t = setup();
    let bridge: ReturnType<typeof createHostBridge>;
    let sends = 0;
    bridge = t.make({
      onError: () => bridge.post('{"b":2,"k":"entry","i":"log"}'),
    });
    bridge.post('{"b":2,"k":"entry","i":1}');
    t.global.BugseeBridge = {
      post: () => {
        sends += 1;
        throw new Error('down');
      },
    };
    t.timers.shift()?.(); // the retry flushes, the sink throws, onError re-posts
    expect(sends).toBe(1);
    expect(t.timers).toHaveLength(1); // armed again for the row pushed during the flush
  });

  it('stale rows count against the flush budget, so a row pushed during the flush is not retaken', () => {
    const t = setup();
    let bridge: ReturnType<typeof createHostBridge>;
    let sends = 0;
    bridge = t.make({
      onError: () => bridge.post('{"b":2,"k":"entry","i":"log"}'),
    });
    bridge.post('{"b":2,"k":"entry","i":"stale"}');
    t.tick(6000);
    bridge.post('{"b":2,"k":"entry","i":"fresh"}');
    t.global.BugseeBridge = {
      post: () => {
        sends += 1;
        throw new Error('down');
      },
    };
    t.timers.pop()?.(); // the newest chain (the first was replaced when it went overdue)
    expect(sends).toBe(2); // the fresh row, then the row its failure logged (sent by the post the drop report makes), nothing retaken inside the flush
  });

  it('post never throws and a page that broke String.prototype.startsWith does not stop stamping (the methods are pinned at load)', () => {
    const t = setup();
    const bridge = t.make({ nonce: 'n' });
    const spy = vi.spyOn(String.prototype, 'startsWith').mockImplementation(() => {
      throw new Error('hostile');
    });
    try {
      expect(() => bridge.post('{"b":2,"k":"entry"}')).not.toThrow(); // held
      t.attach();
      expect(() => bridge.post('{"b":2,"k":"entry","i":2}')).not.toThrow(); // direct
    } finally {
      spy.mockRestore();
    }
    expect(t.posted.map((r) => (JSON.parse(r) as { n: string }).n)).toEqual(['n', 'n']);
    expect(t.errors).toEqual([]);
  });

  it('a stamp that cannot be applied is reported once through onError and the row is not sent unstamped', () => {
    const t = setup();
    const bridge = t.make({ nonce: 10n as unknown as string }); // a nonce JSON cannot serialize: the stamp throws
    expect(() => bridge.post('{"b":2,"k":"entry"}')).not.toThrow(); // held
    t.attach();
    expect(() => bridge.post('{"b":2,"k":"entry","i":2}')).not.toThrow(); // direct
    expect(t.posted).toEqual([]); // nothing unstamped reaches the sink
    expect(t.errors).toHaveLength(1); // told once, however many posts fail
  });

  it('rows left behind by a flush with the sink present are delivered even after the late-attach tries are spent', () => {
    const t = setup();
    let bridge: ReturnType<typeof createHostBridge>;
    let fail = true;
    let logOnce = true;
    bridge = t.make({
      onError: () => {
        if (logOnce) {
          logOnce = false;
          bridge.post('{"b":2,"k":"entry","i":"log"}');
        }
      },
    });
    bridge.post('{"b":2,"k":"entry","i":1}');
    while (t.timers.length > 0) {
      t.timers.shift()?.(); // all 40 late-attach tries, no sink
    }
    t.global.BugseeBridge = {
      post: (raw) => {
        if (fail) {
          fail = false;
          throw new Error('down once');
        }
        t.posted.push(raw);
      },
    };
    bridge.post('{"b":2,"k":"blackout","a":true}'); // flush: the sink throws once, onError logs (held), the blackout queues behind it
    for (let i = 0; i < 5 && t.timers.length > 0; i += 1) {
      t.timers.shift()?.();
    }
    const kinds = t.posted.map((r) => (JSON.parse(r) as { k: string }).k);
    expect(kinds).toContain('blackout');
    expect(t.posted.join('')).toContain('"log"');
  });

  it('a sink that keeps failing into a logging onError cannot spin the leftover retry forever', () => {
    const t = setup();
    let bridge: ReturnType<typeof createHostBridge>;
    bridge = t.make({ onError: () => bridge.post('{"b":2,"k":"entry","i":"log"}') });
    t.attach();
    t.global.BugseeBridge = {
      post: () => {
        throw new Error('down');
      },
    };
    bridge.post('{"b":2,"k":"entry","i":1}');
    let fired = 0;
    while (t.timers.length > 0 && fired < 1000) {
      t.timers.shift()?.();
      fired += 1;
    }
    expect(fired).toBeLessThan(1000);
  });

  it('the ended-flush tail leaves a REPLACEMENT session rows (another transport, no sink yet) for its own bridge', () => {
    const t = setup();
    const ring = createPendingRing();
    let a: ReturnType<typeof createHostBridge>;
    let b: ReturnType<typeof createHostBridge> | undefined;
    a = t.make({
      ring,
      transport: 'android',
      onError: () => {
        if (b === undefined) {
          a.post('{"b":2,"k":"bye"}');
          a.end(); // the host stops the client from its error handler...
          b = t.make({ ring, transport: 'webkit' }); // ...and launches another on a transport whose sink is absent
          b.post('{"b":2,"k":"hello","session":"B"}');
        }
      },
    });
    a.post('{"b":2,"k":"hello","session":"A"}');
    a.post('{"b":2,"k":"entry","i":1}');
    let n = 0;
    t.global.BugseeBridge = {
      post: (raw) => {
        n += 1;
        if (n === 2) throw new Error('down'); // the entry: onError stops A and starts B mid-flush
        t.posted.push(raw);
      },
    };
    t.timers.shift()?.();
    const kinds = t.posted.map(
      (r) =>
        `${(JSON.parse(r) as { k: string }).k}:${(JSON.parse(r) as { session?: string }).session ?? ''}`,
    );
    expect(kinds).toEqual(['hello:A']); // B's hello never crossed A's sink (A's own bye was dropped when B, another transport, began)
    expect(ring.size).toBe(1); // B's hello is still held, for B's own sink
    expect(ring.take(0)?.rows.get(0)).toContain('"session":"B"');
  });

  it('end() returns when its rows are held behind a newer session, which delivers them later (#909)', () => {
    const t = setup();
    const ring = createPendingRing();
    const older = t.make({ ring });
    const newer = t.make({ ring });
    newer.post('{"b":2,"k":"hello","session":"B"}');
    older.post('{"b":2,"k":"bye","session":"A"}'); // behind the newer session's row: the older bridge cannot take it
    t.attach();
    expect(() => older.end()).not.toThrow();
    expect(t.posted).toEqual([]);
    expect(ring.size).toBe(2);
    newer.post('{"b":2,"k":"entry","session":"B"}');
    expect(t.posted).toEqual([
      '{"b":2,"k":"hello","session":"B"}',
      '{"b":2,"k":"bye","session":"A"}',
      '{"b":2,"k":"entry","session":"B"}',
    ]);
  });

  it('a stop from inside onError during a flush still delivers the bye held behind the rest', () => {
    const t = setup();
    const ring = createPendingRing();
    let bridge: ReturnType<typeof createHostBridge>;
    let stopped = false;
    bridge = t.make({
      ring,
      onError: () => {
        if (!stopped) {
          stopped = true;
          bridge.post('{"b":2,"k":"bye"}');
          bridge.end();
        }
      },
    });
    bridge.post('{"b":2,"k":"hello"}');
    bridge.post('{"b":2,"k":"entry","i":1}');
    let n = 0;
    t.global.BugseeBridge = {
      post: (raw) => {
        n += 1;
        if (n === 2) {
          throw new Error('down'); // the entry: onError stops the client mid-flush
        }
        t.posted.push(raw);
      },
    };
    t.timers.shift()?.();
    expect(t.posted.map((r) => (JSON.parse(r) as { k: string }).k)).toEqual(['hello', 'bye']);
    expect(ring.size).toBe(0);
  });

  it('a post whose flush ended its own session (onError stopped it and another transport began) does not hold the row for the NEW session (#843)', () => {
    const t = setup();
    const ring = createPendingRing();
    const globalB: { webkit?: unknown } = {};
    const gotB: string[] = [];
    let a: ReturnType<typeof createHostBridge>;
    let b: ReturnType<typeof createHostBridge> | undefined;
    a = t.make({
      ring,
      transport: 'android',
      onError: () => {
        if (b === undefined) {
          a.end();
          b = createHostBridge({ global: globalB, ring, transport: 'webkit', now: () => 0 });
          b.post('{"b":2,"k":"hello","session":"B"}'); // B has no sink yet: its hello is held
        }
      },
    });
    a.post('{"b":2,"k":"hello","session":"A"}'); // held: no sink yet
    let n = 0;
    t.global.BugseeBridge = {
      post: (raw) => {
        n += 1;
        if (n === 1) throw new Error('down'); // the first row of the flush: onError ends A and begins B
        t.posted.push(raw);
      },
    };
    a.post('{"b":2,"k":"entry","i":"X"}'); // flushes, A ends inside it, then this row must not wait in the ring
    globalB.webkit = {
      messageHandlers: { BugseeBridge: { postMessage: (r: string) => gotB.push(r) } },
    };
    (b as ReturnType<typeof createHostBridge>).post('{"b":2,"k":"entry","i":"Y"}');
    expect(gotB.join('')).not.toContain('"i":"X"'); // A's row never crossed B's transport
    expect(gotB.join('')).toContain('"session":"B"');
    expect(t.posted.join('')).toContain('"i":"X"'); // it went out through A's own sink, as an ended session's post does
  });

  it("a stop from onError during the first send of a post's flush: the in-flight row crosses BEFORE the session's bye (#843)", () => {
    const t = setup();
    const ring = createPendingRing();
    let a: ReturnType<typeof createHostBridge>;
    let stopped = false;
    a = t.make({
      ring,
      onError: () => {
        if (!stopped) {
          stopped = true;
          a.post('{"b":2,"k":"bye"}');
          a.end();
        }
      },
    });
    a.post('{"b":2,"k":"hello"}'); // held: no sink yet
    let n = 0;
    t.global.BugseeBridge = {
      post: (raw) => {
        n += 1;
        if (n === 1) throw new Error('down'); // the first send of the flush: onError stops the session
        t.posted.push(raw);
      },
    };
    a.post('{"b":2,"k":"entry","i":"X"}');
    expect(t.posted.map((r) => (JSON.parse(r) as { k: string }).k)).toEqual(['entry', 'bye']);
  });

  it('two held rows, the FIRST send fails and onError stops the session: the rest of the batch, then the in-flight row, then the bye (#843)', () => {
    const t = setup();
    const ring = createPendingRing();
    let a: ReturnType<typeof createHostBridge>;
    let stopped = false;
    a = t.make({
      ring,
      onError: () => {
        if (!stopped) {
          stopped = true;
          a.post('{"b":2,"k":"bye"}'); // held while the flush runs
          a.end();
        }
      },
    });
    a.post('{"b":2,"k":"hello"}');
    a.post('{"b":2,"k":"entry","i":"H2"}'); // two rows held, no sink yet
    let n = 0;
    t.global.BugseeBridge = {
      post: (raw) => {
        n += 1;
        if (n === 1) throw new Error('down'); // the FIRST held row (hello) fails: onError stops the session
        t.posted.push(raw);
      },
    };
    a.post('{"b":2,"k":"entry","i":"X"}');
    expect(
      t.posted.map((r) => {
        const m = JSON.parse(r) as { k: string; i?: string };
        return m.i ?? m.k;
      }),
    ).toEqual(['H2', 'X', 'bye']);
  });

  it('end() delivers a held bye at once when the sink has appeared since, and holds it otherwise', () => {
    const t = setup();
    const ring = createPendingRing();
    const bridge = t.make({ ring });
    bridge.post('{"b":2,"k":"hello"}');
    bridge.post('{"b":2,"k":"bye"}');
    t.attach();
    bridge.end();
    expect(t.posted.map((r) => (JSON.parse(r) as { k: string }).k)).toEqual(['hello', 'bye']);
    const other = t.make({ ring: createPendingRing() });
    t.global.BugseeBridge = undefined;
    other.post('{"b":2,"k":"bye"}');
    other.end();
    expect(t.posted).toHaveLength(2);
  });
  describe('a relaunch on the same transport from inside onError, mid-flush (#863)', () => {
    type Bridge = ReturnType<typeof createHostBridge>;
    const hello = (who: string): string => `{"b":2,"k":"hello","i":"hello${who}"}`;
    const row = (i: string): string => `{"b":2,"k":"entry","i":"${i}"}`;
    const byeRow = (who: string): string => `{"b":2,"k":"bye","i":"bye${who}"}`;
    const id = (raw: string): string => (JSON.parse(raw) as { i: string }).i;

    /** A sink that records every row it accepts and throws for the ids in `fail`. */
    const failingSink = (t: ReturnType<typeof setup>, fail: string[]): void => {
      t.global.BugseeBridge = {
        post: (raw) => {
          if (fail.includes(id(raw))) throw new Error(`down ${id(raw)}`);
          t.posted.push(raw);
        },
      };
    };

    /** A client over a shared ring whose onError stops it and launches the next one, as a host would. */
    const relaunching = (
      t: ReturnType<typeof setup>,
      names: string[],
      extra: Parameters<typeof createHostBridge>[0] & { onLaunch?: (b: Bridge) => void } = {},
    ) => {
      const ring = createPendingRing();
      let current: Bridge;
      let who = names.shift() as string;
      const launch = (): void => {
        current = t.make({
          ring,
          ...extra,
          onError: () => {
            const next = names.shift();
            if (next === undefined) return;
            current.post(byeRow(who));
            current.end();
            who = next;
            launch();
            current.post(hello(who));
            extra.onLaunch?.(current);
          },
        });
      };
      launch();
      return { ring, current: () => current };
    };

    it('the old session finishes, bye included, before the new hello (flush from a retry timer)', () => {
      const t = setup();
      const c = relaunching(t, ['A', 'B']);
      c.current().post(hello('A'));
      c.current().post(row('a1'));
      c.current().post(row('a2'));
      c.current().post(row('a3'));
      failingSink(t, ['a1']);
      t.timers.shift()?.();
      expect(t.posted.map(id)).toEqual(['helloA', 'a2', 'a3', 'byeA', 'helloB']);
      expect(c.ring.size).toBe(0);
    });

    it('the row whose post started the flush also crosses before the new hello, and the new rows after it', () => {
      const t = setup();
      const c = relaunching(t, ['A', 'B'], { onLaunch: (b) => b.post(row('b1')) });
      const a = (): Bridge => c.current();
      a().post(hello('A'));
      a().post(row('a1'));
      a().post(row('a2'));
      failingSink(t, ['a1']);
      a().post(row('x'));
      c.current().post(row('b2'));
      expect(t.posted.map(id)).toEqual(['helloA', 'a2', 'x', 'byeA', 'helloB', 'b1', 'b2']);
      expect(c.ring.size).toBe(0);
    });

    it('holds when the only row left behind is the one whose post started the flush', () => {
      const t = setup();
      const c = relaunching(t, ['A', 'B']);
      c.current().post(row('a1'));
      failingSink(t, ['a1']);
      c.current().post(row('x'));
      expect(t.posted.map(id)).toEqual(['x', 'byeA', 'helloB']);
    });

    it('holds when every send keeps failing into another relaunch', () => {
      const t = setup();
      const c = relaunching(t, ['A', 'B', 'C']);
      c.current().post(hello('A'));
      c.current().post(row('a1'));
      c.current().post(row('a2'));
      c.current().post(row('a3'));
      failingSink(t, ['a1', 'a2']);
      t.timers.shift()?.();
      expect(t.posted.map(id)).toEqual(['helloA', 'a3', 'byeA', 'helloB', 'byeB', 'helloC']);
      expect(c.ring.size).toBe(0);
    });

    it('a new client that stops again at once still sends its hello and bye after the old session', () => {
      const t = setup();
      const c = relaunching(t, ['A', 'B'], {
        onLaunch: (b) => {
          b.post(byeRow('B'));
          b.end();
        },
      });
      c.current().post(row('a1'));
      c.current().post(row('a2'));
      failingSink(t, ['a1']);
      t.timers.shift()?.();
      expect(t.posted.map(id)).toEqual(['a2', 'byeA', 'helloB', 'byeB']);
      expect(c.ring.size).toBe(0);
    });

    it('a relaunch from the stale-rows diagnostic waits for the in-flight row and the bye', () => {
      const t = setup();
      const c = relaunching(t, ['A', 'B']);
      c.current().post(row('old'));
      t.tick(60_000);
      c.current().post(hello('A'));
      t.attach();
      c.current().post(row('x'));
      // `x` after A's `bye` is how a stop from this diagnostic already behaves without a relaunch (the report runs before the in-flight row is
      // sent); what this pins is that B's hello waits for that row too.
      expect(t.posted.map(id)).toEqual(['helloA', 'byeA', 'x', 'helloB']);
    });

    it('a host that guards re-entry: the chain is bounded by the old rows, and no relaunch is nested inside another', () => {
      const t = setup();
      const ring = createPendingRing();
      let launches = 0;
      let busy = false;
      let nested = 0;
      let current: Bridge | undefined;
      const launch = (): void => {
        launches += 1;
        const who = String(launches);
        current = t.make({
          ring,
          onError: () => {
            if (busy) {
              nested += 1;
              return;
            }
            if (launches > 50) return;
            busy = true;
            current?.end();
            launch();
            current?.post(hello(who));
            busy = false;
          },
        });
      };
      launch();
      current?.post(row('a1'));
      current?.post(row('a2'));
      let sends = 0;
      t.global.BugseeBridge = {
        post: () => {
          sends += 1;
          throw new Error('always down');
        },
      };
      current?.post(row('x'));
      // One relaunch per failed old row (`a1`, `a2`, `x`), as before; each new hello fails inside the handler and is ignored by its guard.
      expect(launches).toBe(4);
      expect(sends).toBe(6);
      expect(nested).toBe(3); // the three new hellos only: the old rows' failures were held until their handler had returned
    });

    it('a failure of an old row sent on behalf of the new client is reported after the handler that launched it returned', () => {
      const t = setup();
      const ring = createPendingRing();
      const log: string[] = [];
      let a: Bridge;
      let launched = false;
      a = t.make({
        ring,
        onError: (e: unknown) => {
          log.push(`enter ${(e as Error).message}`);
          if (!launched) {
            launched = true;
            a.end();
            t.make({ ring }).post(hello('B'));
          }
          log.push('leave');
        },
      });
      a.post(row('a1'));
      a.post(row('a2'));
      a.post(row('a3'));
      failingSink(t, ['a1', 'a2', 'a3', 'x']);
      a.post(row('x'));
      expect(log).toEqual([
        'enter down a1',
        'leave',
        'enter down a2',
        'leave',
        'enter down a3',
        'leave',
        'enter down x',
        'leave',
      ]);
      expect(t.posted.map(id)).toEqual(['helloB']);
    });

    it('the in-flight row of a stopped session is dropped, and reported, when it can no longer be stamped', () => {
      const t = setup();
      const errors: string[] = [];
      let broken = false;
      const nonce = {
        toJSON: (): string => {
          if (broken) throw new Error('no stamp');
          return 'n';
        },
      };
      let a: Bridge;
      a = t.make({
        nonce: nonce as unknown as string,
        onError: (e: unknown) => {
          errors.push((e as Error).message);
          if (errors.length === 1) {
            a.end();
            broken = true;
          }
        },
      });
      a.post(row('a1'));
      failingSink(t, ['a1']);
      a.post(row('x'));
      expect(t.posted).toEqual([]);
      expect(errors).toEqual(['down a1', 'no stamp']);
    });

    /**
     * A sink that stops the NEW bridge (B) and launches another (C) while it accepts `a2`, a row B is sending on the old bridge's behalf. Returns
     * what left through B's sink (with A's) and what left through C's.
     */
    const stopWhileFinishing = (
      t: ReturnType<typeof setup>,
      transportC: 'android' | 'webkit',
    ): { android: string[]; webkit: string[] } => {
      const ring = createPendingRing();
      const webkit: string[] = [];
      let a: Bridge;
      let b: Bridge | undefined;
      let c: Bridge | undefined;
      a = t.make({
        ring,
        transport: 'android',
        onError: () => {
          if (b === undefined) {
            a.post(byeRow('A'));
            a.end();
            b = t.make({ ring, transport: 'android' });
            b.post(hello('B'));
          }
        },
      });
      a.post(row('a1'));
      a.post(row('a2'));
      t.global.BugseeBridge = {
        post: (raw) => {
          if (id(raw) === 'a1') throw new Error('down');
          t.posted.push(raw);
          if (id(raw) === 'a2') {
            b?.post(byeRow('B'));
            b?.end();
            c = t.make({ ring, transport: transportC });
            c.post(hello('C'));
          }
        },
      };
      for (const fire of t.timers.splice(0)) fire();
      (t.global as { webkit?: unknown }).webkit = {
        messageHandlers: { BugseeBridge: { postMessage: (r: string) => webkit.push(r) } },
      };
      c?.post(row('c1'));
      return { android: t.posted.map(id), webkit: webkit.map(id) };
    };

    it('a sink that stops the new bridge while it finishes the old one: every session is complete before the next', () => {
      const t = setup();
      expect(stopWhileFinishing(t, 'android').android).toEqual([
        'a2',
        'byeA',
        'helloB',
        'byeB',
        'helloC',
        'c1',
      ]);
    });

    it('a sink that only stops the new bridge while it finishes the old one: its row in flight still goes before its bye', () => {
      const t = setup();
      const ring = createPendingRing();
      let a: Bridge;
      let b: Bridge | undefined;
      a = t.make({
        ring,
        onError: () => {
          if (b === undefined) {
            a.post(byeRow('A'));
            a.end();
            b = t.make({ ring });
            b.post(hello('B'));
          }
        },
      });
      a.post(row('a1'));
      a.post(row('a2'));
      t.global.BugseeBridge = {
        post: (raw) => {
          if (id(raw) === 'a1') throw new Error('down');
          t.posted.push(raw);
          if (id(raw) === 'a2') {
            b?.post(byeRow('B'));
            b?.end();
          }
        },
      };
      for (const fire of t.timers.splice(0)) fire();
      expect(t.posted.map(id)).toEqual(['a2', 'byeA', 'helloB', 'byeB']);
      expect(ring.size).toBe(0);
    });

    it("a row of the stopped new bridge never leaves through the next one's sink", () => {
      const t = setup();
      const got = stopWhileFinishing(t, 'webkit');
      // C is on another transport, so beginning it drops what is still held for the others (`beginSession`): their `bye` rows. B's row in flight
      // is not held and leaves through B's own sink.
      expect(got.android).toEqual(['a2', 'helloB']);
      expect(got.webkit).toEqual(['helloC', 'c1']);
    });

    it('a stamp that fails on an old row sent on behalf of the new client is reported after the handler too', () => {
      const t = setup();
      const ring = createPendingRing();
      const log: string[] = [];
      let broken = false;
      const nonce = {
        toJSON: (): string => {
          if (broken) throw new Error('no stamp');
          return 'n';
        },
      };
      let a: Bridge;
      let launched = false;
      a = t.make({
        ring,
        nonce: nonce as unknown as string,
        onError: (e: unknown) => {
          log.push(`enter ${(e as Error).message}`);
          if (!launched) {
            launched = true;
            a.end();
            broken = true;
            t.make({ ring }).post(hello('B'));
          }
          log.push('leave');
        },
      });
      a.post(row('a1'));
      failingSink(t, ['a1']);
      a.post(row('x'));
      expect(log).toEqual(['enter down a1', 'leave', 'enter no stamp', 'leave']);
      expect(t.posted.map(id)).toEqual(['helloB']);
    });

    it('counts the rows that aged out of every session one flush takes', () => {
      const t = setup();
      const ring = createPendingRing();
      const first = t.make({ ring });
      first.post(row('old1'));
      first.post('{"b":2,"k":"report","i":"r1"}');
      const second = t.make({ ring });
      second.post(row('old2'));
      second.post('{"b":2,"k":"report","i":"r2"}');
      t.tick(60_000);
      t.attach();
      second.post(row('now'));
      expect(t.posted.map(id)).toEqual(['r1', 'r2', 'now']);
      expect(t.errors).toEqual([{ kind: 'stale_rows_dropped', count: 2 }]);
    });

    // The two tests below pin behaviour that is ACCEPTED, not wanted. Both behave the same on the code before #863.
    it('known limit: a held old `bye` that fails is reported to the new bridge, from inside its hello', () => {
      const t = setup();
      const ring = createPendingRing();
      const log: string[] = [];
      let a: Bridge;
      let launched = false;
      let launching = false;
      const onError = (who: string) => (e: unknown) => {
        log.push(`${who} ${(e as Error).message}${launching ? ' while B posts its hello' : ''}`);
        if (!launched) {
          launched = true;
          a.post(byeRow('A'));
          a.end();
          const b = t.make({ ring, onError: onError('B') });
          launching = true;
          b.post(hello('B'));
          launching = false;
        }
      };
      a = t.make({ ring, onError: onError('A') });
      a.post(row('a1'));
      a.post(row('a2'));
      failingSink(t, ['a1', 'byeA']);
      for (const fire of t.timers.splice(0)) fire();
      expect(log).toEqual(['A down a1', 'B down byeA while B posts its hello']);
      expect(t.posted.map(id)).toEqual(['a2', 'helloB']);
    });

    it('known limit: a sink that re-enters and stops the new bridge, with the old `bye` failing, puts the third hello first', () => {
      const t = setup();
      const ring = createPendingRing();
      let a: Bridge;
      let b: Bridge | undefined;
      let c: Bridge | undefined;
      a = t.make({
        ring,
        onError: () => {
          if (b === undefined) {
            a.post(byeRow('A'));
            a.end();
            b = t.make({
              ring,
              onError: () => {
                if (c === undefined) {
                  c = t.make({ ring });
                  c.post(hello('C'));
                }
              },
            });
            b.post(hello('B'));
          }
        },
      });
      a.post(row('a1'));
      a.post(row('a2'));
      t.global.BugseeBridge = {
        post: (raw) => {
          if (id(raw) === 'a1' || id(raw) === 'byeA') throw new Error('down');
          t.posted.push(raw);
          if (id(raw) === 'a2') b?.end(); // a native sink never runs page code like this
        },
      };
      for (const fire of t.timers.splice(0)) fire();
      expect(t.posted.map(id)).toEqual(['a2', 'helloC', 'helloB']);
    });

    it('rows the new client posts and then stops with are all delivered, in order, after the old session', () => {
      const t = setup();
      const c = relaunching(t, ['A', 'B'], {
        onLaunch: (b) => {
          b.post(row('b1'));
          for (let i = 0; i < 300; i += 1) b.post(row(`burst${i}`));
          b.post(byeRow('B'));
          b.end();
        },
      });
      c.current().post(row('a1'));
      c.current().post(row('a2'));
      failingSink(t, ['a1']);
      t.timers.shift()?.();
      const ids = t.posted.map(id);
      const burst = Array.from({ length: 300 }, (_, i) => `burst${i}`);
      expect(ids).toEqual(['a2', 'byeA', 'helloB', 'b1', ...burst, 'byeB']);
    });

    it('finishes rows of an earlier session and then its own, the in-flight row included, before the new hello', () => {
      const t = setup();
      const ring = createPendingRing();
      const first = t.make({ ring });
      first.post('{"b":2,"k":"report","i":"r0"}'); // survives its stop
      first.end();
      let a: Bridge;
      let b: Bridge | undefined;
      a = t.make({
        ring,
        onError: () => {
          if (b === undefined) {
            a.post(byeRow('A'));
            a.end();
            b = t.make({ ring });
            b.post(hello('B'));
          }
        },
      });
      a.post('{"b":2,"k":"report","i":"r1"}');
      t.global.BugseeBridge = {
        post: (raw) => {
          if (id(raw) === 'r0') throw new Error('down');
          t.posted.push(raw);
        },
      };
      a.post(row('x'));
      // `x` after A's `bye`: the earlier session's rows used up one take, so the `bye` leaves with A's own, as after a stop without a relaunch.
      expect(t.posted.map(id)).toEqual(['r1', 'byeA', 'x', 'helloB']);
    });

    it('a relaunch from a flush nested in the stale-rows diagnostic still sends the outer in-flight row first', () => {
      const t = setup();
      const ring = createPendingRing();
      let a: Bridge;
      let reports = 0;
      let relaunched = false;
      a = t.make({
        ring,
        onError: (e: unknown) => {
          if ((e as { kind?: string }).kind === 'stale_rows_dropped') {
            a.post(row('y')); // flushes `h`, held during the outer flush, and that send fails
          } else if (!relaunched) {
            relaunched = true;
            reports += 1;
            a.end();
            t.make({ ring }).post(hello('B'));
          }
        },
      });
      a.post(row('old'));
      t.tick(60_000);
      a.post(row('a1'));
      t.global.BugseeBridge = {
        post: (raw) => {
          if (id(raw) === 'h') throw new Error('down');
          t.posted.push(raw);
          if (id(raw) === 'a1') a.post(row('h'));
        },
      };
      a.post(row('x'));
      expect(reports).toBe(1);
      expect(t.posted.map(id)).toEqual(['a1', 'x', 'y', 'helloB']);
    });

    it('a new client whose sink is not there yet keeps its rows for its own retry', () => {
      const t = setup();
      const ring = createPendingRing();
      const other: { webkit?: unknown } = {};
      const gotB: string[] = [];
      let a: Bridge;
      let b: Bridge | undefined;
      a = t.make({
        ring,
        onError: () => {
          if (b === undefined) {
            a.end();
            b = createHostBridge({
              global: other,
              ring,
              setTimeout: (fn) => t.timers.push(fn),
              now: () => 0,
            });
            b.post(hello('B'));
          }
        },
      });
      a.post(row('a1'));
      failingSink(t, ['a1']);
      t.timers.shift()?.();
      expect(ring.size).toBe(1);
      other.webkit = {
        messageHandlers: { BugseeBridge: { postMessage: (r: string) => gotB.push(r) } },
      };
      for (const fire of t.timers.splice(0)) fire();
      expect(gotB.map(id)).toEqual(['helloB']);
    });
  });
});

describe('createHostBridge — onHeld (#840)', () => {
  it('fires once per empty to non-empty transition, not per held row, and never when a sink is attached', () => {
    const global: { BugseeBridge?: { post(raw: string): void } } = {};
    let held = 0;
    const ring = createPendingRing();
    const bridge = createHostBridge({
      global,
      ring,
      setTimeout: () => 1,
      onHeld: () => {
        held += 1;
      },
    });
    bridge.post('a');
    bridge.post('b');
    expect(held).toBe(1);
    ring.drain(0, 1000); // a pull empties it: the next held row rings again
    bridge.post('c');
    expect(held).toBe(2);
    global.BugseeBridge = { post: () => {} };
    bridge.post('d');
    expect(held).toBe(2);
  });

  it('a throwing onHeld is contained', () => {
    const bridge = createHostBridge({
      global: {},
      setTimeout: () => 1,
      onHeld: () => {
        throw new Error('x');
      },
    });
    expect(() => bridge.post('a')).not.toThrow();
  });
});

describe('createHostBridge picks the default global through the binding pinned at load (#859)', () => {
  it('does not look the bridge up on a `globalThis` the page re-pointed after load', () => {
    const real = globalThis as unknown as Record<string, unknown>;
    const looked: string[] = [];
    const decoy = new Proxy(real, {
      get(target, key) {
        looked.push(String(key));
        return Reflect.get(target, key, target);
      },
    });
    const descriptor = Object.getOwnPropertyDescriptor(real, 'globalThis') as PropertyDescriptor;
    Object.defineProperty(real, 'globalThis', { ...descriptor, value: decoy });
    try {
      createHostBridge({}).post('{}'); // the bridge is resolved lazily, on the first post
    } finally {
      Object.defineProperty(real, 'globalThis', descriptor);
    }
    expect(looked).not.toContain('BugseeBridge');
    expect(looked).not.toContain('webkit');
  });
});
