// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { getShadowTracker } from './shadow-roots';

// #856 against a REAL DOM: a same-origin child frame no script bubbled for is attached to by its parent.

/** Set by a case that needs many attachments but none of their content: each then costs nothing, the cap and the bookkeeping stay real. */
const emptyAttachments = vi.hoisted(() => ({ on: false }));
vi.mock('./frame-attach', async (load) => {
  const real = await load<typeof import('./frame-attach')>();
  return {
    ...real,
    createFrameAttachments: (opts: Parameters<typeof real.createFrameAttachments>[0]) =>
      real.createFrameAttachments({
        ...opts,
        start: (win, doc) => (emptyAttachments.on ? { stop() {} } : opts.start(win, doc)),
      }),
  };
});
getShadowTracker();

const made: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  emptyAttachments.on = false;
  document.body.innerHTML = '';
});
const frameBox = (el: HTMLElement) => {
  el.getBoundingClientRect = () => ({ top: 50, left: 40, bottom: 350, right: 340 }) as DOMRect;
  Object.defineProperty(el, 'offsetWidth', { value: 300 });
  Object.defineProperty(el, 'offsetHeight', { value: 300 });
};
/** A same-origin iframe (jsdom: about:blank) holding a password field whose box is stubbed (jsdom lays nothing out). */
const frameWithField = (box = { top: 10, left: 20, bottom: 40, right: 120 }) => {
  const frame = document.body.appendChild(document.createElement('iframe'));
  frameBox(frame);
  const doc = frame.contentDocument as Document;
  const field = doc.body.appendChild(doc.createElement('input'));
  field.type = 'password';
  field.getBoundingClientRect = () => ({ ...box, width: 100, height: 30, x: 20, y: 10 }) as DOMRect;
  return { frame, doc, field };
};
const compose = (extra: Record<string, unknown> = {}) => {
  const errors: unknown[] = [];
  const c = createObscuringComposer({
    document: document as never,
    window: window as never,
    isTopFrame: true,
    onError: (e) => errors.push(e),
    ...extra,
  });
  made.push(c);
  c.start();
  return { c, errors };
};
const areasOf = (c: { snapshot(): Array<{ type: string }> }) =>
  c.snapshot().filter((a) => a.type === 'text');

