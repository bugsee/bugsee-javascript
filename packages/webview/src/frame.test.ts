import { afterEach, describe, expect, it, vi } from 'vitest';
import { launchFrame, launchFrameWithSeams, VERSION } from './frame';
import { SDK_VERSION } from './launch';
import { SECURE_INPUT_SELECTOR } from './obscuring-source';
import { getShadowTracker, setShadowErrorSink } from './shadow-roots';

const secureEl = (top: number) => ({
  getBoundingClientRect: () => ({ top, left: top + 1, bottom: top + 2, right: top + 3 }),
});
const SECURE = 'input[type="password"]';

function fakeDoc(secure: unknown[] = [secureEl(10)]) {
  return {
    querySelectorAll: (sel: string) => (sel.includes('password') ? secure : []) as never,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    body: {},
  };
}
function subWindow(postMessage = vi.fn()) {
  const w: Record<string, unknown> = {
    top: { other: true },
    parent: { postMessage },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  w.self = w;
  return { w, postMessage };
}

const live: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const f of live.splice(0)) f.stop();
});

describe('the sub-frame script', () => {
  it('shares the full bundle version', () => {
    expect(VERSION).toBe(SDK_VERSION);
  });

  it('masks a sub-frame: its secure rects go to the PARENT by postMessage, and nothing else is set up', () => {
    const { w, postMessage } = subWindow();
    const frame = launchFrameWithSeams({ window: w, document: fakeDoc() });
    live.push(frame);
    expect(frame.active).toBe(true);
    expect(postMessage).toHaveBeenCalled();
    const message = postMessage.mock.calls.at(-1)?.[0] as {
      __bugsee_secure_bubble: number;
      areas: unknown[];
    };
    expect(message.__bugsee_secure_bubble).toBe(1);
    expect(message.areas).toEqual([{ type: 'text', top: 10, left: 11, bottom: 12, right: 13 }]);
    expect(SECURE).toContain('password');
  });

  it('keeps masking a field whose show-password toggle flipped type away from password (latch, #766)', () => {
    const el = secureEl(20);
    let flipped = false;
    const doc = {
      ...fakeDoc(),
      // After the flip the live selector no longer matches; only the (generic) input query still finds it.
      querySelectorAll: (sel: string) =>
        (sel === SECURE_INPUT_SELECTOR
          ? flipped
            ? []
            : [el]
          : sel.startsWith('input')
            ? [el]
            : []) as never,
    };
    const listeners: Record<string, () => void> = {};
    const { w, postMessage } = subWindow();
    w.addEventListener = (type: string, fn: () => void) => {
      listeners[type] = fn;
    };
    live.push(launchFrameWithSeams({ window: w, document: doc }));
    flipped = true;
    listeners.scroll?.();
    const last = postMessage.mock.calls.at(-1)?.[0] as { areas: unknown[] };
    expect(last.areas).toEqual([{ type: 'text', top: 20, left: 21, bottom: 22, right: 23 }]);
  });

  it('is inert in the TOP frame (the full bundle owns masking there)', () => {
    const postMessage = vi.fn();
    const w: Record<string, unknown> = { parent: { postMessage } };
    w.top = w;
    w.self = w;
    const frame = launchFrameWithSeams({ window: w, document: fakeDoc() });
    expect(frame.active).toBe(false);
    expect(postMessage).not.toHaveBeenCalled();
    expect(() => frame.stop()).not.toThrow();
  });

  it('is inert with no window, or no document (a worker, a detached realm)', () => {
    expect(launchFrameWithSeams({}).active).toBe(false); // no `window` in this realm
    const { w } = subWindow();
    expect(launchFrameWithSeams({ window: w }).active).toBe(false); // no document
  });

  it('reads the document from the window when none is injected, and reports a throwing document read', () => {
    const { w, postMessage } = subWindow();
    w.document = fakeDoc();
    const frame = launchFrameWithSeams({ window: w });
    live.push(frame);
    expect(frame.active).toBe(true);
    expect(postMessage).toHaveBeenCalled();
    frame.stop();
    const onError = vi.fn();
    const { w: hostile } = subWindow();
    Object.defineProperty(hostile, 'document', {
      get() {
        throw new Error('no document');
      },
    });
    expect(launchFrameWithSeams({ window: hostile, onError }).active).toBe(false);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe('no document');
  });

  it('a repeat launch is ignored and told, and its handle cannot stop the masking: only the first caller can', () => {
    const { w } = subWindow();
    const doc = fakeDoc();
    const onError = vi.fn();
    const first = launchFrameWithSeams({ window: w, document: doc });
    const second = launchFrameWithSeams({ window: w, document: doc, onError });
    expect(second).not.toBe(first);
    expect(second.active).toBe(true); // masking is running
    expect((onError.mock.calls[0]?.[0] as Error).message).toContain('more than once');
    second.stop(); // a page calling launch().stop() switches nothing off
    expect(launchFrameWithSeams({ window: w, document: doc }).active).toBe(true);
    expect(launchFrameWithSeams({ window: w, document: doc })).not.toBe(first); // still the restricted one: the first is running
    first.stop();
    first.stop(); // twice is safe
    const third = launchFrameWithSeams({ window: w, document: doc });
    live.push(third);
    expect(third.active).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1); // the later repeats named no sink
  });

  it('a repeat launch told through a throwing sink, or none, never throws', () => {
    const { w } = subWindow();
    const doc = fakeDoc();
    live.push(launchFrameWithSeams({ window: w, document: doc }));
    expect(() =>
      launchFrameWithSeams({
        window: w,
        document: doc,
        onError: () => {
          throw new Error('sink');
        },
      }),
    ).not.toThrow();
  });

  it('a stopped masking frame can be launched again, and a stale handle does not stop the new one', () => {
    const { w } = subWindow();
    const doc = fakeDoc();
    const first = launchFrameWithSeams({ window: w, document: doc });
    first.stop();
    const second = launchFrameWithSeams({ window: w, document: doc });
    live.push(second);
    first.stop();
    const toldThird = vi.fn();
    const third = launchFrameWithSeams({ window: w, document: doc, onError: toldThird });
    expect(third.active).toBe(true);
    expect((toldThird.mock.calls[0]?.[0] as Error).message).toContain('more than once'); // the stale stop() ended nothing
    expect(third).not.toBe(second); // the second is still the running one: this is the restricted handle
    third.stop();
    second.stop(); // the real one: the stale first.stop() above ended nothing
    const fourth = launchFrameWithSeams({ window: w, document: doc });
    live.push(fourth);
    expect(fourth).not.toBe(third);
    expect(fourth.active).toBe(true);
    fourth.stop();
  });

  it('a host sink that launches again while the first launch is still in progress gets the restricted handle: one composer', () => {
    // what ONE launch attaches to the window, as the baseline for "one composer"
    const base = subWindow().w as Record<string, unknown>;
    let baseline = 0;
    base.addEventListener = () => baseline++;
    launchFrameWithSeams({ window: base, document: fakeDoc() }).stop();
    expect(baseline).toBeGreaterThan(0);
    const { w } = subWindow();
    let attached = 0;
    (w as Record<string, unknown>).addEventListener = () => attached++;
    const doc = fakeDoc();
    const nested: unknown[] = [];
    const tracker = getShadowTracker();
    setShadowErrorSink(undefined); // nothing is listening yet: a failure now is held for the first sink
    // a buffered tracker error is replayed into the sink SYNCHRONOUSLY, inside the first launch
    tracker.discover({
      get shadowRoot(): never {
        throw new Error('buffered-before-launch');
      },
    });
    let first: ReturnType<typeof launchFrameWithSeams> | undefined;
    const onError = (): void => {
      nested.push(launchFrameWithSeams({ window: w, document: doc }));
    };
    first = launchFrameWithSeams({ window: w, document: doc, onError });
    live.push(first);
    expect(nested.length).toBeGreaterThan(0);
    expect(attached).toBe(baseline); // ONE composer: the nested launch started none
    for (const handle of nested as Array<{ active: boolean; stop(): void }>) {
      expect(handle).not.toBe(first);
      expect(handle.active).toBe(true);
      handle.stop(); // the re-entrant handle cannot stop the real masking
    }
    first.stop(); // and the real one still stops it, once
    const again = launchFrameWithSeams({ window: w, document: doc });
    live.push(again);
    expect(again.active).toBe(true);
    again.stop();
    first = undefined;
  });

  it('stop() detaches the composer: no listener is left on the window or document', () => {
    const added: string[] = [];
    const removed: string[] = [];
    const { w } = subWindow();
    (w as Record<string, unknown>).addEventListener = (t: string) => added.push(t);
    (w as Record<string, unknown>).removeEventListener = (t: string) => removed.push(t);
    const frame = launchFrameWithSeams({ window: w, document: fakeDoc() });
    expect(added.length).toBeGreaterThan(0);
    frame.stop();
    expect(removed.sort()).toEqual(expect.arrayContaining([...new Set(added)].sort()));
  });

  it('the shadow tracker reports to the host sink while masking, and is released on stop', () => {
    const onError = vi.fn();
    const hostile = {
      get shadowRoot(): never {
        throw new Error('hostile-in-frame');
      },
    };
    const { w } = subWindow();
    const frame = launchFrameWithSeams({ window: w, document: fakeDoc(), onError });
    getShadowTracker().discover(hostile);
    expect(onError.mock.calls.some((c) => (c[0] as Error).message === 'hostile-in-frame')).toBe(
      true,
    );
    onError.mockClear();
    frame.stop();
    getShadowTracker().discover(hostile);
    expect(onError).not.toHaveBeenCalled();
  });

  it('an unreadable frame relationship is told through onError and the frame stays inert', () => {
    const onError = vi.fn();
    const w = {
      get top(): never {
        throw new Error('cross-origin top');
      },
    };
    expect(launchFrameWithSeams({ window: w, document: fakeDoc(), onError }).active).toBe(false);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe('cross-origin top');
  });

  it('a hostile parent (postMessage throws) is told and never fails the page', () => {
    const onError = vi.fn();
    const { w } = subWindow(
      vi.fn(() => {
        throw new Error('blocked parent');
      }),
    );
    let frame: ReturnType<typeof launchFrameWithSeams> | undefined;
    expect(() => {
      frame = launchFrameWithSeams({ window: w, document: fakeDoc(), onError });
    }).not.toThrow();
    live.push(frame as { stop(): void });
    expect(onError).toHaveBeenCalled();
  });

  it('a composer that fails to stop is told and never throws out of stop()', () => {
    const onError = vi.fn();
    const { w } = subWindow();
    const doc = fakeDoc();
    (doc as { removeEventListener: () => void }).removeEventListener = () => {
      throw new Error('cannot remove');
    };
    (w as { removeEventListener: () => void }).removeEventListener = () => {
      throw new Error('cannot remove');
    };
    const frame = launchFrameWithSeams({ window: w, document: doc, onError });
    expect(() => frame.stop()).not.toThrow();
  });

  it('works without an onError sink', () => {
    const { w } = subWindow(
      vi.fn(() => {
        throw new Error('blocked parent');
      }),
    );
    const frame = launchFrameWithSeams({ window: w, document: fakeDoc() });
    expect(() => frame.stop()).not.toThrow();
  });
});

