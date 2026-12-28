// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { createShadowTracker, getShadowTracker } from './shadow-roots';

// #965: while a frame navigates the engine keeps the OLD document's pixels on screen until the new one has painted. A frame's new document says
// `u: 1` until then, and the parent keeps the frame masked whole.
getShadowTracker();

/** The waits the composer asked for; a window listed in `unpainted` has one. */
const paint = vi.hoisted(() => ({
  unpainted: new Set<unknown>(),
  waits: [] as Array<{ win: unknown; doc: unknown; painted(): void; stopped: boolean }>,
}));
vi.mock('./paint', () => ({
  awaitPaint: (win: unknown, doc: unknown, done: () => void) => {
    if (!paint.unpainted.has(win)) return undefined;
    let waiting = true;
    const wait = {
      win,
      doc,
      stopped: false,
      painted: () => {
        waiting = false;
        done();
      },
    };
    paint.waits.push(wait);
    return {
      pending: () => waiting,
      stop: () => {
        wait.stopped = true;
        waiting = false;
      },
    };
  },
}));
beforeEach(() => {
  paint.unpainted.clear();
  paint.waits.length = 0;
});

const made: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  document.body.innerHTML = '';
});
const A = { type: 'text', top: 1, left: 2, bottom: 3, right: 4 };
const PLACED_A = { type: 'text', top: 53, left: 44, bottom: 55, right: 46 };
const STAMP = Symbol.for('__bugsee_frame_script');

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

/** An iframe whose window reuses ONE object across documents; `readable` flips it to a cross-origin one (document throws, contentDocument null). */
const reusedWindowFrame = (
  withField = true,
  tag = 'iframe',
  parent: ParentNode = document.body,
) => {
  const frame = parent.appendChild(document.createElement(tag)) as HTMLIFrameElement;
  frame.getBoundingClientRect = () => ({ top: 50, left: 40, bottom: 350, right: 340 }) as DOMRect;
  Object.defineProperty(frame, 'offsetWidth', { value: 300 });
  Object.defineProperty(frame, 'offsetHeight', { value: 300 });
  const state = { doc: document.implementation.createHTMLDocument('d1'), readable: true };
  if (withField) {
    const field = state.doc.body.appendChild(state.doc.createElement('input'));
    field.type = 'password';
    field.getBoundingClientRect = () =>
      ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
  }
  const listeners = new Map<string, Array<(e: unknown) => void>>();
  const win = {
    parent: window,
    addEventListener: (t: string, l: (e: unknown) => void) => {
      listeners.set(t, [...(listeners.get(t) ?? []), l]);
    },
    removeEventListener: (t: string, l: (e: unknown) => void) => {
      listeners.set(
        t,
        (listeners.get(t) ?? []).filter((x) => x !== l),
      );
    },
    getComputedStyle: window.getComputedStyle.bind(window),
    get document(): Document {
      if (!state.readable) {
        throw new Error('cross-origin');
      }
      return state.doc;
    },
  };
  Object.defineProperty(frame, 'contentWindow', { value: win, configurable: true });
  Object.defineProperty(frame, 'contentDocument', {
    get: () => (state.readable ? state.doc : null),
    configurable: true,
  });
  const fire = (type: string, extra: Record<string, unknown> = {}, trusted = true) => {
    const event = { type, isTrusted: trusted, ...extra };
    for (const l of listeners.get(type) ?? []) l(event);
  };
  return { frame, win, state, fire, listeners };
};
const bubble = (
  win: unknown,
  areas: unknown[],
  stamp: boolean,
  extra: Record<string, unknown> = {},
) => {
  if (stamp) {
    try {
      ((win as Window).document as unknown as Record<symbol, unknown>)[STAMP] = () => true;
    } catch {
      // an unreadable document: nothing to stamp
    }
  }
  const event = new MessageEvent('message', {
    data: { __bugsee_secure_bubble: 1, areas, ...extra },
  });
  Object.defineProperty(event, 'source', { value: win });
  window.dispatchEvent(event);
};
const whole = { type: 'hidden', top: 50, left: 40, bottom: 350, right: 340 };
const fine = (c: { snapshot(): Array<{ type: string }> }) =>
  c.snapshot().filter((a) => a.type === 'text');

