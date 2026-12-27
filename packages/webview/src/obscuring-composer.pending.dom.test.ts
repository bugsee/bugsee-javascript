// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { getShadowTracker } from './shadow-roots';

// #921: an iframe still loading its first document is masked whole and nothing is read from it (reading `contentWindow` makes the engine
// create a throwaway `about:blank`, and an injected frame script runs in it).
getShadowTracker();

const made: Array<{ stop(): void }> = [];
beforeEach(() => {
  vi.useFakeTimers({ now: 10_000 });
});
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

class Sizes {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const WHOLE = { type: 'hidden', top: 50, left: 40, bottom: 350, right: 340 };

/** An iframe whose window and document reads are counted. `doc: null` is a cross-origin (unreadable) document. */
const frame = (attrs: Record<string, string> = { src: 'https://other.test/a' }, tag = 'iframe') => {
  const el = document.createElement(tag) as HTMLIFrameElement;
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.getBoundingClientRect = () => ({ top: 50, left: 40, bottom: 350, right: 340 }) as DOMRect;
  Object.defineProperty(el, 'offsetWidth', { value: 300 });
  Object.defineProperty(el, 'offsetHeight', { value: 300 });
  const state = { reads: 0, doc: null as unknown };
  const win = {
    parent: window as unknown,
    get document(): unknown {
      if (state.doc === null) throw new Error('cross-origin');
      return state.doc;
    },
  };
  Object.defineProperty(el, 'contentDocument', {
    get: () => {
      state.reads++;
      return state.doc;
    },
  });
  Object.defineProperty(el, 'contentWindow', {
    configurable: true,
    get: () => {
      state.reads++;
      return win;
    },
  });
  const report = (areas: unknown[] = [], extra: Record<string, unknown> = {}) => {
    const event = new MessageEvent('message', {
      data: { __bugsee_secure_bubble: 1, areas, n: 'child', ...extra },
    });
    Object.defineProperty(event, 'source', { value: win });
    window.dispatchEvent(event);
  };
  return { el, win, state, report, add: () => void document.body.appendChild(el) };
};

/** A readable document with one password field, in a window the parent can attach to. */
const readable = (f: ReturnType<typeof frame>) => {
  const doc = document.implementation.createHTMLDocument('');
  const field = doc.body.appendChild(doc.createElement('input'));
  field.type = 'password';
  field.getBoundingClientRect = () =>
    ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
  Object.assign(f.win, { addEventListener: () => {}, removeEventListener: () => {} });
  f.state.doc = doc;
};

const compose = (extra: Record<string, unknown> = {}) => {
  const pushed: unknown[][] = [];
  const loads: Array<(e: unknown) => void> = [];
  const add = document.addEventListener.bind(document);
  vi.spyOn(document, 'addEventListener').mockImplementation(((
    type: string,
    listener: (e: unknown) => void,
    options?: unknown,
  ) => {
    if (type === 'load') loads.push(listener);
    add(type, listener as EventListener, options as boolean);
  }) as never);
  const c = createObscuringComposer({
    document: document as never,
    window: window as never,
    isTopFrame: true,
    resizeObserver: Sizes as never,
    onCompose: (a) => void pushed.push(a),
    ...extra,
  });
  made.push(c);
  c.start();
  const load = (target: unknown, isTrusted = true) => {
    for (const l of loads) l({ target, isTrusted });
  };
  const hear = (event: unknown) => {
    for (const l of loads) l(event);
  };
  return { c, pushed, load, hear };
};

const INSIDE = { type: 'text', top: 10, left: 20, bottom: 40, right: 120 };
const PLACED = { type: 'text', top: 62, left: 62, bottom: 92, right: 162 }; // past the iframe's 2 px border

describe('a frame still loading its first document (#921)', () => {
  it('is masked whole, and nothing is read from it', () => {
    const { c } = compose();
    const f = frame();
    f.add();
    expect(c.snapshot()).toEqual([WHOLE]);
    c.refresh();
    expect(f.state.reads).toBe(0);
  });

  it('is pushed as soon as it is added', async () => {
    const { pushed } = compose();
    const f = frame();
    f.add();
    await vi.advanceTimersByTimeAsync(20);
    expect(pushed.at(-1)).toEqual([WHOLE]);
    expect(f.state.reads).toBe(0);
  });

  it('is not one that was there when the script started', () => {
    const f = frame();
    f.add();
    const { c } = compose();
    c.snapshot();
    expect(f.state.reads).toBeGreaterThan(0);
  });

  for (const [name, attrs, tag] of [
    ['a srcdoc frame', { src: 'https://other.test/a', srcdoc: '<p></p>' }, 'iframe'],
    ['a sandboxed frame', { src: 'https://other.test/a', sandbox: 'allow-scripts' }, 'iframe'],
    ['a frame with no src', {}, 'iframe'],
    ['an about:blank frame', { src: 'about:blank' }, 'iframe'],
    ['a frameset frame', { src: 'https://other.test/a' }, 'frame'],
  ] as const) {
    it(`is not ${name}`, () => {
      const { c } = compose();
      const f = frame(attrs as Record<string, string>, tag);
      f.add();
      c.snapshot();
      expect(f.state.reads).toBeGreaterThan(0);
    });
  }

  it('is not one that was read before its src was set', () => {
    const { c } = compose();
    const f = frame({});
    f.add();
    c.snapshot();
    f.el.setAttribute('src', 'https://other.test/a');
    f.state.reads = 0;
    c.snapshot();
    expect(f.state.reads).toBeGreaterThan(0);
  });

  it('a focus on it is pushed', () => {
    const { c, pushed } = compose();
    const f = frame();
    f.add();
    c.refresh();
    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => f.el });
    try {
      window.dispatchEvent(new Event('blur'));
      vi.advanceTimersByTime(1);
      expect(pushed.at(-1)).toEqual([{ ...WHOLE, type: 'text', focused: true }]);
      expect(f.state.reads).toBe(0);
    } finally {
      delete (document as unknown as { activeElement?: unknown }).activeElement;
    }
  });
});

