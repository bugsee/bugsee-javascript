import { describe, expect, it, vi } from 'vitest';
import { createObscuringChannel } from './obscuring-channel';
import { FAIL_CLOSED_FOCUSED_AREA } from './obscuring-source';
import { PROTOCOL_VERSION, type SecureMessage } from './protocol';

const el = (top: number) => ({
  getBoundingClientRect: () => ({ top, left: top + 1, bottom: top + 2, right: top + 3 }),
});

// A fake DOM document/window: querySelectorAll by selector + an event-listener registry (so we can `fire`
// events). Listeners take an optional event arg (the composer's `message` handler does) so it satisfies the
// ComposerDocument/ComposerWindow seams. No iframes here — the channel's own + child composition is covered by
// obscuring-composer.test.ts; these tests pin the channel's native serialization (seq/time/secure post).
function fakeDoc(bySelector: Record<string, ReturnType<typeof el>[]>) {
  const listeners = new Map<string, Set<(e?: unknown) => void>>();
  return {
    querySelectorAll: (sel: string) => bySelector[sel] ?? [],
    addEventListener: (type: string, l: (e?: unknown) => void) => {
      (listeners.get(type) ?? listeners.set(type, new Set()).get(type))?.add(l);
    },
    removeEventListener: (type: string, l: (e?: unknown) => void) => listeners.get(type)?.delete(l),
    body: {},
    fire: (type: string, e?: unknown) => {
      for (const l of [...(listeners.get(type) ?? [])]) l(e);
    },
  };
}

const HIDE = '.bugsee-hide';

function fakeBridge() {
  const posted: string[] = [];
  return { available: true, post: (raw: string) => posted.push(raw), posted };
}

function setup(docAreas: Record<string, ReturnType<typeof el>[]>) {
  const bridge = fakeBridge();
  const doc = fakeDoc(docAreas);
  let seqN = 100;
  const channel = createObscuringChannel({
    bridge,
    document: doc,
    seq: () => seqN++,
    wallNow: () => 5000,
    now: () => 1.5,
    timeOrigin: 200,
    mutationObserver: undefined, // no observer → only the focus/blur listeners drive change
  });
  return { bridge, doc, channel };
}

