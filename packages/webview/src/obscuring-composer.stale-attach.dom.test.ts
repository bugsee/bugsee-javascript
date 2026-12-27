// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { getShadowTracker } from './shadow-roots';

// A parent-side attachment (#856) is for ONE document of a window. When the frame commits a cross-origin document (the window is reused, the document
// turns unreadable), the attachment is stale: the new document's own reports must be accepted, and until one arrives the frame is masked WHOLE (#893).
getShadowTracker();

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

describe('a stale attachment never drops the new document of its window (default mode, #893)', () => {
  it('a cross-origin document commits: ITS report (an unreadable window, no stamp we can read) replaces the attachment, at once, with no sync in between', () => {
    const { win, state } = reusedWindowFrame();
    const { c } = compose();
    expect(fine(c)).toHaveLength(1); // attached to the first document: its field
    state.readable = false; // the cross-origin document committed: no load yet (a slow subresource)
    bubble(win, [A], false);
    expect(fine(c)).toEqual([PLACED_A]);
    expect(c.snapshot().some((x) => x.type === 'hidden')).toBe(false);
  });

  it('a bubble for the SAME readable document the attachment holds, with no live stamp, is still ignored (a forged or older script)', () => {
    const { win } = reusedWindowFrame();
    const { c } = compose();
    const before = c.snapshot();
    bubble(win, [A], false);
    expect(c.snapshot()).toEqual(before);
  });

  it('an attached frame that turns cross-origin is masked WHOLE (not left with nothing, not with the old areas) until a report of the current document arrives', () => {
    const { frame, win, state } = reusedWindowFrame();
    const { c, pushed } = compose();
    expect(fine(c)).toHaveLength(1);
    state.readable = false;
    frame.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual([whole]);
    expect(pushed[pushed.length - 1]).toEqual([whole]); // pushed, not only pulled
    bubble(win, [], false, { n: 'doc-2', q: 1 }); // its script reports: nothing to hide
    expect(c.snapshot()).toEqual([]);
  });

  it('the whole-frame mask holds through a frame that only ever sees the unreadable document again (a second sync changes nothing)', () => {
    const { frame, state } = reusedWindowFrame();
    const { c } = compose();
    state.readable = false;
    frame.dispatchEvent(new Event('load'));
    frame.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual([whole]);
  });

  it('a trusted pagehide of the attached window masks the frame whole at once (the document is going away)', () => {
    const { fire } = reusedWindowFrame();
    const { c, pushed } = compose();
    expect(fine(c)).toHaveLength(1);
    fire('pagehide');
    expect(c.snapshot()).toEqual([whole]);
    expect(pushed[pushed.length - 1]).toEqual([whole]);
  });

  it('a synthetic pagehide (a page-made event) is ignored, and so is a synthetic pageshow', () => {
    const { fire } = reusedWindowFrame();
    const { c } = compose();
    const before = c.snapshot();
    fire('pagehide', {}, false);
    expect(c.snapshot()).toEqual(before);
    fire('pagehide');
    expect(c.snapshot()).toEqual([whole]);
    fire('pageshow', { persisted: true }, false);
    expect(c.snapshot()).toEqual([whole]);
    fire('pageshow', { persisted: false });
    expect(c.snapshot()).toEqual([whole]);
  });

  it('after a pagehide the LEAVING document feeds nothing: its own late posts neither lift the mask nor republish its areas', () => {
    const { fire, state } = reusedWindowFrame();
    const { c, pushed } = compose();
    fire('pagehide');
    const from = pushed.length;
    state.doc.querySelector('input')?.remove(); // the leaving page tears its form down
    fire('resize'); // and its composer composes and posts again
    expect(c.snapshot()).toEqual([whole]);
    for (const areas of pushed.slice(from)) expect(areas).toEqual([whole]);
  });

  it('a document that replaced the hidden one is attached to from a late post of the old composer too', () => {
    const { fire, state } = reusedWindowFrame();
    const { pushed } = compose();
    fire('pagehide');
    state.doc = document.implementation.createHTMLDocument('d2');
    fire('resize'); // the old composer's post: it only makes the parent reconcile
    expect(pushed[pushed.length - 1]).toEqual([]); // no pull: the push alone
  });

  it('with NO pagehide heard (a page suppressed it), a post for a window that no longer shows the attached document is not accepted: whole, never old or empty areas', () => {
    const { fire, state } = reusedWindowFrame();
    const { pushed } = compose();
    const from = pushed.length;
    state.doc.querySelector('input')?.remove();
    state.readable = false; // the cross-origin document committed
    fire('resize'); // the old composer posts once more
    expect(pushed.slice(from)).toEqual([[whole]]);
  });

  it('a restored page feeds again, with its CURRENT fields, pushed at once', () => {
    const { fire, state } = reusedWindowFrame();
    const { pushed } = compose();
    fire('pagehide');
    state.doc.querySelector('input')?.remove();
    fire('pageshow', { persisted: true });
    expect(pushed[pushed.length - 1]).toEqual([]);
    fire('pagehide');
    expect(pushed[pushed.length - 1]).toEqual([whole]);
  });

  it('default mode: focus moving into or out of a stale frame pushes at once (a blur / focus on the window is all there is)', async () => {
    const { frame, fire } = reusedWindowFrame();
    const { pushed } = compose();
    const focusOn = async (el: Element, type: 'blur' | 'focus') => {
      Object.defineProperty(document, 'activeElement', { get: () => el, configurable: true });
      window.dispatchEvent(new Event(type));
      await new Promise((r) => setTimeout(r, 10));
    };
    const before = pushed.length;
    await focusOn(frame, 'blur'); // nothing stale: a focus change is not this mode's concern
    expect(pushed.length).toBe(before);
    await focusOn(document.body, 'focus');
    fire('pagehide');
    await focusOn(frame, 'blur');
    expect(pushed[pushed.length - 1]).toEqual([{ ...whole, type: 'text', focused: true }]);
    await focusOn(document.body, 'focus');
    expect(pushed[pushed.length - 1]).toEqual([whole]);
    delete (document as unknown as { activeElement?: unknown }).activeElement;
  });

  it('default mode: a frame already focused when it goes stale pushes when the focus leaves it', async () => {
    const { frame, fire } = reusedWindowFrame();
    const { pushed } = compose();
    Object.defineProperty(document, 'activeElement', { get: () => frame, configurable: true });
    fire('pagehide');
    Object.defineProperty(document, 'activeElement', {
      get: () => document.body,
      configurable: true,
    });
    window.dispatchEvent(new Event('focus'));
    await new Promise((r) => setTimeout(r, 10));
    expect(pushed[pushed.length - 1]).toEqual([whole]);
    delete (document as unknown as { activeElement?: unknown }).activeElement;
  });

  it('a late report of a script that had spoken before the frame was attached to does not lift the stale mask', () => {
    const { frame, win, state } = reusedWindowFrame();
    const { c } = compose();
    bubble(win, [], true, { n: 'old', q: 5 });
    delete (state.doc as unknown as Record<symbol, unknown>)[STAMP]; // the script died (document.open): attached to again
    state.doc.replaceChild(state.doc.createElement('html'), state.doc.documentElement);
    frame.dispatchEvent(new Event('load'));
    state.readable = false;
    frame.dispatchEvent(new Event('load'));
    bubble(win, [], false, { n: 'old', q: 4 });
    expect(c.snapshot()).toEqual([whole]);
  });

  it('a window that refuses the pagehide listener is reported', () => {
    const { win } = reusedWindowFrame();
    const real = win.addEventListener;
    win.addEventListener = (t: string, l: (e: unknown) => void) => {
      if (t === 'pagehide') throw new Error('patched');
      real(t, l);
    };
    const errors: unknown[] = [];
    compose({ onError: (e: unknown) => errors.push(e) });
    expect(errors).toHaveLength(1);
  });

  it('a bubble that is IGNORED (the same readable document, no live stamp) does not lift the stale mask either', () => {
    const { win, fire } = reusedWindowFrame();
    const { c } = compose();
    fire('pagehide');
    bubble(win, [], false, { n: 'forged', q: 1 });
    expect(c.snapshot()).toEqual([whole]);
  });

  it('a restored page (trusted pageshow, persisted) lifts the pagehide mask: the same document is readable again', () => {
    const { fire } = reusedWindowFrame();
    const { c } = compose();
    fire('pagehide');
    expect(c.snapshot()).toEqual([whole]);
    fire('pageshow', { persisted: true });
    expect(fine(c)).toHaveLength(1);
    expect(c.snapshot().some((x) => x.type === 'hidden')).toBe(false);
  });

  it('a same-origin document that replaces the attached one is attached to at once: its fine areas, not a whole-frame mask', () => {
    const { frame, state, fire } = reusedWindowFrame();
    const { c } = compose();
    fire('pagehide');
    state.doc = document.implementation.createHTMLDocument('d2');
    const field = state.doc.body.appendChild(state.doc.createElement('input'));
    field.type = 'password';
    field.getBoundingClientRect = () =>
      ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
    frame.dispatchEvent(new Event('load'));
    expect(fine(c)).toHaveLength(1);
    expect(c.snapshot().some((x) => x.type === 'hidden')).toBe(false);
  });

  it('stopping the composer removes the pagehide and pageshow listeners it put on the attached window', () => {
    const { listeners } = reusedWindowFrame();
    const { c } = compose();
    expect(listeners.get('pagehide')).toHaveLength(1);
    expect(listeners.get('pageshow')).toHaveLength(1);
    c.stop();
    expect(listeners.get('pagehide')).toHaveLength(0);
    expect(listeners.get('pageshow')).toHaveLength(0);
  });

  it('a window that cannot remove its listeners does not break the stop', () => {
    const { win } = reusedWindowFrame();
    const { c } = compose();
    (win as unknown as { removeEventListener: () => void }).removeEventListener = () => {
      throw new Error('frozen');
    };
    expect(() => c.stop()).not.toThrow();
  });

  it('a removed frame leaves no mask behind', async () => {
    const { frame, win, state } = reusedWindowFrame();
    const { c } = compose();
    state.readable = false;
    frame.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual([whole]);
    frame.remove();
    (win as { closed?: boolean }).closed = true; // a removed frame's window is closed
    await new Promise((r) => setTimeout(r, 30));
    expect(c.snapshot()).toEqual([]);
  });
});