describe('what ends it (#921)', () => {
  const pendingOne = (extra: Record<string, unknown> = {}) => {
    const r = compose(extra);
    const f = frame();
    f.add();
    r.c.snapshot();
    return { ...r, f };
  };

  it('its first report: placed by field, and attached in the same step', () => {
    const { c, pushed, f } = pendingOne();
    f.report([INSIDE]);
    expect(pushed.at(-1)).toEqual([PLACED]);
    expect(c.snapshot()).toEqual([PLACED]);
  });

  it('a report from a document with no script of its own is followed, in the same step, by reading that document', () => {
    const { pushed, f } = pendingOne();
    f.state.doc = document.implementation.createHTMLDocument('');
    f.report();
    expect(pushed.at(-1)).not.toEqual([]); // (this stub window cannot be attached to, which shows as a mask)
  });

  it('a frame that has reported is placed without reading the ones still loading', () => {
    const { c, f } = pendingOne();
    const loaded = frame({});
    document.body.prepend(loaded.el);
    const early = frame();
    document.body.prepend(early.el);
    c.snapshot();
    loaded.report([INSIDE]);
    expect(c.snapshot()).toContainEqual(PLACED);
    expect(early.state.reads).toBe(0);
    expect(f.state.reads).toBe(0);
  });

  it('a frame taken out of the page is no longer masked', () => {
    const { c, f } = pendingOne();
    f.el.remove();
    expect(c.snapshot()).toEqual([]);
  });

  it('a report of the about:blank document, handled after the real one has committed, leaves it masked whole', () => {
    const { c, pushed, f } = pendingOne();
    const before = pushed.length;
    f.state.doc = null; // committed: cross-origin now
    f.report([], { b: 1 }); // same task: the blank's queued message
    expect(pushed.length).toBe(before);
    expect(c.snapshot()).toEqual([WHOLE]);
    f.report([INSIDE]);
    expect(c.snapshot()).toEqual([PLACED]);
  });

  it('an about:blank that the page has written fields into is placed by field, as today', () => {
    const { c, f } = pendingOne();
    f.report([INSIDE], { b: 1 });
    expect(c.snapshot()).toEqual([PLACED]);
  });

  it('a report from a window that no frame holds ends nothing', () => {
    const { c, f } = pendingOne();
    const stray = frame();
    stray.report([INSIDE]);
    expect(c.snapshot()).toContainEqual(WHOLE);
    expect(f.state.reads).toBeGreaterThan(0); // it had to be asked
  });

  it('a forged report from a window that is not a child costs no query after the first', () => {
    pendingOne();
    const forge = () => {
      const event = new MessageEvent('message', { data: { __bugsee_secure_bubble: 1, areas: [] } });
      Object.defineProperty(event, 'source', { value: { parent: {} } });
      window.dispatchEvent(event);
    };
    forge();
    const queries = vi.spyOn(document, 'querySelectorAll');
    for (let i = 0; i < 20; i++) forge();
    expect(queries).not.toHaveBeenCalled();
  });

  const post = (source: unknown) => {
    const event = new MessageEvent('message', { data: { __bugsee_secure_bubble: 1, areas: [] } });
    Object.defineProperty(event, 'source', { value: source });
    window.dispatchEvent(event);
  };

  it('a bubble from a window that cannot be in a pending frame reads none of them', () => {
    const { f } = pendingOne();
    post(window); // the page to itself
    post({ parent: {} }); // another page's window: not a child, not readable
    post(null);
    expect(f.state.reads).toBe(0);
  });

  it('a readable child that replaced its own parent still ends its pending state by reporting', () => {
    const { c, f } = pendingOne();
    readable(f);
    (f.win as { parent: unknown }).parent = {};
    f.report([INSIDE]);
    expect(c.snapshot()).toEqual([PLACED]);
  });

  it('a report while a frame cannot be read is reported, not thrown', () => {
    const onError = vi.fn();
    const { f } = pendingOne({ onError });
    Object.defineProperty(f.el, 'contentWindow', {
      configurable: true,
      get: () => {
        throw new Error('no');
      },
    });
    const stray = frame();
    expect(() => stray.report()).not.toThrow();
    expect(onError).toHaveBeenCalled();
  });

  it('its trusted load, with a document that cannot be read and has not reported: masked until it reports', () => {
    const { c, load, f } = pendingOne();
    load(f.el);
    expect(c.snapshot()).toEqual([WHOLE]);
    f.report([INSIDE]);
    expect(c.snapshot()).toEqual([PLACED]);
  });

  it('its load while it cannot be read is reported, not thrown', () => {
    const onError = vi.fn();
    const { load, f } = pendingOne({ onError });
    Object.defineProperty(f.el, 'contentWindow', {
      configurable: true,
      get: () => {
        throw new Error('no');
      },
    });
    expect(() => load(f.el)).not.toThrow();
    expect(onError).toHaveBeenCalled();
  });

  it('its trusted load, with a readable document: read as today, and pushed', () => {
    const { c, pushed, load, f } = pendingOne();
    readable(f);
    load(f.el);
    expect(f.state.reads).toBeGreaterThan(0);
    expect(c.snapshot()).toEqual(pushed.at(-1));
    expect(c.snapshot()).toEqual([PLACED]); // attached to: its field is masked, neither the frame nor the whole view
  });

  it('a load the page dispatched itself changes nothing and reads nothing', () => {
    const { c, load, f } = pendingOne();
    load(f.el, false);
    expect(c.snapshot()).toEqual([WHOLE]);
    expect(f.state.reads).toBe(0);
  });

  it('under maskSilentFrames too: not read, masked whole, and its report places it', () => {
    const { c } = compose({ maskSilentFrames: true });
    const f = frame();
    f.add();
    expect(c.snapshot()).toEqual([WHOLE]);
    expect(f.state.reads).toBe(0);
    f.report([INSIDE]);
    expect(c.snapshot()).toEqual([PLACED]);
  });
});