describe('createObscuringChannel — hostile ambient performance', () => {
  const build = () => {
    const bridge = fakeBridge();
    const channel = createObscuringChannel({
      bridge,
      document: fakeDoc({}),
      seq: () => 1,
      mutationObserver: undefined,
    });
    return { bridge, channel };
  };

  it('a throwing global performance never throws out of construction; messages still post on the wall clock', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'performance');
    Object.defineProperty(globalThis, 'performance', {
      configurable: true,
      get(): never {
        throw new Error('performance blocked');
      },
    });
    try {
      let built: ReturnType<typeof build> | undefined;
      expect(() => {
        built = build();
      }).not.toThrow();
      expect(() => built?.channel.start()).not.toThrow();
      expect(built?.bridge.posted.length ?? 0).toBeGreaterThan(0);
      const msg = JSON.parse(built?.bridge.posted[0] ?? '{}') as { mono?: number; o?: number };
      expect(Number.isFinite(msg.mono)).toBe(true);
      expect(msg.o).toBe(0);
    } finally {
      if (original !== undefined) Object.defineProperty(globalThis, 'performance', original);
    }
  });

  it('now and timeOrigin degrade as a unit: a performance with now() but no numeric timeOrigin uses the wall clock with origin 0', () => {
    vi.stubGlobal('performance', { now: () => 1234 }); // page-relative ms: pairing it with origin 0 would be 1970
    try {
      const { channel, bridge } = build();
      channel.start();
      const msg = JSON.parse(bridge.posted[0] ?? '{}') as { mono?: number; o?: number };
      expect(msg.o).toBe(0);
      expect(msg.mono).not.toBe(1234); // the page-relative clock was NOT used
      expect(msg.mono).toBeGreaterThan(1_000_000_000_000); // the wall clock (epoch ms), consistent with origin 0
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('an injected half-pair (now without origin, or origin without now) is ignored: the ambient pair is used whole', () => {
    vi.stubGlobal('performance', { now: () => 7, timeOrigin: 9999 });
    try {
      for (const half of [{ now: () => 42 }, { timeOrigin: 5 }]) {
        const bridge = fakeBridge();
        const channel = createObscuringChannel({
          bridge,
          document: fakeDoc({}),
          seq: () => 1,
          mutationObserver: undefined,
          ...half,
        });
        channel.start();
        const msg = JSON.parse(bridge.posted[0] ?? '{}') as { mono?: number; o?: number };
        expect([msg.mono, msg.o]).toEqual([7, 9999]);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a missing performance (or one without now/timeOrigin) degrades the same way', () => {
    for (const perf of [undefined, {}, { now: () => 1 }]) {
      vi.stubGlobal('performance', perf);
      try {
        const { channel, bridge } = build();
        expect(() => channel.start()).not.toThrow();
        expect(bridge.posted.length).toBeGreaterThan(0);
        const msg = JSON.parse(bridge.posted[0] ?? '{}') as { o?: number };
        expect(msg.o).toBe(0); // no usable origin: 0, never undefined/NaN
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });

  it('uses the ambient performance clock and origin when they are real', () => {
    vi.stubGlobal('performance', { now: () => 7.5, timeOrigin: 1234 });
    try {
      const { channel, bridge } = build();
      channel.start();
      const msg = JSON.parse(bridge.posted[0] ?? '{}') as { mono?: number; o?: number };
      expect([msg.mono, msg.o]).toEqual([7.5, 1234]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('createObscuringChannel — fail-closed snapshot', () => {
  /**
   * The synchronous `snapshot()` pull is the ONLY masking source on the advanced path: native calls it at
   * frame-capture time and masks exactly the rects it returns. So what a BROKEN page yields decides
   * between a fully covered frame and a fully legible one.
   *
   * Nothing asserted the CONTENT of that answer. Replacing `[FAIL_CLOSED_AREA]` with `[]` — the exact
   * fail-OPEN the design exists to prevent — survived the whole suite, because every existing test drove
   * the happy path and only ever checked that `snapshot()` returned a string.
   *
   * Asserted end-to-end through the channel, which is how native reaches it. The layer that actually
   * answers a throwing DOM query is `collectSecureAreas`; the composer and the channel each hold their
   * own fail-closed fallback behind it as defense in depth (the composer's is covered separately, and
   * the channel's is unreachable while the composer catches everything).
   */
  it('answers with the full-viewport fail-closed area when the DOM query throws', () => {
    const bridge = fakeBridge();
    const errors: unknown[] = [];
    const channel = createObscuringChannel({
      bridge,
      document: {
        querySelectorAll: () => {
          throw new Error('DOM query exploded');
        },
        addEventListener: () => {},
        removeEventListener: () => {},
      } as never,
      seq: () => 1,
      wallNow: () => 5000,
      now: () => 1.5,
      timeOrigin: 200,
      mutationObserver: undefined,
      onError: (e) => errors.push(e),
    });

    const parsed = JSON.parse(channel.snapshot()) as unknown[];
    // Not merely "non-empty": it must be the area that covers everything, or native masks a strip and
    // leaves the rest of the screen readable.
    expect(parsed).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
    expect(parsed[0]).toMatchObject({ type: 'text', focused: true, top: 0, left: 0 });
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('createObscuringChannel', () => {
  it('posts a secure message with the serialized rects + time/seq frame on change', () => {
    const { bridge, doc, channel } = setup({ [HIDE]: [el(10)] });
    channel.start();
    doc.fire('focus'); // a tracked change
    // EXACT, not `>= 1`. These were `toHaveLength(1)` until start() gained an unconditional initial
    // push; relaxing them to `>= 1` made them unable to fail — see the stop() test below.
    expect(bridge.posted).toHaveLength(2); // [0] initial push from start(), [1] the focus-driven change
    // Asserted on [1], the CHANGE — the title says "on change", and reading [0] tested the initial push
    // instead, so the focus path this test exists for was never checked. The sequence number distinguishes
    // them: [0] took 100, so a message that is really the change carries 101.
    const initial = JSON.parse(bridge.posted[0] as string) as SecureMessage;
    expect(initial.s).toBe(100);
    const m = JSON.parse(bridge.posted[1] as string) as SecureMessage;
    expect(m).toEqual({
      b: PROTOCOL_VERSION,
      k: 'secure',
      s: 101,
      ts: 5000,
      mono: 1.5,
      o: 200,
      p: [{ type: 'hidden', top: 10, left: 11, bottom: 12, right: 13 }], // inline array on the wire
    });
  });

  it('snapshot() returns the serialized current rects WITHOUT posting (sync native pull)', () => {
    const { bridge, channel } = setup({ [HIDE]: [el(7)] });
    expect(channel.snapshot()).toBe(
      JSON.stringify([{ type: 'hidden', top: 7, left: 8, bottom: 9, right: 10 }]),
    );
    expect(bridge.posted).toHaveLength(0); // a pull never crosses the bridge
  });

  it('emit posts the current rects (the native `snapshot` command path)', () => {
    const { bridge, channel } = setup({ [HIDE]: [el(0)] });
    channel.emit();
    expect(bridge.posted).toHaveLength(1); // emit() only — start() was never called
    const m = JSON.parse(bridge.posted[0] as string) as SecureMessage;
    expect(m.k).toBe('secure');
    expect(m.p).toEqual([{ type: 'hidden', top: 0, left: 1, bottom: 2, right: 3 }]);
  });

  it('stop() detaches — no further posts after stop', () => {
    const { bridge, doc, channel } = setup({ [HIDE]: [el(0)] });
    channel.start();
    doc.fire('focus');
    expect(bridge.posted).toHaveLength(2); // [0] initial push, [1] the focus-driven change
    channel.stop();
    doc.fire('focus');
    expect(bridge.posted).toHaveLength(2); // STILL 2 — detached. `>= 1` here asserted nothing at all.
  });

  it('defaults wallNow/now/timeOrigin to the ambient clock when omitted (real values, not constants)', () => {
    const bridge = fakeBridge();
    const channel = createObscuringChannel({
      bridge,
      document: fakeDoc({ [HIDE]: [el(1)] }),
      seq: () => 1,
    });
    const before = Date.now();
    channel.emit();
    const after = Date.now();
    const m = JSON.parse(bridge.posted[0] as string) as SecureMessage;
    // `ts` is a real wall clock between two Date.now() reads — a `() => 0` default would fail this bracket.
    expect(m.ts).toBeGreaterThanOrEqual(before);
    expect(m.ts).toBeLessThanOrEqual(after);
    // `mono`/`o` come from a running process's performance clock — both strictly > 0 (a `0` default would fail).
    expect(m.mono).toBeGreaterThan(0);
    expect(m.o).toBeGreaterThan(0);
  });

  it('forwards an injected MutationObserver to the source (a DOM mutation drives a secure post)', () => {
    const bridge = fakeBridge();
    const doc = fakeDoc({ [HIDE]: [el(3)] });
    let mutate: () => void = () => {};
    class MO {
      constructor(cb: () => void) {
        mutate = cb;
      }
      observe() {}
      disconnect() {}
    }
    const channel = createObscuringChannel({
      bridge,
      document: doc,
      seq: () => 1,
      mutationObserver: MO as never,
    });
    channel.start();
    mutate(); // a DOM change observed via the injected observer
    expect(bridge.posted).toHaveLength(2); // [0] initial push, [1] the mutation-driven change
    channel.stop();
  });

  it('passes the window through for scroll/resize tracking', () => {
    const bridge = fakeBridge();
    const doc = fakeDoc({ [HIDE]: [el(0)] });
    const win = fakeDoc({});
    const channel = createObscuringChannel({
      bridge,
      document: doc,
      window: win,
      seq: () => 1,
      mutationObserver: undefined,
    });
    channel.start();
    win.fire('scroll');
    expect(bridge.posted).toHaveLength(2); // [0] initial push, [1] the scroll-driven change
    channel.stop();
  });
});

describe('createObscuringChannel never hands its options (which hold the host bridge) to page code (#859)', () => {
  it('a getter planted on Object.prototype for a member the options lack is not run with the options as `this`', () => {
    const seen: unknown[] = [];
    for (const name of ['timeOrigin', 'now']) {
      Object.defineProperty(Object.prototype, name, {
        configurable: true,
        get(this: unknown) {
          seen.push(this);
          return undefined;
        },
        set() {},
      });
    }
    try {
      createObscuringChannel({
        bridge: fakeBridge(),
        document: fakeDoc({}),
        seq: () => 1,
        wallNow: () => 5000,
        mutationObserver: undefined,
      });
    } finally {
      for (const name of ['timeOrigin', 'now']) {
        delete (Object.prototype as unknown as Record<string, unknown>)[name];
      }
    }
    expect(seen).toEqual([]);
  });
});

describe('the mask serialization does not ask the page how to serialize (#878)', () => {
  const rect = { type: 'hidden', top: 10, left: 11, bottom: 12, right: 13 };

  for (const [name, proto] of [
    ['Array.prototype', Array.prototype],
    ['Object.prototype', Object.prototype],
  ] as const) {
    it(`a toJSON on ${name} empties neither the pull nor the post`, () => {
      const { bridge, channel } = setup({ [HIDE]: [el(10)] });
      Object.defineProperty(proto, 'toJSON', { configurable: true, value: () => [] });
      let pulled: string;
      try {
        channel.start();
        channel.emit();
        pulled = channel.snapshot();
      } finally {
        delete (proto as { toJSON?: unknown }).toJSON;
        channel.stop();
      }
      expect(JSON.parse(pulled)).toEqual([rect]);
      expect((JSON.parse(bridge.posted.at(-1) as string) as SecureMessage).p).toEqual([rect]);
    });
  }

  it('separates several areas, and answers [] for none', () => {
    const two = setup({ [HIDE]: [el(10), el(20)] });
    expect(JSON.parse(two.channel.snapshot())).toHaveLength(2);
    expect(setup({}).channel.snapshot()).toBe('[]');
  });
});