describe("a parent and a frame script's unpainted document (#965)", () => {
  const scripted = (there: 'after start' | 'at start' = 'after start') => {
    let c = there === 'after start' ? compose().c : undefined;
    const f = reusedWindowFrame(false);
    f.state.readable = false; // another origin: the parent only has what the frame's script says
    c ??= compose().c;
    const report = (extra: Record<string, unknown>, areas: unknown[] = [A]) =>
      bubble(f.win, areas, false, extra);
    return { c, report, win: f.win };
  };

  it('takes the report of a first document by field, painted or not', () => {
    const { c, report } = scripted();
    report({ n: 'one', q: 1, u: 1 });
    expect(c.snapshot()).toEqual([PLACED_A]);
  });

  // The old document may never have said anything (no script of ours, or no scripts at all): masked whole, it may show a field.
  describe('over a document that was never heard from', () => {
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    /** A load, and the task in which a report already on its way would be handled. */
    const load = async (frame: Element) => {
      frame.dispatchEvent(new Event('load'));
      await tick();
    };

    it('holds the first report in a frame that was there at start', () => {
      const { c, report } = scripted('at start');
      report({ n: 'two', q: 1, u: 1 }, []);
      expect(c.snapshot()).toEqual([whole]);
      report({ n: 'two', q: 2, u: 1 }, []);
      expect(c.snapshot()).toEqual([whole]);
      report({ n: 'two', q: 3 }, []);
      expect(c.snapshot()).toEqual([]);
    });

    it.each([
      ['in the default mode', {}],
      ['under maskSilentFrames', { maskSilentFrames: true }],
    ])('holds the first report after a load that said nothing, %s', async (_name, mode) => {
      const { c } = compose(mode);
      const f = reusedWindowFrame(false);
      f.state.readable = false;
      await load(f.frame);
      bubble(f.win, [], false, { n: 'two', q: 1, u: 1 });
      expect(c.snapshot()).toEqual([whole]);
      bubble(f.win, [], false, { n: 'two', q: 2 });
      expect(c.snapshot()).toEqual([]);
    });

    it('holds it in a sandboxed frame, proof or not', async () => {
      const { c } = compose();
      const f = reusedWindowFrame(false);
      f.state.readable = false;
      f.frame.setAttribute('sandbox', '');
      await load(f.frame);
      bubble(f.win, [], false, { n: 'two', q: 1, u: 1, h: 1 });
      expect(c.snapshot()).toEqual([whole]);
    });

    it('does not hold the first document of a frame that has loaded nothing', () => {
      const { c } = compose({ maskSilentFrames: true });
      const f = reusedWindowFrame(false);
      f.state.readable = false;
      bubble(f.win, [], false, { n: 'one', q: 1, u: 1 });
      expect(c.snapshot()).toEqual([]);
    });

    it('takes a document read after its load for heard: its own load holds nothing', async () => {
      const { c } = compose();
      const f = reusedWindowFrame();
      paint.unpainted.add(f.win);
      f.frame.dispatchEvent(new Event('load'));
      expect(c.snapshot()).not.toContainEqual(whole);
      expect(fine(c)).toHaveLength(1);
    });

    // An `http(s)` frame added after the start is pending: its trusted load without a report is the other way a silent document arrives.
    it('holds the first report after a pending frame loaded silent', async () => {
      // the composer's own `load` listener: a dispatched event is never trusted, and only a trusted load ends a pending frame
      const spy = vi.spyOn(document, 'addEventListener');
      const { c } = compose();
      const onLoad = spy.mock.calls.find(([type]) => type === 'load')?.[1] as (e: unknown) => void;
      spy.mockRestore();
      // not yet in the page: its `src` and its window are there before anything looks at it
      const el = document.createElement('iframe');
      el.setAttribute('src', 'https://other.test/a');
      el.getBoundingClientRect = () => ({ top: 50, left: 40, bottom: 350, right: 340 }) as DOMRect;
      Object.defineProperty(el, 'offsetWidth', { value: 300 });
      Object.defineProperty(el, 'offsetHeight', { value: 300 });
      const win = {
        parent: window,
        get document(): unknown {
          throw new Error('cross-origin');
        },
      };
      Object.defineProperty(el, 'contentDocument', { get: () => null });
      Object.defineProperty(el, 'contentWindow', { get: () => win });
      document.body.appendChild(el);
      expect(c.snapshot()).toEqual([whole]); // pending
      onLoad({ target: el, isTrusted: true });
      await tick();
      bubble(win, [], false, { n: 'two', q: 1, u: 1 });
      expect(c.snapshot()).toEqual([whole]);
    });

    it('does not take a later load of a heard, fieldless document for a silent one', async () => {
      const { c } = compose();
      const f = reusedWindowFrame(false);
      f.state.readable = false;
      bubble(f.win, [], false, { n: 'one', q: 1 });
      await load(f.frame);
      bubble(f.win, [], false, { n: 'two', q: 1, u: 1 });
      expect(c.snapshot()).toEqual([]);
    });

    // A frame posts its report before its `load`, and the parent may hear the load first: that is a first load, not a silent document.
    it('does not hold a report that is on its way when the load is heard', () => {
      const { c } = compose();
      const f = reusedWindowFrame(false);
      f.state.readable = false;
      f.frame.dispatchEvent(new Event('load'));
      bubble(f.win, [], false, { n: 'one', q: 1, u: 1 });
      expect(c.snapshot()).toEqual([]);
    });

    // the same after a navigation from a document that listed nothing: the new one's load can be heard before its report
    it('does not take a load for silent while the report of its document is on its way, after a farewell', () => {
      const { c } = compose();
      const f = reusedWindowFrame(false);
      f.state.readable = false;
      bubble(f.win, [], false, { n: 'one', q: 1 });
      window.dispatchEvent(
        new MessageEvent('message', { data: { __bugsee_secure_bubble_bye: 1, n: 'one' } }),
      );
      f.frame.dispatchEvent(new Event('load'));
      bubble(f.win, [], false, { n: 'two', q: 1, u: 1 });
      expect(c.snapshot()).toEqual([]);
    });

    // A frame script posts once more when its document has loaded: that post comes right behind the load the parent hears.
    it('keeps a held document held through its load and the report it posts then', () => {
      const { c } = compose();
      const f = reusedWindowFrame(false);
      f.state.readable = false;
      bubble(f.win, [A], false, { n: 'one', q: 1 });
      bubble(f.win, [], false, { n: 'two', q: 1, u: 1 });
      f.frame.dispatchEvent(new Event('load'));
      bubble(f.win, [], false, { n: 'two', q: 2, u: 1 });
      expect(c.snapshot()).toContainEqual(whole);
    });

    it('holds what follows a frame read at start whose document had not loaded', () => {
      const f = reusedWindowFrame();
      Object.defineProperty(f.state.doc, 'readyState', { value: 'interactive' });
      paint.unpainted.add(f.win);
      const { c } = compose();
      expect(c.snapshot()).toContainEqual(whole); // its own first read says it has not painted
      paint.waits.at(-1)?.painted();
      expect(c.snapshot()).not.toContainEqual(whole);
    });

    // N is "no masked area at all": whatever the kind, or however long the list.
    it.each([
      ['an app-marked element or a nested frame kept whole', [{ ...A, type: 'hidden' }]],
      ['a list too long to be read', Array.from({ length: 5000 }, () => A)],
      ['areas that are refused', [{ type: 'text' }]],
    ])('holds after a document that listed %s', (_name, areas) => {
      const { c } = compose();
      const f = reusedWindowFrame(false);
      f.state.readable = false;
      bubble(f.win, areas, false, { n: 'one', q: 1 });
      bubble(f.win, [], false, { n: 'two', q: 1, u: 1 });
      expect(c.snapshot()).toContainEqual(whole);
    });

    it('takes a frame it reads at start for what it reads, painted or not', () => {
      const f = reusedWindowFrame();
      Object.defineProperty(f.state.doc, 'readyState', { value: 'complete' });
      paint.unpainted.add(f.win);
      const { c } = compose();
      expect(fine(c)).toHaveLength(1);
      expect(c.snapshot()).not.toContainEqual(whole);
    });

    it.each([
      ['under maskSilentFrames, which reads nothing', { maskSilentFrames: true }, null],
      ['sandboxed, which is never read', {}, ''],
    ])('does not take one %s, for heard', (_name, mode, sandbox) => {
      const f = reusedWindowFrame();
      if (sandbox !== null) f.frame.setAttribute('sandbox', sandbox);
      const { c } = compose(mode);
      bubble(f.win, [], false, { n: 'two', q: 1, u: 1, h: 1 });
      expect(c.snapshot()).toEqual([whole]);
    });

    it('makes no such exception where fields may be on screen already', () => {
      const { c } = compose();
      const f = reusedWindowFrame(false);
      f.state.readable = false;
      bubble(f.win, [A], false, { n: 'one', q: 1 });
      window.dispatchEvent(
        new MessageEvent('message', { data: { __bugsee_secure_bubble_bye: 1, n: 'one' } }),
      );
      f.frame.dispatchEvent(new Event('load'));
      bubble(f.win, [], false, { n: 'two', q: 1, u: 1 });
      expect(c.snapshot()).toContainEqual(whole);
    });

    it.each([
      ['unpainted', { u: 1 }],
      ['painted', {}],
    ])('lets one report through so (%s), not the one after it', (_name, mark) => {
      const { c } = compose();
      const f = reusedWindowFrame(false);
      f.state.readable = false;
      f.frame.dispatchEvent(new Event('load'));
      bubble(f.win, [A], false, { n: 'one', q: 1, ...mark });
      bubble(f.win, [], false, { n: 'two', q: 1, u: 1 });
      expect(c.snapshot()).toContainEqual(whole);
    });

    it('makes no such exception where no timer can be set', () => {
      const { c } = compose();
      const f = reusedWindowFrame(false);
      f.state.readable = false;
      vi.stubGlobal('setTimeout', () => {
        throw new Error('page timer');
      });
      f.frame.dispatchEvent(new Event('load'));
      vi.unstubAllGlobals();
      bubble(f.win, [], false, { n: 'two', q: 1, u: 1 });
      expect(c.snapshot()).toEqual([whole]);
    });

    it('does not hold after the load of an empty about:blank', async () => {
      const { c } = compose();
      const f = reusedWindowFrame(false);
      await load(f.frame); // readable, `about:blank`, nothing in it
      f.state.readable = false;
      bubble(f.win, [], false, { n: 'one', q: 1, u: 1 });
      expect(c.snapshot()).toEqual([]);
    });

    // Not read here, so what is put into it later, with no `load`, is never seen: and it is masked whole until its script reports anyway.
    it.each([
      ['under maskSilentFrames', { maskSilentFrames: true }, null],
      ['sandboxed', {}, 'allow-same-origin'],
    ])('holds after the load of an empty about:blank that is not read: %s', async (_n, mode, box) => {
      const { c } = compose(mode);
      const f = reusedWindowFrame(false);
      if (box !== null) f.frame.setAttribute('sandbox', box);
      await load(f.frame);
      f.state.readable = false;
      bubble(f.win, [], false, { n: 'one', q: 1, u: 1, h: 1 });
      expect(c.snapshot()).toEqual([whole]);
    });

    it.each([
      ['another page', '/there', false],
      ['an empty one of its own', 'about:blank', true],
      ['a script URL, which loads no document', "javascript:''", true],
      ['data', 'data:text/html,x', false],
      ['', '', true],
    ])('takes an unread empty about:blank whose element asks for %s', async (_name, src, held) => {
      const { c } = compose({ maskSilentFrames: true });
      const f = reusedWindowFrame(false);
      f.frame.setAttribute('src', src);
      await load(f.frame);
      f.state.readable = false;
      bubble(f.win, [], false, { n: 'one', q: 1, u: 1 });
      expect(c.snapshot()).toEqual(held ? [whole] : []);
    });

    // every element that frames a window, wherever it is: the mask covers them all
    it.each([
      ['an <iframe> in an open shadow root', 'iframe', true],
      ['an <object>', 'object', false],
      ['a <frame>', 'frame', false],
    ])('holds the first report in %s that was there at start', (_name, tag, shadowed) => {
      const host = document.body.appendChild(document.createElement('div'));
      const root = shadowed ? host.attachShadow({ mode: 'open' }) : document.body;
      const f = reusedWindowFrame(false, tag, root);
      f.state.readable = false;
      const { c } = compose({ maskSilentFrames: true });
      bubble(f.win, [], false, { n: 'two', q: 1, u: 1 });
      expect(c.snapshot()).toEqual([whole]);
    });

    it('holds the first report in a frame of an open root made before the tracker was there', () => {
      const host = document.body.appendChild(document.createElement('div'));
      const f = reusedWindowFrame(false, 'iframe', host.attachShadow({ mode: 'open' }));
      f.state.readable = false;
      const { c } = compose({ maskSilentFrames: true, shadow: createShadowTracker({ proto: {} }) });
      bubble(f.win, [], false, { n: 'two', q: 1, u: 1 });
      expect(c.snapshot()).toEqual([whole]);
    });

    // A root that cannot be searched costs what is in it, not the care taken not to read a pending frame's window (#921).
    it('leaves pending frames pending where a shadow root cannot be searched', () => {
      let calls = 0; // fails at the first search, the one that notes what is there at start
      const bad = {
        querySelectorAll: () => {
          calls += 1;
          if (calls === 1) throw new Error('hostile root');
          return [];
        },
      };
      const tracker = createShadowTracker({ proto: {} });
      const errors: unknown[] = [];
      const { c } = compose({
        maskSilentFrames: true,
        shadow: { ...tracker, roots: () => [bad], all: () => [] },
        onError: (error: unknown) => errors.push(error),
      });
      const frame = document.createElement('iframe');
      const read = vi.fn(() => null);
      Object.defineProperty(frame, 'contentWindow', { get: read });
      frame.src = 'https://example.test/x';
      document.body.appendChild(frame);
      frame.dispatchEvent(new Event('error'));
      try {
        c.snapshot();
      } catch {
        // the compose itself fails closed on that root: only the frame's window matters here
      }
      expect(errors.length).toBeGreaterThan(0);
      expect(read).not.toHaveBeenCalled();
    });

    // L is one task, and no longer than that even where the page clears its timers.
    it('ends the exception after a load by the clock too, where the timer never runs', () => {
      const { c } = compose();
      const f = reusedWindowFrame(false);
      f.state.readable = false;
      const now = Date.now();
      vi.stubGlobal('setTimeout', () => 0);
      f.frame.dispatchEvent(new Event('load'));
      vi.unstubAllGlobals();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 5_000);
      bubble(f.win, [], false, { n: 'two', q: 1, u: 1 });
      clock.mockRestore();
      expect(c.snapshot()).toEqual([whole]);
    });

    it('takes the report where the clock throws, and holds it', () => {
      const { c } = compose();
      const f = reusedWindowFrame(false);
      f.state.readable = false;
      f.frame.dispatchEvent(new Event('load'));
      // built first: a `MessageEvent` reads the clock for itself
      const event = new MessageEvent('message', {
        data: { __bugsee_secure_bubble: 1, areas: [], n: 'two', q: 1, u: 1 },
      });
      Object.defineProperty(event, 'source', { value: f.win });
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => {
        throw new Error('page clock');
      });
      window.dispatchEvent(event);
      clock.mockRestore();
      expect(c.snapshot()).toEqual([whole]);
    });

    it('holds after the load of an about:blank that was written into', async () => {
      const { c } = compose({ maskSilentFrames: true });
      const f = reusedWindowFrame(false);
      f.state.doc.body.appendChild(f.state.doc.createElement('p'));
      await load(f.frame);
      f.state.readable = false;
      bubble(f.win, [], false, { n: 'one', q: 1, u: 1 });
      expect(c.snapshot()).toEqual([whole]);
    });

    it('forgets that the old document listed nothing once a silent one has loaded after it', async () => {
      const { c } = compose();
      const f = reusedWindowFrame(false);
      f.state.readable = false;
      bubble(f.win, [], false, { n: 'one', q: 1 });
      window.dispatchEvent(
        new MessageEvent('message', { data: { __bugsee_secure_bubble_bye: 1, n: 'one' } }),
      );
      await load(f.frame); // what replaced it has no script
      bubble(f.win, [], false, { n: 'three', q: 1, u: 1 });
      expect(c.snapshot()).toEqual([whole]);
    });
  });

  it('masks the frame whole from a new document until its report without the mark', () => {
    const { c, report } = scripted();
    report({ n: 'one', q: 1 });
    report({ n: 'two', q: 1, u: 1 });
    expect(c.snapshot()).toContainEqual(whole);
    report({ n: 'two', q: 2, u: 1 }, []);
    expect(c.snapshot()).toContainEqual(whole);
    report({ n: 'two', q: 3 });
    expect(c.snapshot()).toEqual([PLACED_A]);
  });

  it('holds nothing where the old document listed nothing', () => {
    const { c, report } = scripted();
    report({ n: 'one', q: 1 }, []);
    report({ n: 'two', q: 1, u: 1 });
    expect(c.snapshot()).toEqual([PLACED_A]);
  });

  it('holds nothing once a painted document listed nothing again', () => {
    const { c, report } = scripted();
    report({ n: 'one', q: 1 });
    report({ n: 'one', q: 2 }, []);
    report({ n: 'two', q: 1, u: 1 });
    expect(c.snapshot()).toEqual([PLACED_A]);
  });

  it('holds a second navigation made before the first one painted', () => {
    const { c, report } = scripted();
    report({ n: 'one', q: 1 });
    report({ n: 'two', q: 1, u: 1 }, []);
    report({ n: 'three', q: 1, u: 1 }, []);
    expect(c.snapshot()).toEqual([whole]);
    report({ n: 'three', q: 2 }, []);
    expect(c.snapshot()).toEqual([]);
  });

  it('takes the fields of a first document that painted later as on screen all the same', () => {
    const { c, report } = scripted();
    report({ n: 'one', q: 1, u: 1 });
    report({ n: 'two', q: 1, u: 1 }, []);
    expect(c.snapshot()).toEqual([whole]);
  });

  // #921 / #926: a first document is never masked longer for being unpainted, whatever else marked its frame.
  it('lifts the mask of a first document at its own marked report, after the frame loaded', () => {
    const { c } = compose({ maskSilentFrames: true });
    const f = reusedWindowFrame(false);
    f.state.readable = false;
    bubble(f.win, [A], false, { n: 'one', q: 1, u: 1 });
    f.frame.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toContainEqual(whole);
    bubble(f.win, [A], false, { n: 'one', q: 2, u: 1 });
    expect(c.snapshot()).toEqual([PLACED_A]);
  });

  // A report posted just before the navigation committed is handled when the window already shows the next document.
  it('does not take a late report of the old document for the new one', () => {
    const f = reusedWindowFrame(false);
    f.state.readable = false;
    const { c } = compose();
    bubble(f.win, [A], false, { n: 'one', q: 1 });
    f.state.readable = true;
    f.state.doc = document.implementation.createHTMLDocument('d2');
    bubble(f.win, [A], true, { n: 'one', q: 2 }); // the old one's last report
    bubble(f.win, [], true, { n: 'two', q: 1, u: 1 });
    expect(c.snapshot()).toContainEqual(whole);
  });

  it('takes the script of a document the parent read first for the same document', () => {
    const f = reusedWindowFrame();
    const { c } = compose();
    bubble(f.win, [A], true, { n: 'script', q: 1, u: 1 });
    expect(c.snapshot()).toEqual([PLACED_A]);
  });

  it('keeps the whole-frame mask of a farewell through an unpainted report', () => {
    const { c, report } = scripted();
    report({ n: 'one', q: 1 });
    window.dispatchEvent(
      new MessageEvent('message', { data: { __bugsee_secure_bubble_bye: 1, n: 'one' } }),
    );
    expect(c.snapshot()).toContainEqual(whole);
    report({ n: 'two', q: 1, u: 1 });
    expect(c.snapshot()).toContainEqual(whole);
    report({ n: 'two', q: 2 });
    expect(c.snapshot()).toEqual([PLACED_A]);
  });

  it('adds nothing for the mark of a document it already hears', () => {
    const { c, report } = scripted();
    report({ n: 'one', q: 1 });
    report({ n: 'one', q: 2, u: 1 });
    expect(c.snapshot()).toEqual([PLACED_A]);
  });
});