describe('launchFrame (page-reachable)', () => {
  const setGlobal = (name: string, value: unknown): (() => void) => {
    const g = globalThis as unknown as Record<string, unknown>;
    const had = Object.getOwnPropertyDescriptor(g, name);
    Object.defineProperty(g, name, { value, configurable: true, writable: true });
    return () => {
      if (had) Object.defineProperty(g, name, had);
      else delete g[name];
    };
  };

  it('strips the window and document a page hands it: they cannot make it mask nothing, or something else', () => {
    const { w, postMessage } = subWindow();
    const frame = launchFrame({ window: w, document: fakeDoc() } as never);
    expect(frame.active).toBe(false); // this realm has no window: the injected one was ignored
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('anything planted on Object.prototype (a window, a document) cannot become a seam of the page-reachable launch', () => {
    const top = { document: fakeDoc() } as { top?: unknown; document: unknown };
    top.top = top; // the realm's own window: the top frame, so the launch is inert
    const restore = setGlobal('window', top);
    const fake = { top: {}, parent: {}, document: fakeDoc() };
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto.window = fake; // were it inherited as a seam, the "sub-frame" below would be masked instead
    proto.document = fake.document;
    let frame: ReturnType<typeof launchFrame> | undefined;
    try {
      frame = launchFrame();
    } finally {
      delete proto.window;
      delete proto.document;
      restore();
    }
    expect(frame.active).toBe(false);
  });

  it('masks the realm it runs in, and passes only onError through', () => {
    const { w, postMessage } = subWindow();
    (w as { document?: unknown }).document = fakeDoc();
    const restore = setGlobal('window', w);
    try {
      const onError = vi.fn();
      const frame = launchFrame({ onError });
      live.push(frame);
      expect(frame.active).toBe(true);
      expect(postMessage).toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('ignores unknown options silently, including a `capture` map (captureResourceTiming ahead of the frame slice): no throw, no onError report', () => {
    const { w } = subWindow();
    (w as { document?: unknown }).document = fakeDoc();
    const restore = setGlobal('window', w);
    try {
      const onError = vi.fn();
      const frame = launchFrame({
        onError,
        capture: { captureResourceTiming: true, captureSomethingElse: 1 },
        bogus: 1,
      } as never);
      live.push(frame);
      expect(frame.active).toBe(true);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('survives hostile options: a non-object, a throwing getter, a revoked proxy, a non-function onError', () => {
    expect(() => launchFrame(null as never).stop()).not.toThrow();
    expect(() => launchFrame(42 as never).stop()).not.toThrow();
    const getter = {
      get onError(): never {
        throw new Error('getter');
      },
    };
    expect(() => launchFrame(getter).stop()).not.toThrow();
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => launchFrame(proxy as never).stop()).not.toThrow();
    expect(() => launchFrame({ onError: 'nope' } as never).stop()).not.toThrow();
  });

  it('a throwing onError never escapes an event handler (the sink is guarded once)', () => {
    const handlers: Array<(event: unknown) => void> = [];
    const { w } = subWindow(
      vi.fn(() => {
        throw new Error('blocked parent');
      }),
    );
    (
      w as { addEventListener: (type: string, h: (event: unknown) => void) => void }
    ).addEventListener = (_type, h) => {
      handlers.push(h);
    };
    const onError = vi.fn(() => {
      throw new Error('sink throws');
    });
    const frame = launchFrameWithSeams({ window: w, document: fakeDoc(), onError });
    live.push(frame);
    expect(handlers.length).toBeGreaterThan(0);
    expect(() => {
      for (const h of handlers) h({ data: null, source: null });
    }).not.toThrow();
    expect(onError).toHaveBeenCalled();
  });

  it('reports a throwing window read through onError', () => {
    const onError = vi.fn();
    const g = globalThis as unknown as Record<string, unknown>;
    const had = Object.getOwnPropertyDescriptor(g, 'window');
    Object.defineProperty(g, 'window', {
      configurable: true,
      get() {
        throw new Error('no window');
      },
    });
    try {
      expect(launchFrame({ onError }).active).toBe(false);
      expect((onError.mock.calls[0]?.[0] as Error).message).toBe('no window');
    } finally {
      if (had) Object.defineProperty(g, 'window', had);
      else delete g.window;
    }
  });
});