describe('leaving the pending state by any other way does not uncover it (#921)', () => {
  const pendingOne = () => {
    const r = compose();
    const f = frame();
    f.add();
    r.c.snapshot();
    return { ...r, f };
  };

  for (const [name, change] of [
    [
      'is sandboxed',
      (el: HTMLElement) => el.setAttribute('sandbox', 'allow-scripts allow-same-origin'),
    ],
    ['gets a srcdoc', (el: HTMLElement) => el.setAttribute('srcdoc', '<p></p>')],
    ['is pointed at about:blank', (el: HTMLElement) => el.setAttribute('src', 'about:blank')],
    ['loses its src', (el: HTMLElement) => el.removeAttribute('src')],
    ['is moved', (el: HTMLElement) => void document.body.prepend(el)],
  ] as const) {
    it(`a frame that ${name} stays masked whole and unread until it loads or reports`, () => {
      const { c, f } = pendingOne();
      change(f.el);
      expect(c.snapshot()).toContainEqual(WHOLE);
      expect(f.state.reads).toBe(0);
    });
  }

  it('a second start does not take it for a frame that was there before', () => {
    const { c, f } = pendingOne();
    c.start();
    expect(c.snapshot()).toEqual([WHOLE]);
    expect(f.state.reads).toBe(0);
  });

  /** A composer that hears no `load`, or that cannot listen for one. */
  const withoutLoads = (fail: boolean) => {
    const add = document.addEventListener.bind(document);
    vi.spyOn(document, 'addEventListener').mockImplementation(((t: string, l: EventListener) => {
      if (t !== 'load') add(t, l, true);
      else if (fail) throw new Error('no');
    }) as never);
    const onError = vi.fn();
    const c = createObscuringComposer({
      document: document as never,
      window: window as never,
      isTopFrame: true,
      resizeObserver: Sizes as never,
      onCompose: () => {},
      onError,
    });
    made.push(c);
    c.start();
    return { c, onError };
  };

  it('an empty src is not a frame that is loading', () => {
    const { c } = withoutLoads(false); // its own `load`, fired at insertion, must not be what ends it
    const f = frame({ src: '' });
    Object.defineProperty(f.el, 'src', { value: window.location.href }); // as browsers resolve it
    f.add();
    c.snapshot();
    expect(f.state.reads).toBeGreaterThan(0);
  });

  it('the rule is off where a load cannot be listened for', () => {
    const { c, onError } = withoutLoads(true);
    const f = frame();
    f.add();
    c.snapshot();
    expect(f.state.reads).toBeGreaterThan(0);
    expect(onError).toHaveBeenCalled();
  });

  it('a frame in a shadow root is read as today: its `load` cannot be counted on to be heard', () => {
    const host = document.body.appendChild(document.createElement('div'));
    const root = host.attachShadow({ mode: 'open' });
    const { c } = compose();
    const f = frame();
    root.appendChild(f.el);
    c.snapshot();
    expect(f.state.reads).toBeGreaterThan(0);
  });

  it('a load event whose target cannot be read throws nothing into the page', () => {
    const onError = vi.fn();
    const { hear } = compose({ onError });
    const event = {
      get target(): unknown {
        throw new Error('no');
      },
    };
    expect(() => hear(event)).not.toThrow();
    expect(onError).toHaveBeenCalled();
  });

  it('a stopped composer keeps no pending frame', () => {
    const { c } = pendingOne();
    c.stop();
    expect(c.snapshot()).toEqual([]);
  });
});