describe('a parent reading a frame itself, and its unpainted document (#965)', () => {
  const navigate = (f: ReturnType<typeof reusedWindowFrame>) => {
    f.fire('pagehide');
    const next = document.implementation.createHTMLDocument('d2');
    f.state.doc = next;
    paint.unpainted.add(f.win);
    f.frame.dispatchEvent(new Event('load'));
  };

  // the answer could not matter, and the wait would end in a post of its own
  it('attaches a first document by field, painted or not, and waits for no paint of it', () => {
    const { c } = compose();
    const f = reusedWindowFrame();
    paint.unpainted.add(f.win);
    expect(fine(c)).toHaveLength(1); // the pull attaches
    expect(paint.waits).toEqual([]);
    expect(c.snapshot()).not.toContainEqual(whole);
  });

  it('masks the frame whole until the next document has painted', () => {
    const f = reusedWindowFrame();
    const { c, pushed } = compose();
    navigate(f);
    expect(c.snapshot()).toEqual([whole]);
    paint.waits.at(-1)?.painted();
    expect(c.snapshot()).toEqual([]);
    expect(pushed.at(-1)).toEqual([]);
  });

  it('holds it too where no pagehide was heard', () => {
    const f = reusedWindowFrame();
    const { c } = compose();
    f.state.doc = document.implementation.createHTMLDocument('d2');
    paint.unpainted.add(f.win);
    f.frame.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual([whole]);
    paint.waits.at(-1)?.painted();
    expect(c.snapshot()).toEqual([]);
  });

  it('holds nothing where the document left had no field', () => {
    const f = reusedWindowFrame(false);
    const { c } = compose();
    navigate(f);
    expect(c.snapshot()).toEqual([]);
  });

  it('ends the wait of a document that is left behind', () => {
    const f = reusedWindowFrame();
    const { c } = compose();
    navigate(f);
    navigate(f);
    expect(paint.waits.map((w) => w.stopped)).toEqual([true, false]);
    expect(c.snapshot()).toEqual([whole]);
  });
});

