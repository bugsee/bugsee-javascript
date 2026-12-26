// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { getShadowTracker } from './shadow-roots';

// #856 `maskSilentFrames`: a frame whose window has not reported is secure as a whole, until it reports.
getShadowTracker();

const made: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  document.body.innerHTML = '';
});
const box = (el: Element, top = 50, left = 40) => {
  (el as HTMLElement).getBoundingClientRect = () =>
    ({ top, left, bottom: top + 300, right: left + 300 }) as DOMRect;
  Object.defineProperty(el, 'offsetWidth', { value: 300 });
  Object.defineProperty(el, 'offsetHeight', { value: 300 });
};
/** A frame element standing in for a CROSS-ORIGIN one: a window, no readable document. */
const crossOrigin = (parent: ParentNode = document.body, tag = 'iframe') => {
  const el = parent.appendChild(document.createElement(tag));
  box(el);
  Object.defineProperty(el, 'contentDocument', { value: null, configurable: true });
  const win = { parent: window, stand: 'in' };
  Object.defineProperty(el, 'contentWindow', { value: win, configurable: true });
  return { el, win };
};
const compose = (extra: Record<string, unknown> = {}) => {
  const pushed: Array<
    Array<{
      type: string;
      top: number;
      left: number;
      bottom: number;
      right: number;
      focused?: boolean;
    }>
  > = [];
  const c = createObscuringComposer({
    document: document as never,
    window: window as never,
    isTopFrame: true,
    onCompose: (a) => {
      pushed.push(a as never);
    },
    maskSilentFrames: true,
    ...extra,
  });
  made.push(c);
  c.start();
  return { c, pushed };
};
const bubble = (source: unknown, areas: unknown[] = [], n?: string, loading = false) => {
  const event = new MessageEvent('message', {
    data: {
      __bugsee_secure_bubble: 1,
      areas,
      ...(n !== undefined ? { n } : {}),
      ...(loading ? { r: 'loading' } : {}),
    },
  });
  Object.defineProperty(event, 'source', { value: source });
  window.dispatchEvent(event);
};
const rect = { top: 50, left: 40, bottom: 350, right: 340 };