describe('with maskSilentFrames an attachment is not a report (#893)', () => {
  const silentCompose = () => compose({ maskSilentFrames: true });

  it('a same-origin frame loaded before launch is masked WHOLE (its fields may sit in a closed shadow root the parent cannot find)', () => {
    const { frame } = reusedWindowFrame();
    const { c, pushed } = silentCompose();
    expect(c.snapshot()).toEqual([whole]);
    expect(pushed[0]).toEqual([whole]); // from the FIRST push
    expect(frame.isConnected).toBe(true);
  });

  it('a password already switched to type=text, in a same-origin frame, is covered by the whole-frame mask', () => {
    const { state } = reusedWindowFrame(false);
    const field = state.doc.body.appendChild(state.doc.createElement('input'));
    field.type = 'text';
    const { c } = silentCompose();
    expect(c.snapshot()).toEqual([whole]);
  });

  it('a frame with an EMPTY readable about:blank (a pending cross-origin frame at late launch) is masked whole', () => {
    reusedWindowFrame(false);
    const { c } = silentCompose();
    expect(c.snapshot()).toEqual([whole]);
  });

  it('only the frame script report lifts it', () => {
    const { win } = reusedWindowFrame();
    const { c } = silentCompose();
    bubble(win, [], true, { n: 'doc-1', q: 1 });
    expect(c.snapshot()).toEqual([]);
  });

  it('a script-inserted frame after launch is masked whole at its first push', async () => {
    const { c, pushed } = silentCompose();
    reusedWindowFrame();
    await new Promise((r) => setTimeout(r, 30));
    expect(pushed[pushed.length - 1]).toEqual([whole]);
    expect(c.snapshot()).toEqual([whole]);
  });
});

