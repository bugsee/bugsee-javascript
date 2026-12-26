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

  describe('a second copy of the script in the same window (WebKit and Android re-run a document-start script after document.open())', () => {
    // A live DOM target: `document.open()` erases the listeners of the window and the document
    const live2 = () => {
      const win = new Map<string, Set<() => void>>();
      const doc = new Map<string, Set<() => void>>();
      const target = (map: Map<string, Set<() => void>>) => ({
        addEventListener: (t: string, l: () => void) => {
          map.set(t, (map.get(t) ?? new Set()).add(l));
        },
        removeEventListener: (t: string, l: () => void) => map.get(t)?.delete(l),
      });
      const { w, postMessage } = subWindow();
      const dispatches = vi.fn();
      const dispatcher = (map: Map<string, Set<() => void>>) => ({
        dispatchEvent: (e: { type: string }) => {
          dispatches(e.type);
          for (const l of [...(map.get(e.type) ?? [])]) l();
          return true;
        },
      });
      const removals: string[][] = [];
      const win_ = target(win);
      Object.assign(w, win_, dispatcher(win), {
        Event: class {
          constructor(public type: string) {}
        },
        removeEventListener: (t: string, l: () => void) => {
          removals.push([t, String(postMessage.mock.calls.length)]);
          return win.get(t)?.delete(l);
        },
      });
      const d = Object.assign(fakeDoc(), target(doc), dispatcher(doc), { write: vi.fn() });
      const total = () => [...win.values(), ...doc.values()].reduce((n, set) => n + set.size, 0);
      const erase = () => {
        win.clear();
        doc.clear();
      };
      return { w, d, postMessage, total, erase, dispatches, removals };
    };

    it('a second copy re-attaches the first copy listeners, starts NO capture (one wrap, one `f`) but still masks', async () => {
      const { w, d, postMessage, total, erase } = live2();
      const startCapture = vi.fn();
      const first = launchFrameWithSeams({ window: w, document: d, startCapture });
      live.push(first);
      const attached = total();
      expect(attached).toBeGreaterThan(0);
      const startedAt = startCapture.mock.calls.length;
      const posts = postMessage.mock.calls.length;
      erase();
      vi.resetModules();
      const copy = await import('./frame');
      const onError = vi.fn();
      const startCapture2 = vi.fn();
      const second = copy.launchFrameWithSeams({
        window: w,
        document: d,
        onError,
        startCapture: startCapture2,
        capture: { transport: 'android' } as never,
      });
      expect(second.active).toBe(true);
      expect(second.capturing).toBe(false);
      expect(total()).toBe(attached); // ONE composer: the first copy's were re-armed, then retired when the second copy's own masking was running
      expect(startCapture2).not.toHaveBeenCalled();
      expect(startCapture.mock.calls.length).toBe(startedAt);
      expect(postMessage.mock.calls.length).toBeGreaterThan(posts); // masking started again: a claim on the window never switches it off
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('network capture is not started twice'),
        }),
      );
      second.stop();
    });

    it('a frame rewritten N times keeps ONE composer and one live set of probes, and a rect is posted before the older copy is retired', async () => {
      const { w, d, postMessage, total, erase, dispatches, removals } = live2();
      const first = launchFrameWithSeams({ window: w, document: d, startCapture: vi.fn() });
      live.push(first);
      const attached = total();
      d.write('x'); // one probe pair (window + document) per live guard
      const baseline = dispatches.mock.calls.length;
      expect(baseline).toBe(2);
      let latest: { stop(): void } = first;
      for (let n = 0; n < 4; n += 1) {
        erase(); // the rewrite erased every listener
        removals.length = 0;
        const postsBefore = postMessage.mock.calls.length;
        vi.resetModules();
        const copy = await import('./frame');
        latest = copy.launchFrameWithSeams({ window: w, document: d, startCapture: vi.fn() });
        live.push(latest);
        expect(total()).toBe(attached); // one composer's listeners, however many rewrites
        // fail closed: the NEW copy had already posted its rects when the older copy's composer let go of the window
        const firstRemoval = removals.find(([type]) => type === 'message');
        expect(firstRemoval).toBeDefined();
        expect(Number(firstRemoval?.[1])).toBeGreaterThan(postsBefore);
        dispatches.mockClear();
        d.write('x');
        expect(dispatches.mock.calls.length).toBe(2); // retired copies' wrappers probe nothing
      }
      latest.stop();
    });

    it('a copy that fails to start its masking leaves the older copy running (never fewer than one)', async () => {
      const { w, d, total, erase } = live2();
      live.push(launchFrameWithSeams({ window: w, document: d }));
      const attached = total();
      erase();
      vi.resetModules();
      const copy = await import('./frame');
      const broken = Object.assign(Object.create(d), {
        querySelectorAll: () => {
          throw new Error('boom');
        },
      });
      const second = copy.launchFrameWithSeams({ window: w, document: broken, onError: vi.fn() });
      live.push(second);
      // whatever the second did, the first copy's listeners were re-armed and nothing retired them
      expect(total()).toBeGreaterThanOrEqual(attached);
    });

    it('stop() then a later copy: the marker is adopted by the new launch (a stopped copy leaves no dead marker behind)', async () => {
      const { w, d, total, erase } = live2();
      const first = launchFrameWithSeams({ window: w, document: d });
      const attached = total();
      first.stop();
      erase();
      vi.resetModules();
      const copy = await import('./frame');
      const second = copy.launchFrameWithSeams({ window: w, document: d });
      live.push(second);
      expect(total()).toBe(attached);
      // a THIRD copy re-arms and supersedes the second one: the marker follows the running copy
      erase();
      vi.resetModules();
      const copy3 = await import('./frame');
      const third = copy3.launchFrameWithSeams({ window: w, document: d });
      live.push(third);
      expect(total()).toBe(attached);
    });

    it('a marker planted by page script (the right shape, claiming to be alive) cannot switch masking off', () => {
      const { w, d, postMessage } = live2();
      Object.defineProperty(w, '__bugsee_guard', {
        value: Object.freeze({ alive: () => true, rearm: () => undefined }),
        configurable: false,
        writable: false,
      });
      const frame = launchFrameWithSeams({ window: w, document: d, startCapture: vi.fn() });
      live.push(frame);
      expect(frame.active).toBe(true);
      expect(postMessage).toHaveBeenCalled(); // masking runs: its rects went to the parent
    });

    it('a launch nested in the repeat notice finds the frame already reserved: it builds nothing', async () => {
      const { w, d, postMessage } = live2();
      live.push(launchFrameWithSeams({ window: w, document: d }));
      vi.resetModules();
      const copy = await import('./frame');
      let nested: { active: boolean; stop(): void } | undefined;
      let reenter = true;
      const nestedErrors = vi.fn();
      const onError = vi.fn(() => {
        if (reenter) {
          reenter = false;
          nested = copy.launchFrameWithSeams({ window: w, document: d, onError: nestedErrors });
        }
      });
      const posts = postMessage.mock.calls.length;
      const outer = copy.launchFrameWithSeams({ window: w, document: d, onError });
      expect(nested?.active).toBe(true);
      expect(Object.isFrozen(nested)).toBe(true); // the restricted handle: built nothing, cannot stop anything
      expect(nestedErrors).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('more than once') }),
      );
      nested?.stop();
      expect(outer.active).toBe(true);
      expect(postMessage.mock.calls.length).toBeGreaterThan(posts);
      outer.stop();
    });

    it('after the first copy stopped, a new copy launches for real (it captures)', async () => {
      const { w, d } = live2();
      const first = launchFrameWithSeams({ window: w, document: d });
      first.stop();
      vi.resetModules();
      const copy = await import('./frame');
      const startCapture = vi.fn(() => ({ stop: () => undefined }));
      const again = copy.launchFrameWithSeams({
        window: w,
        document: d,
        startCapture: startCapture as never,
        capture: { transport: 'android' } as never,
      });
      expect(startCapture).toHaveBeenCalledTimes(1);
      expect(again.capturing).toBe(true);
      again.stop();
    });

    it('a stopped frame removes everything it added, including the guard probes', () => {
      const { w, d, total } = live2();
      const frame = launchFrameWithSeams({ window: w, document: d });
      frame.stop();
      expect(total()).toBe(0);
    });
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

  it('ignores unknown top-level options silently: no throw, no onError report', () => {
    const { w } = subWindow();
    (w as { document?: unknown }).document = fakeDoc();
    const restore = setGlobal('window', w);
    try {
      const onError = vi.fn();
      const frame = launchFrame({
        onError,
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