describe('maskSilentFrames (#856)', () => {
  it('is OFF by default: a frame that never reported is not masked', () => {
    crossOrigin();
    const { c } = compose({ maskSilentFrames: undefined });
    expect(c.snapshot()).toEqual([]);
  });

  it('masks a never-reported cross-origin frame as a whole, from the FIRST push', () => {
    crossOrigin();
    const { pushed } = compose();
    expect(pushed[0]).toEqual([{ type: 'hidden', ...rect }]);
  });

  it('masks a <frame> element and an iframe inside an open shadow root', () => {
    crossOrigin(document.body, 'frame');
    const root = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    crossOrigin(root);
    const { c } = compose();
    expect(c.snapshot()).toEqual([
      { type: 'hidden', ...rect },
      { type: 'hidden', ...rect },
    ]);
  });

  it('claims the keyboard when the frame element is the active element (the focused flag, a text area)', () => {
    const { el } = crossOrigin();
    (el as HTMLElement).tabIndex = 0;
    (el as HTMLElement).focus();
    expect(document.activeElement).toBe(el);
    const { c } = compose();
    expect(c.snapshot()).toEqual([{ type: 'text', ...rect, focused: true }]);
  });

  it('claims the keyboard for a frame that is the activeElement of its shadow root', () => {
    const root = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    const { el } = crossOrigin(root);
    (el as HTMLElement).tabIndex = 0;
    (el as HTMLElement).focus();
    const { c } = compose();
    expect(c.snapshot()).toEqual([{ type: 'text', ...rect, focused: true }]);
  });

  it('an unreadable root answers focus as claimed (fails closed)', () => {
    const { el } = crossOrigin();
    Object.defineProperty(el, 'getRootNode', {
      value: () => {
        throw new Error('hostile');
      },
    });
    const { c } = compose();
    expect(c.snapshot()).toEqual([{ type: 'text', ...rect, focused: true }]);
  });

  it('a report from its CURRENT window lifts the mask (an empty list: nothing to hide)', () => {
    const { win } = crossOrigin();
    const { c, pushed } = compose();
    expect(c.snapshot()).toHaveLength(1);
    bubble(win, [], 'doc-1');
    expect(pushed[pushed.length - 1]).toEqual([]);
    expect(c.snapshot()).toEqual([]);
  });

  it('a report from ANOTHER window does not lift it', () => {
    crossOrigin();
    const { c } = compose();
    bubble({ parent: window, other: true }, []);
    expect(c.snapshot().length).toBeGreaterThan(0);
  });

  it('the load of a document that reported while still loading is its own; a later load is a navigation: masked again until the NEW document reports', () => {
    const { el, win } = crossOrigin();
    const { c, pushed } = compose();
    bubble(win, [], 'doc-1', true); // a document-start script: it reports while loading
    el.dispatchEvent(new Event('load')); // its own load: fine
    expect(c.snapshot()).toEqual([]);
    el.dispatchEvent(new Event('load')); // navigated: no report since
    expect(pushed[pushed.length - 1]).toEqual([{ type: 'hidden', ...rect }]);
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
    bubble(win, [], 'doc-2', true); // the new document reports while loading ...
    expect(c.snapshot()).toEqual([]);
    el.dispatchEvent(new Event('load')); // ... and its own load follows: fine
    expect(c.snapshot()).toEqual([]);
  });

  it('a load of a frame that never reported changes nothing (it is silent already)', () => {
    const { el } = crossOrigin();
    const { c, pushed } = compose();
    const before = pushed.length;
    el.dispatchEvent(new Event('load'));
    expect(pushed.length).toBe(before);
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
  });

  it('a document that reported when it was already loaded (a late copy) expects no load: the next load is a navigation', () => {
    const { el, win } = crossOrigin();
    const { c } = compose();
    bubble(win, [], 'doc-1'); // complete: no `r`
    expect(c.snapshot()).toEqual([]);
    el.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
  });

  it('further reports of the same document do not re-arm the expected load', () => {
    const { el, win } = crossOrigin();
    const { c } = compose();
    bubble(win, [], 'doc-1');
    bubble(win, [], 'doc-1', true); // the same document again (a later change): its instance did not change
    el.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
  });

  it('a load of a frame in an open shadow root is heard too', () => {
    const root = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    const { el, win } = crossOrigin(root);
    const { c } = compose();
    bubble(win, [], 'doc-1', true);
    el.dispatchEvent(new Event('load'));
    el.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
  });

  it('a transformed frame is masked by its bounding rect (a transform only grows the box)', () => {
    const { el } = crossOrigin();
    (el as HTMLElement).getBoundingClientRect = () =>
      ({ top: 10, left: 20, bottom: 400, right: 410 }) as DOMRect;
    const { c } = compose();
    expect(c.snapshot()).toEqual([{ type: 'hidden', top: 10, left: 20, bottom: 400, right: 410 }]);
  });

  it('a changed frame position is PUSHED (the layout gate sees the silent frames)', async () => {
    const { el } = crossOrigin();
    const { pushed } = compose();
    const before = pushed.length;
    (el as HTMLElement).getBoundingClientRect = () =>
      ({ top: 80, left: 40, bottom: 380, right: 340 }) as DOMRect;
    document.body.appendChild(document.createElement('div')); // a DOM change makes the gate look
    await new Promise((r) => setTimeout(r, 30));
    expect(pushed.length).toBeGreaterThan(before);
    expect(pushed[pushed.length - 1]).toEqual([
      { type: 'hidden', top: 80, left: 40, bottom: 380, right: 340 },
    ]);
  });

  it('a nested cross-origin frame inside an attached same-origin frame is masked too', () => {
    const outer = document.body.appendChild(document.createElement('iframe'));
    box(outer);
    const inner = (outer.contentDocument as Document).body.appendChild(
      (outer.contentDocument as Document).createElement('iframe'),
    );
    (inner as HTMLElement).getBoundingClientRect = () =>
      ({ top: 10, left: 10, bottom: 110, right: 110 }) as DOMRect;
    Object.defineProperty(inner, 'offsetWidth', { value: 100 });
    Object.defineProperty(inner, 'offsetHeight', { value: 100 });
    Object.defineProperty(inner, 'contentDocument', { value: null, configurable: true });
    const { c } = compose();
    expect(c.snapshot().some((a) => a.type === 'hidden' && a.right - a.left < 200)).toBe(true);
  });

  it('a frame script still loading says so in its bubble (and a complete one does not)', () => {
    const posts: unknown[] = [];
    const doc = document.implementation.createHTMLDocument('x');
    Object.defineProperty(doc, 'readyState', { value: 'loading' });
    const c = createObscuringComposer({
      document: doc as never,
      window: {
        parent: { postMessage: (m: unknown) => posts.push(m) },
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      } as never,
      isTopFrame: false,
    });
    made.push(c);
    c.start();
    expect(posts[0]).toMatchObject({ r: 'loading' });
    const broken = document.implementation.createHTMLDocument('y');
    Object.defineProperty(broken, 'readyState', {
      get() {
        throw new Error('hostile');
      },
    });
    const posts2: unknown[] = [];
    const c2 = createObscuringComposer({
      document: broken as never,
      window: {
        parent: { postMessage: (m: unknown) => posts2.push(m) },
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      } as never,
      isTopFrame: false,
    });
    made.push(c2);
    c2.start();
    expect(posts2[0]).not.toHaveProperty('r');
  });

  it('a frame script with no secure fields posts an EMPTY list, with its instance id, on start', () => {
    const posts: unknown[] = [];
    const c = createObscuringComposer({
      document: document as never,
      window: {
        ...window,
        parent: { postMessage: (m: unknown) => posts.push(m) },
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      } as never,
      isTopFrame: false,
    });
    made.push(c);
    c.start();
    expect(posts[0]).toMatchObject({ __bugsee_secure_bubble: 1, areas: [], n: expect.any(String) });
  });

  it('a frame the parent ATTACHED to is not re-masked as a whole by its loads (the attachment follows its documents)', () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    box(frame);
    const { c } = compose();
    frame.dispatchEvent(new Event('load'));
    frame.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual([]);
  });

  it('a load event with no readable target does nothing, and a load handler that throws is reported once', () => {
    const errors: unknown[] = [];
    const { el } = crossOrigin();
    const { c } = compose({ onError: (e: unknown) => errors.push(e) });
    document.dispatchEvent(new Event('load')); // target is the document: not a frame
    expect(c.snapshot()).toHaveLength(1);
    Object.defineProperty(el, 'contentWindow', {
      get() {
        throw new Error('hostile');
      },
      configurable: true,
    });
    el.dispatchEvent(new Event('load'));
    expect(errors.length).toBeGreaterThan(0);
  });

  it('a listener that cannot be removed at stop costs only itself (reported)', () => {
    const root = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    crossOrigin(root);
    const errors: unknown[] = [];
    const { c } = compose({ onError: (e: unknown) => errors.push(e) });
    Object.defineProperty(root, 'removeEventListener', {
      value: () => {
        throw new Error('patched');
      },
    });
    c.stop();
    expect(errors.length).toBeGreaterThan(0);
  });
});
