// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { getShadowTracker } from './shadow-roots';

// #904: a script that receives no events (a `Content-Security-Policy: sandbox` document on iOS shows its parent no attribute) says so in its report
// (`h: 0`), and the parent masks that frame whole. The TOP frame asks itself the same question: a top page like that is masked as a whole view.
getShadowTracker();

const made: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  document.body.innerHTML = '';
  delete (document as unknown as { activeElement?: unknown }).activeElement;
  delete (document as unknown as { readyState?: unknown }).readyState;
});
const tick = () => new Promise((r) => setTimeout(r, 30));
const WHOLE = { type: 'hidden', top: 50, left: 40, bottom: 350, right: 340 };
const box = (el: Element) => {
  (el as HTMLElement).getBoundingClientRect = () =>
    ({ top: 50, left: 40, bottom: 350, right: 340 }) as DOMRect;
  Object.defineProperty(el, 'offsetWidth', { value: 300 });
  Object.defineProperty(el, 'offsetHeight', { value: 300 });
};
/** A cross-origin frame stand-in: a window, no readable document. */
const frame = () => {
  const el = document.body.appendChild(document.createElement('iframe'));
  box(el);
  const win = { parent: window };
  Object.defineProperty(el, 'contentDocument', { value: null });
  Object.defineProperty(el, 'contentWindow', { value: win });
  return { el, win };
};
const report = (win: unknown, extra: Record<string, unknown>, areas: unknown[] = []) => {
  const event = new MessageEvent('message', {
    data: { __bugsee_secure_bubble: 1, areas, ...extra },
  });
  Object.defineProperty(event, 'source', { value: win });
  window.dispatchEvent(event);
};
const compose = (extra: Record<string, unknown> = {}) => {
  const pushed: unknown[][] = [];
  const c = createObscuringComposer({
    document: document as never,
    window: window as never,
    isTopFrame: true,
    onCompose: (a) => void pushed.push(a),
    ...extra,
  });
  made.push(c);
  c.start();
  return { c, pushed };
};
const A = { type: 'text', top: 1, left: 2, bottom: 3, right: 4 };
const PLACED = { type: 'text', top: 53, left: 44, bottom: 55, right: 46 };
const windowWith = (dispatch: (e: Event) => unknown, more: Record<string, unknown> = {}) => ({
  addEventListener: window.addEventListener.bind(window),
  removeEventListener: window.removeEventListener.bind(window),
  getComputedStyle: window.getComputedStyle.bind(window),
  dispatchEvent: dispatch,
  ...more,
});

// The whole view: the video of a page like that is blacked out, and the keyboard hidden (no focus event will ever say a field took it).
const VIEW = {
  type: 'text',
  top: 0,
  left: 0,
  bottom: 10_000_000,
  right: 10_000_000,
  focused: true,
};
/** A script-disabled document parses `<noscript>` into elements; jsdom parses it as a page that runs scripts does, so a blind page is stubbed. */
const stubDivs = (innerHTML: () => void, childElementCount: number) => {
  const real = document.createElement.bind(document);
  return vi.spyOn(document, 'createElement').mockImplementation(((tag: string) =>
    tag === 'div'
      ? {
          set innerHTML(_: string) {
            innerHTML();
          },
          firstElementChild: { childElementCount },
        }
      : real(tag)) as never);
};
const noScripts = () => stubDivs(() => {}, 1);
/** A window that records its listeners, so a test can deliver a "real" (trusted) event. */
const topWindow = (dispatch: (e: Event) => unknown, more: Record<string, unknown> = {}) => {
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const win = {
    addEventListener: (t: string, l: (e: unknown) => void) => {
      listeners.set(t, (listeners.get(t) ?? new Set()).add(l));
    },
    removeEventListener: (t: string, l: (e: unknown) => void) => {
      listeners.get(t)?.delete(l);
    },
    getComputedStyle: window.getComputedStyle.bind(window),
    dispatchEvent: dispatch,
    scrollX: 0,
    scrollY: 0,
    ...more,
  };
  const deliver = (type: string, isTrusted: boolean) => {
    for (const l of [...(listeners.get(type) ?? [])]) l({ type, isTrusted });
  };
  const count = () => [...listeners.values()].reduce((n, set) => n + set.size, 0);
  return { win, deliver, count };
};
const field = () => {
  const el = document.body.appendChild(document.createElement('input'));
  el.type = 'password';
  el.getBoundingClientRect = () =>
    ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
};
const FIELD = { type: 'text', top: 10, left: 20, bottom: 40, right: 120 };