describe('a frame script and its unpainted document (#965)', () => {
  const self = { parent: undefined as unknown };
  const child = (extra: Record<string, unknown> = {}, members: object = {}) => {
    const posts: Array<{ u?: unknown }> = [];
    const win = {
      parent: { postMessage: (m: { u?: unknown }) => void posts.push(m) },
      addEventListener: () => {},
      removeEventListener: () => {},
      ...members,
    };
    paint.unpainted.add(win);
    const c = createObscuringComposer({
      document: document as never,
      window: win as never,
      isTopFrame: false,
      ...extra,
    });
    made.push(c);
    return { c, posts, win };
  };

  it('marks the report a nested frame brings before its own first one', () => {
    const nested = reusedWindowFrame();
    const { c, posts } = child();
    c.start();
    expect(nested.win).toBeDefined();
    expect(posts.length).toBeGreaterThan(1);
    expect(posts.filter((m) => m.u !== 1)).toEqual([]);
  });

  it('marks its reports until it has painted, then reports once more without the mark', () => {
    const { c, posts } = child();
    c.start();
    expect(posts.length).toBeGreaterThan(0);
    expect(posts.every((m) => m.u === 1)).toBe(true);
    const before = posts.length;
    paint.waits[0]?.painted();
    expect(posts).toHaveLength(before + 1);
    expect(posts.at(-1)).not.toHaveProperty('u');
  });

  it('keeps one wait over a restart and ends it on stop', () => {
    const { c } = child();
    c.start();
    c.start();
    expect(paint.waits.map((w) => w.stopped)).toEqual([true, false]);
    c.stop();
    expect(paint.waits.map((w) => w.stopped)).toEqual([true, true]);
  });

  it('marks the whole-frame answer of a failed post too', () => {
    const sent: Array<{ u?: unknown }> = [];
    let refused = false;
    const postMessage = (m: { u?: unknown }) => {
      if (!refused) {
        refused = true;
        throw new Error('gone');
      }
      sent.push(m);
    };
    const { c } = child({ onError: () => {} }, { parent: { postMessage } });
    c.start();
    expect(sent[0]?.u).toBe(1);
  });

  it('asks about the window it runs for, not the stand-in an attachment gives it', () => {
    paint.unpainted.add(self);
    const { c } = child({ selfWindow: self });
    c.start();
    expect(paint.waits.map((w) => w.win)).toEqual([self]);
  });

  it('asks for no wait in the top frame, or where no events arrive', () => {
    const top = child({ isTopFrame: true, onCompose: () => {} });
    top.c.start();
    // a window whose events reach no listener: the script hears nothing
    const deaf = child({}, { dispatchEvent: () => true });
    deaf.c.start();
    expect(paint.waits).toEqual([]);
  });
});