const bubbleFromWin = (win: unknown, areas: unknown[]) => {
  try {
    ((win as Window).document as unknown as Record<symbol, unknown>)[
      Symbol.for('__bugsee_frame_script')
    ] = () => true;
  } catch {
    // an unreadable document: nothing to stamp
  }
  const event = new MessageEvent('message', { data: { __bugsee_secure_bubble: 1, areas } });
  Object.defineProperty(event, 'source', { value: win });
  window.dispatchEvent(event);
};
const d0d1d2 = (mk: () => { c: { snapshot(): Array<{ type: string }> } }) => {
  const frame = document.body.appendChild(document.createElement('iframe'));
  frameBox(frame);
  const made = mk();
  // D0: the frame's real document, its script reports
  bubbleFromWin(frame.contentWindow, [{ type: 'text', top: 1, left: 2, bottom: 3, right: 4 }]);
  // D1: an unscripted same-origin document the parent attaches to
  const d1 = document.implementation.createHTMLDocument('d1');
  const field = d1.body.appendChild(d1.createElement('input'));
  field.type = 'password';
  field.getBoundingClientRect = () =>
    ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
  Object.defineProperty(frame, 'contentDocument', { value: d1, configurable: true });
  frame.dispatchEvent(new Event('load'));
  made.c.snapshot();
  // D2: unreadable (cross-origin)
  Object.defineProperty(frame, 'contentDocument', { value: null, configurable: true });
  frame.dispatchEvent(new Event('load'));
  return { frame, ...made };
};
describe('attaching to a same-origin child frame no script bubbled for (#856)', () => {
  it('masks the field of a frame that exists at start, placed through the frame element', () => {
    frameWithField();
    const { c } = compose();
    // the content origin is the border box (50, 40) plus jsdom's default 2px iframe border
    expect(areasOf(c)).toEqual([{ type: 'text', top: 62, left: 62, bottom: 92, right: 162 }]);
  });

  it('attaches to a frame added after start (a DOM mutation) and follows the child', async () => {
    const { c } = compose();
    expect(areasOf(c)).toEqual([]);
    const { field } = frameWithField();
    await new Promise((r) => setTimeout(r, 20));
    expect(areasOf(c)).toHaveLength(1);
    field.remove();
    await new Promise((r) => setTimeout(r, 20));
    expect(areasOf(c)).toEqual([]);
  });

  it('drops the mask when the frame is removed (its attachment is stopped)', async () => {
    const { frame } = frameWithField();
    const { c } = compose();
    expect(areasOf(c)).toHaveLength(1);
    frame.remove();
    await new Promise((r) => setTimeout(r, 20));
    expect(c.snapshot()).toEqual([]);
  });

  it('a bubble from the child (a script of its own) hands off: the attachment stops and the bubbled rects stand alone', () => {
    const { frame } = frameWithField();
    const { c } = compose();
    expect(areasOf(c)).toHaveLength(1);
    bubbleFrom(frame.contentWindow, [{ type: 'text', top: 1, left: 2, bottom: 3, right: 4 }]);
    expect(areasOf(c)).toEqual([{ type: 'text', top: 53, left: 44, bottom: 55, right: 46 }]);
  });

  it('a frame whose document cannot be read (a cross-origin one answers null) is left to native', () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    frameBox(frame);
    Object.defineProperty(frame, 'contentDocument', { value: null });
    const { c } = compose();
    expect(c.snapshot()).toEqual([]);
  });

  it('a readable child that cannot start is covered by its own fail-closed rect, clipped to the frame, and it is reported', () => {
    const { frame } = frameWithField();
    // a child window whose listener API throws: the child composer cannot start
    Object.defineProperty(frame.contentWindow, 'addEventListener', {
      value: () => {
        throw new Error('hostile');
      },
    });
    const { c, errors } = compose();
    // the child's own start failed closed: its whole-frame answer is placed in the frame, clipped to its content box
    expect(c.snapshot()).toEqual([{ type: 'hidden', top: 52, left: 42, bottom: 350, right: 340 }]);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('a throwing frame scan fails closed: the frame is masked whole', () => {
    frameWithField();
    const { c } = compose({
      shadow: {
        roots: () => {
          throw new Error('scan');
        },
        all: () => [],
        subscribe: () => () => undefined,
        discover: () => undefined,
        ensure: () => undefined,
      },
    });
    expect(c.snapshot().some((a) => a.right - a.left > 1000)).toBe(true);
  });

  it('a child whose realm cannot be read (its Element getter throws) is left UNATTACHED: this frame is masked whole and it is reported', () => {
    const { frame } = frameWithField();
    Object.defineProperty(frame.contentWindow, 'Element', {
      get() {
        throw new Error('hostile');
      },
    });
    const { c, errors } = compose();
    expect(c.snapshot().some((a) => a.type === 'hidden' && a.right - a.left > 1000)).toBe(true);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('a frame inside the attached child is attached to as well (nested), placed through both frame elements', () => {
    const { frame, doc } = frameWithField();
    const inner = doc.body.appendChild(doc.createElement('iframe'));
    inner.getBoundingClientRect = () =>
      ({ top: 100, left: 100, bottom: 200, right: 200 }) as DOMRect;
    Object.defineProperty(inner, 'offsetWidth', { value: 100 });
    Object.defineProperty(inner, 'offsetHeight', { value: 100 });
    const innerDoc = inner.contentDocument as Document;
    const deep = innerDoc.body.appendChild(innerDoc.createElement('input'));
    deep.type = 'password';
    deep.getBoundingClientRect = () =>
      ({ top: 5, left: 5, bottom: 25, right: 45, width: 40, height: 20, x: 5, y: 5 }) as DOMRect;
    const { c } = compose();
    expect(frame.contentDocument).toBe(doc);
    expect(areasOf(c)).toContainEqual({
      type: 'text',
      top: 159,
      left: 149,
      bottom: 179,
      right: 189,
    });
  });

  const STAMP = Symbol.for('__bugsee_frame_script');
  /** A bubble from a frame script: the script stamps the document it runs on. */
  const bubbleFrom = (win: unknown, areas: unknown[], stamp = true) => {
    if (stamp) {
      try {
        ((win as Window).document as unknown as Record<symbol, unknown>)[STAMP] = () => true;
      } catch {
        // an unreadable document: nothing to stamp
      }
    }
    const event = new MessageEvent('message', { data: { __bugsee_secure_bubble: 1, areas } });
    Object.defineProperty(event, 'source', { value: win });
    window.dispatchEvent(event);
  };
  const A = { type: 'text', top: 1, left: 2, bottom: 3, right: 4 };

  it('after the hand-off the stopped attachment no longer feeds: a later change in the child leaves the bubbled rects alone', async () => {
    const { frame, field } = frameWithField();
    const { c } = compose();
    bubbleFrom(frame.contentWindow, [A]);
    field.getBoundingClientRect = () => ({ top: 70, left: 70, bottom: 90, right: 90 }) as DOMRect;
    field.setAttribute('data-x', '1');
    await new Promise((r) => setTimeout(r, 30));
    expect(areasOf(c)).toEqual([{ type: 'text', top: 53, left: 44, bottom: 55, right: 46 }]);
  });

  it('a child that bubbled BEFORE the parent noticed its frame is never attached to', async () => {
    const { c } = compose();
    const { frame, field } = frameWithField();
    bubbleFrom(frame.contentWindow, [A]);
    field.setAttribute('data-x', '1');
    await new Promise((r) => setTimeout(r, 30));
    expect(areasOf(c)).toEqual([{ type: 'text', top: 53, left: 44, bottom: 55, right: 46 }]);
  });

  /** The last PUSH (`onCompose`), never a pull: `snapshot()` syncs the frames itself. */
  const lastPush = (pushed: unknown[][]) =>
    (pushed[pushed.length - 1] ?? []).filter((a) => (a as { type: string }).type === 'text');

  it('a frame added after start is attached, and the result PUSHED, by the DOM mutation alone (no load event is heard)', async () => {
    const original = document.addEventListener.bind(document);
    const spy = vi
      .spyOn(document, 'addEventListener')
      .mockImplementation(((t: string, ...rest: unknown[]) =>
        t === 'load' ? undefined : (original as (...a: unknown[]) => void)(t, ...rest)) as never);
    const pushed: unknown[][] = [];
    compose({ onCompose: (a: unknown[]) => pushed.push(a) });
    spy.mockRestore();
    frameWithField();
    await new Promise((r) => setTimeout(r, 30));
    expect(lastPush(pushed)).toHaveLength(1);
  });

  it('a frame that becomes readable with no DOM mutation (a load) is attached and PUSHED on the load event', async () => {
    const { frame, doc } = frameWithField();
    Object.defineProperty(frame, 'contentDocument', { value: null, configurable: true });
    const pushed: unknown[][] = [];
    compose({ onCompose: (a: unknown[]) => pushed.push(a) });
    await new Promise((r) => setTimeout(r, 30));
    expect(lastPush(pushed)).toEqual([]);
    Object.defineProperty(frame, 'contentDocument', { value: doc, configurable: true });
    frame.dispatchEvent(new Event('load'));
    expect(lastPush(pushed)).toHaveLength(1);
  });

  it('stopping the composer removes the listeners the attached child took on its window', () => {
    const { frame } = frameWithField();
    const win = frame.contentWindow as Window;
    const removed = vi.spyOn(win, 'removeEventListener');
    const { c } = compose();
    c.stop();
    expect(removed).toHaveBeenCalled();
  });

  it('a window whose script bubbled from an OLD document is attached to when it navigates to a new, script-less one', async () => {
    const { frame, doc } = frameWithField();
    const { c } = compose();
    bubbleFrom(frame.contentWindow, [A]);
    const field2 = doc.body.appendChild(doc.createElement('input'));
    field2.type = 'password';
    field2.getBoundingClientRect = () => ({ top: 70, left: 70, bottom: 90, right: 90 }) as DOMRect;
    // a navigation keeps the window and gives it a NEW document: simulate with a new readable document object
    const next = document.implementation.createHTMLDocument('x');
    const f3 = next.body.appendChild(next.createElement('input'));
    f3.type = 'password';
    f3.getBoundingClientRect = () => ({ top: 70, left: 70, bottom: 90, right: 90 }) as DOMRect;
    Object.defineProperty(frame, 'contentDocument', { value: next, configurable: true });
    frame.dispatchEvent(new Event('load'));
    await new Promise((r) => setTimeout(r, 30));
    expect(areasOf(c)).toEqual([{ type: 'text', top: 122, left: 112, bottom: 142, right: 132 }]);
  });

  it('a stopped attachment whose frame turned unreadable leaves no stale rects behind', () => {
    const { frame, doc } = frameWithField();
    const { c } = compose();
    expect(areasOf(c)).toHaveLength(1);
    Object.defineProperty(frame, 'contentDocument', { value: null, configurable: true });
    frame.dispatchEvent(new Event('load'));
    // the old areas are gone, and the frame is masked WHOLE until a report of the current document (#893), not left with nothing
    expect(c.snapshot()).toEqual([{ type: 'hidden', top: 50, left: 40, bottom: 350, right: 340 }]);
    expect(doc).toBeDefined();
  });

  it('an attach left undone (over the cap) is part of the change gate: the whole-frame answer is PUSHED, not only pulled', async () => {
    // 64 real attachments (a composer in each) took 16 to 33 s on the CI runner; what is proved here needs only that they count
    emptyAttachments.on = true;
    const pushed: unknown[][] = [];
    for (let i = 0; i < 64; i += 1) document.body.appendChild(document.createElement('iframe'));
    const { c } = compose({ onCompose: (a: unknown[]) => pushed.push(a) });
    await new Promise((r) => setTimeout(r, 10));
    expect(pushed[pushed.length - 1]?.some((a) => (a as { right: number }).right > 1e6)).toBe(
      false,
    );
    const before = pushed.length;
    document.body.appendChild(document.createElement('iframe')); // the 65th: not attached
    await new Promise((r) => setTimeout(r, 30)); // the change gate alone decides: nothing but the attach state changed
    expect(c).toBeDefined();
    expect(pushed.length).toBeGreaterThan(before);
    const last = pushed[pushed.length - 1] as Array<{ right: number; left: number }>;
    expect(last.some((a) => a.right - a.left > 1000)).toBe(true);
  });

  it('the unattached flag alone changes the gate: a frame past the cap turns readable with no DOM change and no load', async () => {
    emptyAttachments.on = true;
    const pushed: unknown[][] = [];
    for (let i = 0; i < 64; i += 1) document.body.appendChild(document.createElement('iframe'));
    const last = document.body.appendChild(document.createElement('iframe'));
    const doc = last.contentDocument;
    Object.defineProperty(last, 'contentDocument', { value: null, configurable: true });
    vi.useFakeTimers();
    try {
      compose({ onCompose: (a: unknown[]) => pushed.push(a) });
      // the composer is told nothing from here on: its poll (jsdom has no ResizeObserver) is all there is. The first tick sets what
      // later ones are compared with
      await vi.advanceTimersByTimeAsync(2500);
      const before = pushed.length;
      await vi.advanceTimersByTimeAsync(2500);
      expect(pushed.length).toBe(before); // nothing changed, nothing is sent
      Object.defineProperty(last, 'contentDocument', { value: doc, configurable: true });
      await vi.advanceTimersByTimeAsync(2500);
      expect(pushed.length).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
    const now = pushed[pushed.length - 1] as Array<{ right: number; left: number }>;
    expect(now.some((a) => a.right - a.left > 1000)).toBe(true);
  });

  it('a bubble from a window whose document cannot be read (cross-origin) is still accepted (masked whole until it is placed)', () => {
    const { c } = compose();
    const foreign = {
      parent: window,
      get document(): never {
        throw new Error('cross-origin');
      },
    };
    expect(() => bubbleFrom(foreign, [A])).not.toThrow();
    expect(c.snapshot().some((a) => a.right - a.left > 1000)).toBe(true);
  });

  it('a scripted grandchild of an attached child is admitted by the child (its REAL window is the parent), and masks the child whole when unplaced', () => {
    const { frame } = frameWithField();
    const { c } = compose();
    const grandchild = { parent: frame.contentWindow };
    const event = new MessageEvent('message', {
      data: { __bugsee_secure_bubble: 1, areas: [A] },
    });
    Object.defineProperty(event, 'source', { value: grandchild });
    (frame.contentWindow as Window).dispatchEvent(event);
    // the child answered whole-frame, placed and clipped to its frame (a 30-tall password field is far smaller)
    expect(c.snapshot().some((a) => a.bottom - a.top >= 290 && a.right - a.left >= 290)).toBe(true);
  });

  it('a re-attach in the same realm does not wrap attachShadow again (one tracker per realm)', () => {
    const { frame } = frameWithField();
    const { c } = compose();
    const proto = (
      frame.contentWindow as unknown as { Element: { prototype: { attachShadow: unknown } } }
    ).Element.prototype;
    const wrapped = proto.attachShadow;
    const next = document.implementation.createHTMLDocument('x');
    Object.defineProperty(frame, 'contentDocument', { value: next, configurable: true });
    frame.dispatchEvent(new Event('load')); // a new document: the child is attached to again
    expect(proto.attachShadow).toBe(wrapped);
    expect(c).toBeDefined();
  });

  it('a bubble from a window whose CURRENT document carries no script stamp (a stale script of an older document) does not hand off', async () => {
    const { frame, field } = frameWithField();
    const { c } = compose();
    bubbleFrom(frame.contentWindow, [A], false);
    field.setAttribute('data-x', '1');
    await new Promise((r) => setTimeout(r, 30));
    // the attachment kept running: the field's own rect replaced the unstamped bubble's
    expect(areasOf(c)).toEqual([{ type: 'text', top: 62, left: 62, bottom: 92, right: 162 }]);
  });

  it('an unstamped bubble never overwrites the areas of the attachment: the pull straight after it still holds the field (no mutation needed)', () => {
    const { frame } = frameWithField();
    const { c } = compose();
    bubbleFrom(frame.contentWindow, [], false); // a stale or forged bubble, an empty list
    expect(areasOf(c)).toEqual([{ type: 'text', top: 62, left: 62, bottom: 92, right: 162 }]);
  });

  it('a stop that cannot remove the stamp (the document was frozen meanwhile) does not throw', () => {
    const frameDoc = document.implementation.createHTMLDocument('x');
    const child = createObscuringComposer({
      document: frameDoc as never,
      window: window as never,
      isTopFrame: false,
    });
    child.start();
    Object.freeze(frameDoc);
    expect(() => child.stop()).not.toThrow();
  });

  /** A frame script on its own document: a composer whose window is the (real) window of the document. */
  const scriptOn = (win: Window, extra: Record<string, unknown> = {}) => {
    const c = createObscuringComposer({
      document: win.document as never,
      window: win as never,
      isTopFrame: false,
      ...extra,
    });
    c.start();
    return c;
  };

  it('a frame script stamps its document with a liveness probe: alive while it hears its window, dead once the listeners are erased (document.open())', () => {
    const frameDoc = document.implementation.createHTMLDocument('x');
    const child = createObscuringComposer({
      document: frameDoc as never,
      window: window as never,
      isTopFrame: false,
    });
    child.start();
    const probe = (frameDoc as unknown as Record<symbol, unknown>)[STAMP] as () => boolean;
    expect(probe()).toBe(true);
    expect(probe()).toBe(true); // answers every time (re-armed)
    const original = window.addEventListener;
    child.stop();
    expect((frameDoc as unknown as Record<symbol, unknown>)[STAMP]).toBeUndefined(); // a stopped script no longer speaks for the document
    expect(original).toBeDefined();
  });

  it('a probe answers false once its window listeners are gone (what document.open() does), and the parent then attaches and follows the child', () => {
    const { frame, doc } = frameWithField();
    const win = frame.contentWindow as Window;
    const child = scriptOn(win);
    // the child's script hears its probe on ITS OWN window
    const probe = (doc as unknown as Record<symbol, unknown>)[STAMP] as () => boolean;
    expect(probe()).toBe(true);
    const { c } = compose();
    // a bubble of that script: handed off, the attachment steps aside
    const event = new MessageEvent('message', { data: { __bugsee_secure_bubble: 1, areas: [] } });
    Object.defineProperty(event, 'source', { value: win });
    window.dispatchEvent(event);
    expect(areasOf(c)).toEqual([]);
    // document.open(): the window's listeners are erased, the Document (and the stamp) stay
    child.stop(); // removes OUR listener the way open() does (the stamp is re-planted below, as open() keeps it)
    (doc as unknown as Record<symbol, unknown>)[STAMP] = probe;
    expect(probe()).toBe(false);
    frame.dispatchEvent(new Event('load'));
    expect(areasOf(c)).toEqual([{ type: 'text', top: 62, left: 62, bottom: 92, right: 162 }]);
  });

  it('a stamp that is not a function, or whose probe throws, never counts as a live script', () => {
    const { frame, doc } = frameWithField();
    (doc as unknown as Record<symbol, unknown>)[STAMP] = true;
    const { c } = compose();
    bubbleFrom(frame.contentWindow, [A], false);
    expect(areasOf(c)).toEqual([{ type: 'text', top: 62, left: 62, bottom: 92, right: 162 }]);
    (doc as unknown as Record<symbol, unknown>)[STAMP] = () => {
      throw new Error('hostile');
    };
    bubbleFrom(frame.contentWindow, [A], false);
    expect(areasOf(c)).toEqual([{ type: 'text', top: 62, left: 62, bottom: 92, right: 162 }]);
  });

  it('a frame without a window (or without dispatchEvent) is never stamped as alive: the parent attaches (finer masking is never lost)', () => {
    const frameDoc = document.implementation.createHTMLDocument('x');
    const noWindow = createObscuringComposer({ document: frameDoc as never, isTopFrame: false });
    noWindow.start();
    expect((frameDoc as unknown as Record<symbol, unknown>)[STAMP]).toBeUndefined();
    noWindow.stop();
    const doc2 = document.implementation.createHTMLDocument('y');
    const bare = {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    const c = createObscuringComposer({
      document: doc2 as never,
      window: bare as never,
      isTopFrame: false,
    });
    c.start();
    expect(((doc2 as unknown as Record<symbol, unknown>)[STAMP] as () => boolean)()).toBe(false);
    c.stop();
  });

  it('the layout checks (a resize of the page, a motion sample) re-scan the frames at most every 250 ms: no O(page) scan per tick', () => {
    vi.useFakeTimers();
    try {
      frameWithField();
      let fire: () => void = () => undefined;
      let made = 0;
      class FakeResizeObserver {
        constructor(cb: () => void) {
          if (made++ === 0) fire = cb; // this frame's own (an attached child makes one of its own after it)
        }
        observe() {}
        disconnect() {}
      }
      let roots = 0; // one count per combined frame query on a tracked root
      const root = {
        querySelectorAll: (selector: string) => {
          if (selector === 'iframe,frame,object') roots++;
          return [];
        },
      };
      compose({
        resizeObserver: FakeResizeObserver,
        shadow: {
          roots: () => [root],
          all: () => [],
          subscribe: () => () => undefined,
          discover: () => undefined,
          ensure: () => undefined,
        },
      });
      vi.advanceTimersByTime(1000); // settle the start
      const check = (ms: number) => {
        fire();
        vi.advanceTimersByTime(ms);
      };
      const base = roots;
      check(150); // a layout check past the interval: it scans
      const first = roots;
      expect(first).toBeGreaterThan(base);
      check(120); // 120 ms later: inside the interval, no scan
      expect(roots).toBe(first);
      vi.advanceTimersByTime(2000);
      check(150); // past it: it scans again
      expect(roots).toBeGreaterThan(first);
    } finally {
      vi.useRealTimers();
    }
  });

  it('without maskSilentFrames, a scripted document that replaces the attached one keeps its bubbled areas when the attachment is dropped', () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    frameBox(frame);
    const d1 = document.implementation.createHTMLDocument('d1');
    const field = d1.body.appendChild(d1.createElement('input'));
    field.type = 'password';
    field.getBoundingClientRect = () =>
      ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
    Object.defineProperty(frame, 'contentDocument', { value: d1, configurable: true });
    const { c } = compose();
    expect(areasOf(c)).toHaveLength(1); // attached to D1
    delete (frame as unknown as Record<string, unknown>).contentDocument; // the frame now shows D2, the real document
    bubbleFrom(frame.contentWindow, [A]); // D2's own script reports (it stamps D2)
    frame.dispatchEvent(new Event('load')); // the sync sees D1 gone and stops the old attachment
    expect(areasOf(c)).toEqual([expect.objectContaining({ type: 'text' })]);
    expect(JSON.stringify(c.snapshot())).not.toContain('hidden');
  });

  it('without maskSilentFrames, D0 (scripted) then D1 (attached) then D2 (unreadable): the D1 feed is dropped, not kept as a report for D2', () => {
    const { c } = d0d1d2(() => compose());
    expect(areasOf(c)).toEqual([]);
  });

  for (const silent of [false, true]) {
    it(`a late feed of an abandoned attachment (D1) cannot overwrite what D2's script bubbled (maskSilentFrames=${silent})`, async () => {
      const frame = document.body.appendChild(document.createElement('iframe'));
      frameBox(frame);
      const d1 = document.implementation.createHTMLDocument('d1');
      const field = d1.body.appendChild(d1.createElement('input'));
      field.type = 'password';
      field.getBoundingClientRect = () =>
        ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
      Object.defineProperty(frame, 'contentDocument', { value: d1, configurable: true });
      const { c } = compose(silent ? { maskSilentFrames: true } : {});
      // default mode: attached to D1 (its field). maskSilentFrames: an attachment is no report, the frame is masked whole
      expect(silent ? c.snapshot()[0]?.type : areasOf(c).length).toBe(silent ? 'hidden' : 1);
      delete (frame as unknown as Record<string, unknown>).contentDocument; // the frame now shows D2
      bubbleFromWin(frame.contentWindow, [{ type: 'text', top: 1, left: 2, bottom: 3, right: 4 }]); // D2's script reports BEFORE the parent's sync
      // the abandoned D1 composer still observes D1: a late change there feeds the parent once more
      const f2 = d1.body.appendChild(d1.createElement('input'));
      f2.type = 'password';
      f2.getBoundingClientRect = () =>
        ({ top: 60, left: 20, bottom: 90, right: 120, width: 100, height: 30 }) as DOMRect;
      await new Promise((r) => setTimeout(r, 60));
      const snap = c.snapshot();
      // D2's own areas (placed through the frame: inset by the frame origin), never D1's rects
      expect(snap).toHaveLength(1);
      expect(snap[0]).toMatchObject({ type: 'text', top: 53, left: 44, bottom: 55, right: 46 });
    });
  }

  it('without maskSilentFrames, an attached frame turning cross-origin is masked whole and PUSHED at its load (#893)', () => {
    const { frame } = frameWithField();
    const pushed: unknown[] = [];
    const { c } = compose({ onCompose: (a: never) => void pushed.push(a) });
    expect(areasOf(c)).toHaveLength(1);
    Object.defineProperty(frame, 'contentDocument', { value: null, configurable: true });
    frame.dispatchEvent(new Event('load'));
    expect(pushed[pushed.length - 1]).toEqual([
      { type: 'hidden', top: 50, left: 40, bottom: 350, right: 340 },
    ]);
  });

  describe('with maskSilentFrames', () => {
    const silentCompose = () => {
      const pushed: Array<
        Array<{ type: string; top: number; left: number; bottom: number; right: number }>
      > = [];
      const r = compose({
        maskSilentFrames: true,
        onCompose: (a: never) => {
          pushed.push(a);
        },
      });
      return { ...r, pushed };
    };
    const whole = (frame: HTMLIFrameElement) => {
      const r = frame.getBoundingClientRect();
      return { type: 'hidden', top: r.top, left: r.left, bottom: r.bottom, right: r.right };
    };

    it('a same-origin frame with fields is masked WHOLE (an attachment is no report: the fields may sit where the parent cannot see), and stays so when it turns cross-origin (#893)', () => {
      const { frame } = frameWithField();
      const { c, pushed } = silentCompose();
      expect(c.snapshot()).toEqual([whole(frame)]);
      expect(areasOf(c)).toEqual([]);
      Object.defineProperty(frame, 'contentDocument', { value: null, configurable: true });
      frame.dispatchEvent(new Event('load'));
      expect(pushed[pushed.length - 1]).toEqual([whole(frame)]);
    });

    it('a scripted document that replaces the attached one keeps its bubbled areas here too (D1 attached, D2 reports, the sync drops D1)', () => {
      const frame = document.body.appendChild(document.createElement('iframe'));
      frameBox(frame);
      const d1 = document.implementation.createHTMLDocument('d1');
      const field = d1.body.appendChild(d1.createElement('input'));
      field.type = 'password';
      field.getBoundingClientRect = () =>
        ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
      Object.defineProperty(frame, 'contentDocument', { value: d1, configurable: true });
      const { c } = silentCompose();
      expect(c.snapshot()).toEqual([whole(frame)]); // an attachment is no report
      delete (frame as unknown as Record<string, unknown>).contentDocument;
      bubbleFrom(frame.contentWindow, [A]);
      // (no parent-side load here: D2's script re-posts at its own window load, which is what lifts the mask a load puts on it)
      expect(c.snapshot().some((x) => x.type === 'hidden')).toBe(false);
      expect(areasOf(c)).toHaveLength(1);
    });

    it('D0 (scripted) then D1 (attached) then D2 (unreadable): D2 is masked whole until it reports, D1 is no report for it', () => {
      const { c, frame } = d0d1d2(() => silentCompose());
      expect(c.snapshot()).toEqual([whole(frame)]);
    });

    it('after a script replaced the attachment, the parent load masks the frame whole until a newer report from the script lifts it', () => {
      const frame = document.body.appendChild(document.createElement('iframe'));
      frameBox(frame);
      const { c } = silentCompose();
      const send = (areas: unknown[], n: string, q: number) => {
        const event = new MessageEvent('message', {
          data: { __bugsee_secure_bubble: 1, areas, n, q },
        });
        Object.defineProperty(event, 'source', { value: frame.contentWindow });
        window.dispatchEvent(event);
      };
      bubbleFromWin(frame.contentWindow, []); // stamps the document and releases the attachment
      send([A], 'd2', 1);
      expect(areasOf(c)).toHaveLength(1);
      frame.dispatchEvent(new Event('load')); // the parent's load: the old report is not proof for this document
      expect(c.snapshot()).toEqual([whole(frame)]);
      send([A], 'd2', 2); // the script's own re-post after its load
      expect(c.snapshot().some((x) => x.type === 'hidden')).toBe(false);
      expect(areasOf(c)).toHaveLength(1);
    });

    it('a scripted frame that turns cross-origin loses its old areas: masked whole, not left with the stale ones', () => {
      const { frame } = frameWithField();
      const { c, pushed } = silentCompose();
      bubbleFrom(frame.contentWindow, [A]);
      expect(areasOf(c)).toHaveLength(1);
      Object.defineProperty(frame, 'contentDocument', { value: null, configurable: true });
      frame.dispatchEvent(new Event('load'));
      expect(pushed[pushed.length - 1]).toEqual([whole(frame)]);
    });

    it('a scripted frame that navigates to a same-origin document with no script is masked whole (no attachment lifts it), until its script reports (#893)', () => {
      const { frame } = frameWithField();
      const { c } = silentCompose();
      bubbleFrom(frame.contentWindow, [A]);
      const next = document.implementation.createHTMLDocument('b');
      const field = next.body.appendChild(next.createElement('input'));
      field.type = 'password';
      field.getBoundingClientRect = () =>
        ({ top: 10, left: 20, bottom: 40, right: 120, width: 100, height: 30 }) as DOMRect;
      Object.defineProperty(frame, 'contentDocument', { value: next, configurable: true });
      frame.dispatchEvent(new Event('load'));
      expect(c.snapshot()).toEqual([whole(frame)]);
      expect(areasOf(c)).toEqual([]);
    });
  });

  it('a stop whose removeEventListener throws still withdraws the stamp: the probe answers false afterwards (never a stopped script that speaks for the document)', () => {
    const frameDoc = document.implementation.createHTMLDocument('x');
    const listeners = new Set<() => void>();
    const win = {
      addEventListener: (t: string, l: () => void) => {
        if (t === '__bugsee_frame_ping') listeners.add(l);
      },
      removeEventListener: () => {
        throw new Error('patched');
      },
      dispatchEvent: () => {
        for (const l of listeners) l();
        return true;
      },
    };
    const c = createObscuringComposer({
      document: frameDoc as never,
      window: win as never,
      isTopFrame: false,
    });
    c.start();
    const rec = frameDoc as unknown as Record<symbol, unknown>;
    const probe = rec[STAMP] as () => boolean;
    expect(probe()).toBe(true);
    c.stop();
    expect(rec[STAMP]).toBeUndefined();
    expect(probe()).toBe(false); // even a reference kept before the stop
  });

  it('a probe that answers truthy but not `true` does not count, and the probe runs once per bubble', () => {
    const { frame, doc } = frameWithField();
    let calls = 0;
    (doc as unknown as Record<symbol, unknown>)[STAMP] = () => {
      calls++;
      return 1;
    };
    const { c } = compose();
    bubbleFrom(frame.contentWindow, [], false);
    expect(areasOf(c)).toEqual([{ type: 'text', top: 62, left: 62, bottom: 92, right: 162 }]);
    expect(calls).toBe(1);
  });

  it('a restart replaces the stamp instead of stacking a second listener', () => {
    const frameDoc = document.implementation.createHTMLDocument('x');
    let adds = 0;
    let removes = 0;
    const win = {
      addEventListener: (t: string) => {
        if (t === '__bugsee_frame_ping') adds++;
      },
      removeEventListener: (t: string) => {
        if (t === '__bugsee_frame_ping') removes++;
      },
      dispatchEvent: () => true,
    };
    const c = createObscuringComposer({
      document: frameDoc as never,
      window: win as never,
      isTopFrame: false,
    });
    c.start();
    c.start();
    expect([adds, removes]).toEqual([2, 1]);
    c.stop();
    expect(removes).toBe(2);
  });

  it('a frozen document cannot be stamped: the start still works', () => {
    const frozen = Object.freeze(document.implementation.createHTMLDocument('x'));
    const child = createObscuringComposer({
      document: frozen as never,
      window: window as never,
      isTopFrame: false,
    });
    expect(() => child.start()).not.toThrow();
    child.stop();
  });

  it('a bubble from a window whose document throws on every read is accepted and hands nothing off', () => {
    const { c } = compose();
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('hostile');
        },
      },
    );
    const foreign = { parent: window, document: hostile };
    expect(() => bubbleFrom(foreign, [A], false)).not.toThrow();
    expect(c.snapshot().some((a) => a.right - a.left > 1000)).toBe(true);
  });

  it('an unstamped bubble that arrived while the frame was unreadable does not stop the parent from attaching once it is readable', () => {
    const { frame, doc } = frameWithField();
    Object.defineProperty(frame, 'contentDocument', { value: null, configurable: true });
    const { c } = compose();
    bubbleFrom(frame.contentWindow, [A], false);
    Object.defineProperty(frame, 'contentDocument', { value: doc, configurable: true });
    frame.dispatchEvent(new Event('load'));
    expect(areasOf(c)).toEqual([{ type: 'text', top: 62, left: 62, bottom: 92, right: 162 }]);
  });
});