describe('where the frames cannot be listed at start (#921)', () => {
  it('the rule is off, and start does not fail', () => {
    const real = document.querySelectorAll.bind(document);
    const onError = vi.fn();
    const q = vi.spyOn(document, 'querySelectorAll').mockImplementation(((s: string) => {
      if (s === 'iframe') throw new Error('no');
      return real(s);
    }) as never);
    const { c } = compose({ onError });
    q.mockRestore();
    const f = frame();
    f.add();
    c.snapshot();
    expect(f.state.reads).toBeGreaterThan(0);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('the report of an about:blank document says so (#921)', () => {
  const child = (url: string) => {
    const posted: Array<Record<string, unknown>> = [];
    const doc = document.implementation.createHTMLDocument('');
    Object.defineProperty(doc, 'URL', { value: url });
    const c = createObscuringComposer({
      document: doc as never,
      window: {
        addEventListener: () => {},
        removeEventListener: () => {},
        getComputedStyle: () => undefined,
        parent: { postMessage: (m: unknown) => void posted.push(m as Record<string, unknown>) },
      } as never,
      isTopFrame: false,
      selfWindow: {},
    });
    made.push(c);
    c.start();
    return posted;
  };
  it('marks it', () => {
    expect(child('about:blank').at(-1)).toMatchObject({ b: 1 });
  });
  it('marks no other', () => {
    expect(child('https://other.test/a').at(-1)).not.toHaveProperty('b');
  });
});
