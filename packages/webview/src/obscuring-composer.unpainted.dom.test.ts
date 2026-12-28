// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { getShadowTracker } from './shadow-roots';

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
const reusedWindowFrame = (withField = true) => {
  const frame = document.body.appendChild(document.createElement('iframe'));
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
  const scripted = () => {
    const f = reusedWindowFrame(false);
    f.state.readable = false; // another origin: the parent only has what the frame's script says
    const { c } = compose();
    const report = (extra: Record<string, unknown>, areas: unknown[] = [A]) =>
      bubble(f.win, areas, false, extra);
    return { c, report, win: f.win };
  };

  it('takes the report of a first document by field, painted or not', () => {
    const { c, report } = scripted();
    report({ n: 'one', q: 1, u: 1 });
    expect(c.snapshot()).toEqual([PLACED_A]);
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
    const f = reusedWindowFrame(false);
    f.state.readable = false;
    const { c } = compose({ maskSilentFrames: true });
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

  it('attaches a first document by field, painted or not', () => {
    const f = reusedWindowFrame();
    paint.unpainted.add(f.win);
    const { c } = compose();
    expect(paint.waits.map((w) => w.doc)).toEqual([f.state.doc]);
    expect(fine(c)).toHaveLength(1);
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
