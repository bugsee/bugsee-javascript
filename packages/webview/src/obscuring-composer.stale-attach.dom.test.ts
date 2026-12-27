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

  it('focus moving into a stale frame is pushed at the next freshness check (the soft keyboard may be up for a field of the new document)', async () => {
    const { frame, fire } = reusedWindowFrame();
    const { pushed } = compose();
    fire('pagehide');
    frame.setAttribute('data-moved', '0'); // the first check after a post records the baseline
    await new Promise((r) => setTimeout(r, 30));
    // (no focus event: focus moving into a cross-origin frame fires none on this document)
    Object.defineProperty(document, 'activeElement', { get: () => frame, configurable: true });
    frame.setAttribute('data-moved', '1'); // any DOM change runs the freshness check
    await new Promise((r) => setTimeout(r, 30));
    expect(pushed[pushed.length - 1]).toEqual([{ ...whole, type: 'text', focused: true }]);
    delete (document as unknown as { activeElement?: unknown }).activeElement;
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