// Native pulls on every `secure`: a frame that only stops saying `u` must cost none (measured with 20 frames on a phone).
describe('the messages a paint mark costs (#965)', () => {
  const B = { type: 'text', top: 5, left: 2, bottom: 9, right: 4 };
  /** A frame there since before the last one that listed nothing, so nothing of it is held. */
  const reported = () => {
    const { pushed } = compose();
    const f = reusedWindowFrame(false);
    const say = (areas: unknown[], extra: Record<string, unknown> = {}) =>
      bubble(f.win, areas, true, { n: 'one', ...extra });
    return { pushed, say };
  };

  it('posts nothing for the report that only drops the mark', () => {
    const { pushed, say } = reported();
    say([A], { u: 1, q: 1 });
    const posts = pushed.length;
    say([A], { q: 2 });
    expect(pushed).toHaveLength(posts);
  });

  it('counts one message a frame for twenty frames', () => {
    const { pushed } = compose();
    const frames = Array.from({ length: 20 }, () => reusedWindowFrame(false));
    const before = pushed.length;
    for (const f of frames) bubble(f.win, [A], true, { n: 'one', u: 1, q: 1 });
    for (const f of frames) bubble(f.win, [A], true, { n: 'one', q: 2 });
    expect(pushed.length - before).toBe(20);
  });

  it.each([
    ['other areas', [B], {}],
    ['one area more', [A, B], {}],
    ['proof it did not have', [A], { h: 1 }],
    ['that it receives no events', [A], { h: 0 }],
    ['more areas than are read', Array.from({ length: 1025 }, () => A), {}],
  ])('posts where the report without the mark brings %s', (_, areas, extra) => {
    const { pushed, say } = reported();
    say([A], { u: 1, q: 1 });
    const posts = pushed.length;
    say(areas, { q: 2, ...extra });
    expect(pushed.length).toBeGreaterThan(posts);
  });

  it('posts where an empty set becomes more areas than are read', () => {
    const { pushed, say } = reported();
    say([], { u: 1, q: 1 });
    const posts = pushed.length;
    say(
      Array.from({ length: 1025 }, () => A),
      { q: 2 },
    );
    expect(pushed.length).toBeGreaterThan(posts);
  });

  it('posts where the report without the mark is heard again after it received no events', () => {
    const { pushed } = compose();
    const f = reusedWindowFrame(false);
    f.state.readable = false;
    bubble(f.win, [A], false, { n: 'one', q: 1, u: 1, h: 0 });
    const posts = pushed.length;
    bubble(f.win, [A], false, { n: 'one', q: 2 });
    expect(pushed.length).toBeGreaterThan(posts);
  });

  // the re-signals that cover a message lost on the way are armed by the change that follows it (#962)
  it.each([
    ['unanswered', true, 1],
    ['answered', false, 0],
  ])('leaves a signal that is %s to the record of it', (_, out, asked) => {
    const skip = vi.fn(() => out);
    const signal = { skip, out: () => out, clear: () => {}, pulled: () => {} };
    const f = reusedWindowFrame(false);
    compose({ signal });
    bubble(f.win, [A], true, { n: 'one', u: 1, q: 1 });
    const before = skip.mock.calls.length;
    bubble(f.win, [A], true, { n: 'one', q: 2 });
    expect(skip.mock.calls.length - before).toBe(asked);
  });

  it('posts where composing the marked report failed', () => {
    const f = reusedWindowFrame(false);
    const { pushed } = compose();
    const rect = f.frame.getBoundingClientRect;
    f.frame.getBoundingClientRect = () => {
      throw new Error('torn down');
    };
    bubble(f.win, [A], true, { n: 'one', u: 1, q: 1 });
    f.frame.getBoundingClientRect = rect;
    const posts = pushed.length;
    bubble(f.win, [A], true, { n: 'one', q: 2 });
    expect(pushed.length).toBeGreaterThan(posts);
    expect(pushed.at(-1)).toEqual([PLACED_A]);
  });

  it('posts where the report without the mark no longer says its script hears events', () => {
    const { pushed, say } = reported();
    say([A], { u: 1, q: 1, h: 1 });
    const posts = pushed.length;
    say([A], { q: 2 });
    expect(pushed.length).toBeGreaterThan(posts);
  });

  it('posts a repeat that no marked report came before, as it did', () => {
    const { pushed, say } = reported();
    say([A], { q: 1 });
    const posts = pushed.length;
    say([A], { q: 2 });
    expect(pushed.length).toBeGreaterThan(posts);
  });

  it('posts once after the mark, not for every repeat', () => {
    const { pushed, say } = reported();
    say([A], { u: 1, q: 1 });
    say([A], { q: 2 });
    const posts = pushed.length;
    say([A], { q: 3 });
    expect(pushed.length).toBeGreaterThan(posts);
  });

  it('posts the report that lifts a held frame', () => {
    const { pushed, say } = reported();
    say([A], { q: 1 });
    say([A], { u: 1, q: 2, n: 'two' }); // a new document: held
    const posts = pushed.length;
    say([A], { q: 3, n: 'two' });
    expect(pushed.length).toBeGreaterThan(posts);
    expect(pushed.at(-1)).toEqual([PLACED_A]);
  });
});