describe('a top page that runs no scripts is masked as a whole view (#904)', () => {
  let parser: { mockRestore(): void } | undefined;
  afterEach(() => {
    parser?.mockRestore();
    parser = undefined;
  });
  it('in the first push and in a pull, with the keyboard flag, not shifted by the scroll', () => {
    field();
    parser = noScripts();
    const { win } = topWindow(() => true, { scrollY: 300 });
    const { c, pushed } = compose({ window: win as never });
    expect(pushed[0]).toEqual([VIEW]);
    expect(c.snapshot()).toEqual([VIEW]);
  });

  it('reports why through onError, once', () => {
    parser = noScripts();
    const errors: unknown[] = [];
    const { win } = topWindow(() => true);
    const { c } = compose({ window: win as never, onError: (e: unknown) => errors.push(e) });
    c.snapshot();
    c.refresh();
    expect(errors).toEqual([
      new Error('Bugsee: this page runs no scripts, so the whole WebView is masked'),
    ]);
  });

  for (const [name, dispatch] of [
    ['swallows the probe', () => true],
    [
      'throws from dispatchEvent',
      () => {
        throw new Error('patched');
      },
    ],
  ] as const) {
    it(`a page that runs scripts and ${name} is NOT masked: the parser is the second sign`, () => {
      field();
      frame();
      const errors: unknown[] = [];
      const { win } = topWindow(dispatch);
      const { c } = compose({ window: win as never, onError: (e: unknown) => errors.push(e) });
      expect(c.snapshot()).toEqual([FIELD]);
      expect(errors).toEqual([]);
    });
  }

  it('a parser that yields no element at all is no sign', () => {
    field();
    const real = document.createElement.bind(document);
    parser = vi
      .spyOn(document, 'createElement')
      .mockImplementation(((tag: string) =>
        tag === 'div' ? { innerHTML: '', firstElementChild: null } : real(tag)) as never);
    const { win } = topWindow(() => true);
    expect(compose({ window: win as never }).c.snapshot()).toEqual([FIELD]);
  });

  it('on a document that is not text/html the parser proves nothing (XML parses <noscript> into elements): only the media feature speaks', () => {
    field();
    parser = noScripts();
    Object.defineProperty(document, 'contentType', {
      get: () => 'application/xhtml+xml',
      configurable: true,
    });
    try {
      const { win } = topWindow(() => true);
      expect(compose({ window: win as never }).c.snapshot()).toEqual([FIELD]);
      const off = topWindow(() => true, { matchMedia: () => ({ matches: true }) });
      expect(compose({ window: off.win as never }).c.snapshot()).toEqual([VIEW]);
    } finally {
      delete (document as unknown as { contentType?: unknown }).contentType;
    }
  });

  for (const [name, innerHTML] of [
    ['answered no', () => {}],
    [
      'refused',
      () => {
        throw new TypeError('TrustedHTML');
      },
    ],
  ] as const) {
    it(`the parser is asked once, when it ${name}: a refusal is a CSP violation the page reports`, () => {
      let asked = 0;
      parser = stubDivs(() => {
        asked += 1;
        innerHTML();
      }, 0);
      const { win } = topWindow(() => true);
      const { c } = compose({ window: win as never });
      c.snapshot();
      c.snapshot();
      expect(asked).toBe(1);
    });
  }

  it('at document start it posts again once the document has loaded: the media feature may only then say yes', () => {
    let state = 'loading';
    Object.defineProperty(document, 'readyState', { get: () => state, configurable: true });
    parser = stubDivs(() => {
      throw new TypeError('TrustedHTML');
    }, 0);
    const callbacks: Array<() => void> = [];
    class Observer {
      constructor(cb: () => void) {
        callbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    }
    let off = false;
    const { win } = topWindow(() => true, {
      IntersectionObserver: Observer,
      matchMedia: () => ({ matches: off }),
    });
    const { pushed } = compose({ window: win as never });
    off = true;
    state = 'complete';
    for (const cb of callbacks) cb();
    expect(pushed[pushed.length - 1]).toEqual([VIEW]);
  });

  it('a top page that hears its probe is not asked about scripts at all', () => {
    field();
    const spy = vi.spyOn(document, 'createElement');
    try {
      const { c } = compose({ window: windowWith((e) => window.dispatchEvent(e)) as never });
      expect(c.snapshot()).toEqual([FIELD]);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  /** A Trusted Types page refuses `innerHTML`: the media feature answers then, and is asked again at each compose (WebKit lies at document start). */
  const trustedTypes = () =>
    stubDivs(() => {
      throw new TypeError('This assignment requires a TrustedHTML');
    }, 0);
  it('where innerHTML is refused the scripting media feature answers, asked again until it says yes', () => {
    const spy = trustedTypes();
    try {
      field();
      let off = false;
      const asked: string[] = [];
      const { win } = topWindow(() => true, {
        matchMedia: (q: string) => {
          asked.push(q);
          return { matches: off };
        },
      });
      const { c } = compose({ window: win as never });
      expect(c.snapshot()).toEqual([FIELD]);
      off = true;
      expect(c.snapshot()).toEqual([VIEW]);
      expect(asked[0]).toBe('(scripting: none)');
    } finally {
      spy.mockRestore();
    }
  });
  it('with neither sign readable the page is composed by field', () => {
    const spy = trustedTypes();
    try {
      field();
      const { win } = topWindow(() => true);
      expect(compose({ window: win as never }).c.snapshot()).toEqual([FIELD]);
      const { win: broken } = topWindow(() => true, {
        matchMedia: () => {
          throw new Error('patched');
        },
      });
      expect(compose({ window: broken as never }).c.snapshot()).toEqual([FIELD]);
    } finally {
      spy.mockRestore();
    }
  });

  for (const type of [
    'message',
    'scroll',
    'resize',
    'focus',
    'blur',
    'load',
    'pointerdown',
    'keydown',
  ]) {
    it(`recovers at the first real ${type} event, and pushes the field rects`, () => {
      field();
      parser = noScripts();
      const { win, deliver } = topWindow(() => true);
      const { c, pushed } = compose({ window: win as never });
      deliver(type, false); // a page-made event proves nothing
      expect(c.snapshot()).toEqual([VIEW]);
      const before = pushed.length;
      deliver(type, true);
      expect(pushed.length).toBeGreaterThan(before);
      expect(pushed[pushed.length - 1]).toEqual([FIELD]);
      expect(c.snapshot()).toEqual([FIELD]);
    });
  }

  it('stop() takes the recovery listeners with it', () => {
    parser = noScripts();
    const { win, count } = topWindow(() => true);
    const { c } = compose({ window: win as never });
    c.stop();
    expect(count()).toBe(0);
  });

  it('a sub-frame is not judged by the parser: an unheard probe alone marks it', () => {
    const sent: Array<Record<string, unknown>> = [];
    const c = createObscuringComposer({
      document: document as never,
      window: {
        ...windowWith(() => true),
        parent: { postMessage: (m: Record<string, unknown>) => sent.push(m) },
      } as never,
      isTopFrame: false,
    });
    made.push(c);
    c.start();
    expect(sent[0]?.h).toBe(0);
  });
});

describe('a frame script that receives no events says so (#904)', () => {
  const posts = (dispatch: ((e: Event) => unknown) | undefined, refuseFirst = false) => {
    const sent: Array<Record<string, unknown>> = [];
    let calls = 0;
    const c = createObscuringComposer({
      document: document as never,
      window: {
        ...windowWith(dispatch as never),
        ...(dispatch === undefined ? { dispatchEvent: undefined } : {}),
        parent: {
          postMessage: (m: Record<string, unknown>) => {
            calls += 1;
            if (refuseFirst && calls === 1) {
              throw new Error('refused');
            }
            sent.push(m);
          },
        },
      } as never,
      isTopFrame: false,
      onError: () => {},
    });
    made.push(c);
    c.start();
    return sent[sent.length - 1] as Record<string, unknown>;
  };

  it('unheard or a throwing probe: h: 0; heard: h: 1; no way to ask: nothing', () => {
    expect(posts(() => true).h).toBe(0);
    expect(
      posts(() => {
        throw new Error('patched');
      }).h,
    ).toBe(0);
    expect(posts((e) => window.dispatchEvent(e)).h).toBe(1);
    expect(posts(undefined)).not.toHaveProperty('h');
  });

  it('the whole-frame answer of a failed post says it too', () => {
    expect(posts(() => true, true).h).toBe(0);
  });
});

describe('a report that says its script receives no events keeps the frame whole (#904)', () => {
  it('whole in the push and the pull, its areas not placed; a proven report of a later document lifts it', () => {
    const { win } = frame();
    const { c, pushed } = compose();
    report(win, { h: 0 }, [A]);
    expect(pushed[pushed.length - 1]).toEqual([WHOLE]);
    expect(c.snapshot()).toEqual([WHOLE]);
    report(win, { h: 1 }, [A]);
    expect(c.snapshot()).toEqual([PLACED]);
  });

  it('an older script (no marker) is placed by field, and lifts an unheard unreadable frame (another document may be there)', () => {
    const { win } = frame();
    const { c } = compose();
    report(win, {}, [A]);
    expect(c.snapshot()).toEqual([PLACED]);
    report(win, { h: 0 }, [A]);
    report(win, {}, [A]);
    expect(c.snapshot()).toEqual([PLACED]);
  });

  it('an attached same-origin frame cannot lift its own mark with a later report of the same document that omits it', () => {
    const el = document.body.appendChild(document.createElement('iframe'));
    box(el);
    let child = document.implementation.createHTMLDocument('child');
    const win = {
      parent: window,
      get document() {
        return child;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      getComputedStyle: window.getComputedStyle.bind(window),
    };
    Object.defineProperty(el, 'contentDocument', { get: () => child });
    Object.defineProperty(el, 'contentWindow', { value: win });
    const { c, pushed } = compose();
    report(win, { h: 0 });
    expect(pushed[pushed.length - 1]).toEqual([WHOLE]);
    const from = pushed.length;
    report(win, {});
    report(win, { h: 1 });
    for (const push of pushed.slice(from)) expect(push).toEqual([WHOLE]);
    expect(c.snapshot()).toEqual([WHOLE]);
    child = document.implementation.createHTMLDocument('next'); // a navigation: the mark was the old document's
    report(win, {}, [A]);
    expect(pushed[pushed.length - 1]).toEqual([PLACED]); // the push of the report itself: a pull would read the document afresh
  });

  /** A readable same-origin child whose document can be replaced. `scripted`: the document it shows runs a frame script that passes the liveness probe;
   *  otherwise it has none, and the parent may attach to it. */
  const readable = (scripted: boolean) => {
    const el = document.body.appendChild(document.createElement('iframe'));
    box(el);
    const state = { doc: document.implementation.createHTMLDocument('first') };
    const win = {
      parent: window,
      get document() {
        return state.doc;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      getComputedStyle: window.getComputedStyle.bind(window),
    };
    Object.defineProperty(el, 'contentDocument', { get: () => state.doc });
    Object.defineProperty(el, 'contentWindow', { value: win });
    if (scripted) {
      (state.doc as unknown as Record<symbol, unknown>)[Symbol.for('__bugsee_frame_script')] = () =>
        true;
    }
    const navigate = () => {
      state.doc = document.implementation.createHTMLDocument('next');
      el.dispatchEvent(new Event('load'));
    };
    return { el, win, navigate };
  };

  // The parent reads the window's document when a report is HANDLED: an `h: 0` still in flight across a navigation marks the next document.
  it('a late mark on the next document is lifted by the proven report of its own, different, instance', () => {
    const { win } = readable(true);
    const { c, pushed } = compose();
    report(win, { h: 0, n: 'old', q: 7 }); // sent by the document before, handled now
    expect(c.snapshot()).toEqual([WHOLE]);
    report(win, { h: 1, n: 'new', q: 1 }, [A]);
    expect(pushed[pushed.length - 1]).toEqual([PLACED]);
  });

  it('the instance that said it is unheard cannot prove itself, and another instance without the proof lifts nothing', () => {
    const { win } = readable(true);
    const { pushed } = compose();
    report(win, { h: 0, n: 'x', q: 1 });
    const from = pushed.length;
    report(win, { h: 1, n: 'x', q: 2 });
    report(win, { n: 'y', q: 1 });
    report(win, { h: '1', n: 'y', q: 2 });
    for (const push of pushed.slice(from)) expect(push).toEqual([WHOLE]);
    expect(pushed[pushed.length - 1]).toEqual([WHOLE]);
  });

  it('a late mark on a next document with no frame script stays (over-masks), and clears at the next navigation', async () => {
    const { win, navigate } = readable(false);
    const { c } = compose();
    report(win, { h: 0, n: 'old', q: 7 });
    expect(c.snapshot()).toEqual([WHOLE]);
    await tick();
    expect(c.snapshot()).toEqual([WHOLE]);
    navigate();
    await tick();
    expect(c.snapshot()).toEqual([]);
  });

  for (const h of [false, '0', null]) {
    it(`only the explicit number 0 marks: h = ${JSON.stringify(h)} does not`, () => {
      const { win } = frame();
      const { c } = compose();
      report(win, { h }, [A]);
      expect(c.snapshot()).toEqual([PLACED]);
    });
  }

  it('a load of such a frame keeps it whole (nothing says what the next document is)', () => {
    const { el, win } = frame();
    const { c } = compose();
    report(win, { h: 0 }, [A]);
    el.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual([WHOLE]);
  });

  it('with maskSilentFrames such a report does not lift the mask', () => {
    const { win } = frame();
    const { c } = compose({ maskSilentFrames: true });
    report(win, { h: 0 }, [A]);
    expect(c.snapshot()).toEqual([WHOLE]);
  });

  it('a same-origin frame the parent attached to: its report releases the attachment, and the frame stays whole through later syncs', async () => {
    const el = document.body.appendChild(document.createElement('iframe'));
    box(el);
    const d = el.contentDocument as Document;
    const field = d.body.appendChild(d.createElement('input'));
    field.type = 'password';
    field.getBoundingClientRect = () =>
      ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
    const { c, pushed } = compose();
    expect(pushed[pushed.length - 1]).toEqual([expect.objectContaining({ type: 'text' })]);
    report(el.contentWindow, { h: 0 }, [A]); // (no liveness stamp: its script hears no probe)
    expect(pushed[pushed.length - 1]).toEqual([WHOLE]);
    document.body.appendChild(document.createElement('p'));
    await tick();
    field.type = 'text';
    d.body.appendChild(d.createElement('input'));
    await tick();
    expect(c.snapshot()).toEqual([WHOLE]);
  });

  /** An attached frame whose window is reused across documents. */
  const reused = () => {
    const make = (withField: boolean) => {
      const d = document.implementation.createHTMLDocument('d');
      if (withField) {
        const f = d.body.appendChild(d.createElement('input'));
        f.type = 'password';
        f.getBoundingClientRect = () =>
          ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
      }
      return d;
    };
    const el = document.body.appendChild(document.createElement('iframe'));
    box(el);
    const state = { doc: make(true) };
    const win = {
      parent: window,
      addEventListener: () => {},
      removeEventListener: () => {},
      getComputedStyle: window.getComputedStyle.bind(window),
      get document() {
        return state.doc;
      },
    };
    Object.defineProperty(el, 'contentWindow', { value: win });
    Object.defineProperty(el, 'contentDocument', { get: () => state.doc });
    return { el, win, state, make };
  };

  it('an attachment to ANOTHER document of that window lifts the mark: that document is read from here', async () => {
    const { win, state, make } = reused();
    const { c } = compose();
    report(win, { h: 0 }, [A]);
    expect(c.snapshot()).toEqual([WHOLE]);
    state.doc = make(true); // a navigation to a same-origin document nothing was injected into
    document.body.appendChild(document.createElement('p'));
    await tick();
    expect(c.snapshot()).toEqual([expect.objectContaining({ type: 'text' })]);
    expect(c.snapshot()).not.toEqual([WHOLE]);
  });

  it('focus moving into and out of such a frame pushes the keyboard flag (only a blur / focus on the window says so)', async () => {
    const { el, win } = frame();
    const { pushed } = compose();
    report(win, { h: 0 });
    const focusOn = async (target: Element) => {
      Object.defineProperty(document, 'activeElement', { get: () => target, configurable: true });
      window.dispatchEvent(new Event('blur'));
      await tick();
      return pushed[pushed.length - 1];
    };
    expect(await focusOn(el)).toEqual([{ ...WHOLE, type: 'text', focused: true }]);
    expect(await focusOn(document.body)).toEqual([WHOLE]);
  });

  it('a whole frame that moves is pushed again', () => {
    const { el, win } = frame();
    const { pushed } = compose();
    report(win, { h: 0 });
    window.dispatchEvent(new Event('resize'));
    return tick().then(async () => {
      const before = pushed.length;
      el.getBoundingClientRect = () => ({ top: 80, left: 40, bottom: 380, right: 340 }) as DOMRect;
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 200));
      expect(pushed.length).toBeGreaterThan(before);
      expect(pushed[pushed.length - 1]).toEqual([{ ...WHOLE, top: 80, bottom: 380 }]);
    });
  });
});

// MooTools, loaded before our late-injected script, replaces `window.Event` with one that throws on a type string (#907).
describe('a page that replaced window.Event', () => {
  const replaced = () =>
    vi.stubGlobal('Event', (): never => {
      throw new TypeError('not the platform Event');
    });
  afterEach(() => vi.unstubAllGlobals());

  it('is not taken for a page that receives no events', () => {
    replaced();
    const parser = noScripts(); // only the probe can then tell this page from one that runs no scripts
    const { c } = compose();
    expect(c.snapshot()).toEqual([]);
    parser.mockRestore();
  });

  it('a child frame still answers for its own document', () => {
    replaced();
    compose({
      isTopFrame: false,
      window: windowWith((e) => window.dispatchEvent(e), { parent: window }),
    });
    const stamp = (document as unknown as Record<symbol, () => boolean>)[
      Symbol.for('__bugsee_frame_script')
    ];
    expect(stamp?.()).toBe(true);
  });
});