// One set is masked whole until a report covers it: silent, sandboxed or held (#879) and stale (#893) frames. A report covers a sandboxed or held frame only
// with the proof that its script receives events (#895), and no report older than the event that made a frame stale covers it.
describe('the one set of frames masked whole until they report: silent, sandboxed, held and stale together', () => {
  const HEARD = { h: 1 };
  const second = (sandbox: string | null) => {
    const el = document.body.appendChild(document.createElement('iframe'));
    if (sandbox !== null) {
      el.setAttribute('sandbox', sandbox);
    }
    el.getBoundingClientRect = () => ({ top: 500, left: 40, bottom: 800, right: 340 }) as DOMRect;
    Object.defineProperty(el, 'offsetWidth', { value: 300 });
    Object.defineProperty(el, 'offsetHeight', { value: 300 });
    Object.defineProperty(el, 'contentDocument', { value: null, configurable: true });
    const win = { parent: window };
    Object.defineProperty(el, 'contentWindow', { value: win, configurable: true });
    return { el, win };
  };
  const wholeSecond = { type: 'hidden', top: 500, left: 40, bottom: 800, right: 340 };
  /** The password field of the attached document, placed through its frame element. */
  const FIELD = { type: 'text', top: 62, left: 62, bottom: 92, right: 162 };

  it('default mode: a stale frame and a sandboxed frame are both masked whole, each once', () => {
    const { fire } = reusedWindowFrame();
    second('allow-forms');
    const { c } = compose();
    expect(c.snapshot()).toEqual([FIELD, wholeSecond]);
    fire('pagehide');
    expect(c.snapshot()).toEqual([whole, wholeSecond]);
  });

  it('default mode: a stale frame and a HELD frame (its sandbox removed) are both masked whole', () => {
    const { fire } = reusedWindowFrame();
    const { el } = second('allow-forms');
    const { c } = compose();
    el.removeAttribute('sandbox');
    fire('pagehide');
    expect(c.snapshot()).toEqual([whole, wholeSecond]);
  });

  it('maskSilentFrames: a silent frame and a sandboxed one are masked whole once each, and a report lifts only what it covers', () => {
    const first = reusedWindowFrame(false);
    const other = second('allow-forms');
    const { c } = compose({ maskSilentFrames: true });
    expect(c.snapshot()).toEqual([whole, wholeSecond]);
    bubble(first.win, [], true);
    bubble(other.win, [], false); // no proof: the sandboxed one stays
    expect(c.snapshot()).toEqual([wholeSecond]);
    bubble(other.win, [], false, HEARD);
    expect(c.snapshot()).toEqual([]);
  });

  it('a frame that is BOTH sandboxed and stale: whole once, no old areas, lifted only by a report that is newer AND proven', () => {
    const { frame, win, fire } = reusedWindowFrame();
    const { c } = compose();
    fire('pagehide'); // stale: the attached document is leaving
    frame.setAttribute('sandbox', 'allow-forms');
    expect(c.snapshot()).toEqual([whole]);
    bubble(win, [A], true, { n: 'x', q: 1 }); // newer than the pagehide, but no proof
    expect(c.snapshot()).toEqual([whole]);
    bubble(win, [A], true, { n: 'x', q: 2, ...HEARD });
    expect(c.snapshot()).toEqual([PLACED_A]);
    // and stale again (the frame loads another document): the proven report of the old one no longer covers it
    frame.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual([whole]);
    bubble(win, [A], true, { n: 'x', q: 2, ...HEARD }); // not newer than that load
    expect(c.snapshot()).toEqual([whole]);
    bubble(win, [A], true, { n: 'x', q: 3, ...HEARD });
    expect(c.snapshot()).toEqual([PLACED_A]);
  });

  it('default mode: focus moving between a stale frame and a sandboxed one pushes each time, and leaving both does too', async () => {
    const { frame, fire } = reusedWindowFrame();
    const other = second('allow-forms');
    const { pushed } = compose();
    fire('pagehide');
    const focusOn = async (el: Element) => {
      Object.defineProperty(document, 'activeElement', { get: () => el, configurable: true });
      window.dispatchEvent(new Event('blur'));
      await new Promise((r) => setTimeout(r, 10));
      return pushed[pushed.length - 1];
    };
    const focused = (rect: object) => ({ ...rect, type: 'text', focused: true });
    expect(await focusOn(frame)).toEqual([focused(whole), wholeSecond]);
    expect(await focusOn(other.el)).toEqual([whole, focused(wholeSecond)]);
    expect(await focusOn(document.body)).toEqual([whole, wholeSecond]);
    delete (document as unknown as { activeElement?: unknown }).activeElement;
  });
});

// A frame may hold the focus BEFORE it turns masked whole. That push claims the keyboard, so the focus leaving it afterwards must push again.
describe('a frame already focused when it turns masked whole pushes when the focus leaves it', () => {
  const tick = () => new Promise((r) => setTimeout(r, 30));
  const activate = (el: Element) =>
    Object.defineProperty(document, 'activeElement', { get: () => el, configurable: true });
  const leave = async () => {
    activate(document.body);
    window.dispatchEvent(new Event('focus'));
    await tick();
  };
  afterEach(() => {
    delete (document as unknown as { activeElement?: unknown }).activeElement;
  });
  const focusedWhole = { ...whole, type: 'text', focused: true };

  it('a sandbox attribute added to the focused frame', async () => {
    const { frame } = reusedWindowFrame(false);
    const { pushed } = compose();
    activate(frame);
    frame.setAttribute('sandbox', 'allow-forms');
    await tick();
    expect(pushed[pushed.length - 1]).toEqual([focusedWhole]);
    await leave();
    expect(pushed[pushed.length - 1]).toEqual([whole]);
  });

  for (const [name, turn] of [
    ['a load', (f: Element) => f.dispatchEvent(new Event('load'))],
    ['a farewell', () => bubbleBye('a')],
  ] as const) {
    it(`${name} of a focused, restricted frame that had reported with proof`, async () => {
      const { frame, win } = reusedWindowFrame(false);
      frame.setAttribute('sandbox', 'allow-forms');
      const { pushed } = compose();
      bubble(win, [], false, { n: 'a', q: 1, h: 1 });
      activate(frame);
      turn(frame);
      await tick();
      expect(pushed[pushed.length - 1]).toEqual([focusedWhole]);
      await leave();
      expect(pushed[pushed.length - 1]).toEqual([whole]);
    });
  }

  it('the whole-page fallback keeps the keyboard flag while a frame masked whole holds the focus', () => {
    const { frame } = reusedWindowFrame(false);
    frame.setAttribute('sandbox', 'allow-forms');
    const { c } = compose({ onError: () => {} });
    activate(frame);
    c.refresh();
    frame.getBoundingClientRect = () => {
      throw new Error('gone');
    };
    expect(c.snapshot()).toEqual([expect.objectContaining({ type: 'text', focused: true })]);
  });
});
const bubbleBye = (n: string) => {
  window.dispatchEvent(new MessageEvent('message', { data: { __bugsee_secure_bubble_bye: 1, n } }));
};
