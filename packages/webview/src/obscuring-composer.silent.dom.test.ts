// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import type { SecureArea } from './protocol';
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
const bubble = (source: unknown, areas: unknown[] = [], n?: string, q?: number, bye = false) => {
  const event = new MessageEvent('message', {
    data: bye
      ? { __bugsee_secure_bubble_bye: 1, ...(n !== undefined ? { n } : {}) }
      : {
          __bugsee_secure_bubble: 1,
          areas,
          ...(n !== undefined ? { n } : {}),
          ...(q !== undefined ? { q } : {}),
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

  it('a load of a frame that reported masks it again; only a NEW instance, or a report sent after the load (a higher counter), lifts it', () => {
    const { el, win } = crossOrigin();
    const { c, pushed } = compose();
    bubble(win, [], 'doc-1', 1); // a document-start script: it reports while loading
    expect(c.snapshot()).toEqual([]);
    el.dispatchEvent(new Event('load')); // the load: the mask is on until a report newer than it
    expect(pushed[pushed.length - 1]).toEqual([{ type: 'hidden', ...rect }]);
    bubble(win, [], 'doc-1', 1); // the same report, in flight: not newer
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
    bubble(win, [], 'doc-1'); // no counter at all (forged, or an old script): lifts nothing
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
    bubble(win, [], 'doc-1', 2); // the script's own post after its window load: lifts
    expect(c.snapshot()).toEqual([]);
  });

  it('a NEW instance lifts the mask whatever its counter (a document that reported at once, after the old one)', () => {
    const { el, win } = crossOrigin();
    const { c } = compose();
    bubble(win, [], 'doc-1', 5);
    el.dispatchEvent(new Event('load')); // navigated to a document with no script
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
    bubble(win, [], 'doc-2', 1);
    expect(c.snapshot()).toEqual([]);
  });

  it('a document whose own load never fires cannot release the next one: two loads with no report in between stay masked', () => {
    const { el, win } = crossOrigin();
    const { c } = compose();
    bubble(win, [], 'doc-1', 1); // reported while loading; its load never fires (a hanging image)
    el.dispatchEvent(new Event('load')); // the next document (no script) finishes loading
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
  });

  it('a farewell (pagehide) of the reporting document masks the frame at once, from the commit of the next document, and only a new instance or a later counter lifts it', () => {
    const { win } = crossOrigin();
    const { c, pushed } = compose();
    bubble(win, [], 'doc-1', 3);
    expect(c.snapshot()).toEqual([]);
    bubble(win, [], 'doc-1', 4, true); // pagehide: the next document is unknown
    expect(pushed[pushed.length - 1]).toEqual([{ type: 'hidden', ...rect }]);
    bubble(win, [], 'doc-1', 3); // an in-flight report of the old document: not newer
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
    bubble(win, [], 'doc-2', 1); // the new document reports
    expect(c.snapshot()).toEqual([]);
  });

  it('after its farewell a frame script posts nothing (a later pagehide listener of the page may still change the DOM) until restored from the bfcache', () => {
    const { win, posts, listeners } = scriptWindow();
    const doc = document.implementation.createHTMLDocument('x');
    Object.defineProperty(doc, 'readyState', { value: 'complete' });
    const c = createObscuringComposer({
      document: doc as never,
      window: win as never,
      isTopFrame: false,
    });
    made.push(c);
    c.start();
    for (const l of listeners.pagehide ?? []) l();
    const sent = posts.length;
    c.refresh(); // what a late DOM change does: it posts through emit
    expect(posts.length).toBe(sent);
    for (const l of listeners.pageshow ?? []) l({ persisted: true });
    expect(posts.length).toBe(sent + 1); // spoken again
    c.refresh();
    expect(posts.length).toBe(sent + 2);
  });

  it('a synthetic (untrusted) pagehide neither says goodbye nor silences the frame script', () => {
    const { win, posts, listeners } = scriptWindow();
    const doc = document.implementation.createHTMLDocument('x');
    Object.defineProperty(doc, 'readyState', { value: 'complete' });
    const c = createObscuringComposer({
      document: doc as never,
      window: win as never,
      isTopFrame: false,
    });
    made.push(c);
    c.start();
    const sent = posts.length;
    for (const l of listeners.pagehide ?? []) l({ isTrusted: false });
    expect(posts.length).toBe(sent);
    c.refresh();
    expect(posts.length).toBe(sent + 1);
  });

  it('moving an <embed> only horizontally is re-posted', () => {
    vi.useFakeTimers();
    try {
      const e1 = document.body.appendChild(document.createElement('embed'));
      box(e1);
      const { pushed } = compose();
      vi.advanceTimersByTime(1000);
      const base = pushed.length;
      (e1 as HTMLElement).getBoundingClientRect = () =>
        ({ top: 50, left: 90, bottom: 350, right: 390 }) as DOMRect;
      motion();
      expect(pushed.length).toBeGreaterThan(base);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a synthetic (untrusted) persisted pageshow does not lift the farewell silence', () => {
    const { win, posts, listeners } = scriptWindow();
    const doc = document.implementation.createHTMLDocument('x');
    Object.defineProperty(doc, 'readyState', { value: 'complete' });
    const c = createObscuringComposer({
      document: doc as never,
      window: win as never,
      isTopFrame: false,
    });
    made.push(c);
    c.start();
    for (const l of listeners.pagehide ?? []) l();
    const sent = posts.length;
    for (const l of listeners.pageshow ?? []) l({ persisted: true, isTrusted: false });
    c.refresh();
    expect(posts.length).toBe(sent);
    for (const l of listeners.pageshow ?? []) l({ persisted: true, isTrusted: true });
    expect(posts.length).toBe(sent + 1);
  });

  it('a focus scan that throws is reported and pushes every time it fails (unknown is never unchanged)', async () => {
    crossOrigin();
    const errors: unknown[] = [];
    const { pushed } = compose({ onError: (e: unknown) => errors.push(e) });
    const spy = vi.spyOn(document, 'querySelectorAll').mockImplementation(() => {
      throw new Error('patched');
    });
    const before = pushed.length;
    window.dispatchEvent(new Event('blur'));
    await new Promise((r) => setTimeout(r, 20));
    const afterOne = pushed.length;
    window.dispatchEvent(new Event('focus'));
    await new Promise((r) => setTimeout(r, 20));
    spy.mockRestore();
    expect(errors.length).toBeGreaterThan(0);
    expect(afterOne).toBeGreaterThan(before);
    expect(pushed.length).toBeGreaterThan(afterOne); // the second failure pushes too
  });

  it('a farewell is matched by its instance id even when its source fails admission (the window of an unloading cross-process document)', () => {
    const { win } = crossOrigin();
    const { c, pushed } = compose();
    bubble(win, [], 'doc-1', 3);
    expect(c.snapshot()).toEqual([]);
    bubble({ parent: {}, unloading: true }, [], 'doc-1', 4, true); // not a window this frame admits
    expect(pushed[pushed.length - 1]).toEqual([{ type: 'hidden', ...rect }]);
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
  });

  it('a farewell with an unknown instance id changes nothing', () => {
    const { win } = crossOrigin();
    const { c } = compose();
    bubble(win, [], 'doc-1', 3);
    bubble({ parent: {} }, [], 'doc-other', 4, true);
    expect(c.snapshot()).toEqual([]);
  });

  it('a farewell never trusts its own counter (a forged huge one cannot pin the mask); one from a frame that never reported does nothing, and one with the option off masks too (#896)', () => {
    const { win } = crossOrigin();
    const { c } = compose();
    bubble(win, [], 'doc-1', 3);
    bubble(win, [], 'doc-1', 1e308, true); // forged: the mark is what was HEARD (3), not this
    bubble(win, [], 'doc-1', 3);
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
    bubble(win, [], 'doc-1', 4); // newer than anything heard before the farewell: the document still lives
    expect(c.snapshot()).toEqual([]);
    bubble(win, [], 'doc-1', 5, true);
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
    bubble(win, [], 'doc-2', 1);
    expect(c.snapshot()).toEqual([]);
    c.stop();
    document.body.innerHTML = '';
    const other = crossOrigin();
    const off = compose({ maskSilentFrames: undefined });
    bubble(other.win, [], 'doc-9', 1);
    bubble(other.win, [], 'doc-9', 2, true);
    expect(off.c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
    const fresh = crossOrigin();
    const on = compose();
    bubble(fresh.win, [], 'doc-8', 1, true); // never reported before: silent already
    expect(on.pushed.length).toBeGreaterThan(0);
  });

  it('a silent <embed> (no report can be tied to it) is always masked whole, in the document and in a shadow root, and its move is re-posted', () => {
    const e1 = document.body.appendChild(document.createElement('embed'));
    box(e1);
    const root = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    const e2 = root.appendChild(document.createElement('embed'));
    box(e2, 400, 40);
    const { c } = compose();
    expect(c.snapshot()).toEqual([
      { type: 'hidden', top: 50, left: 40, bottom: 350, right: 340 },
      { type: 'hidden', top: 400, left: 40, bottom: 700, right: 340 },
    ]);
  });

  it('an <embed> is ignored with the option off', () => {
    const e1 = document.body.appendChild(document.createElement('embed'));
    box(e1);
    const { c } = compose({ maskSilentFrames: undefined });
    expect(c.snapshot()).toEqual([]);
  });

  it('a layout-only move of an <embed> is re-posted', () => {
    vi.useFakeTimers();
    try {
      const e1 = document.body.appendChild(document.createElement('embed'));
      box(e1);
      const { pushed } = compose();
      vi.advanceTimersByTime(1000);
      const base = pushed.length;
      (e1 as HTMLElement).getBoundingClientRect = () =>
        ({ top: 90, left: 40, bottom: 390, right: 340 }) as DOMRect;
      motion();
      expect(pushed.length).toBeGreaterThan(base);
      expect(pushed[pushed.length - 1]).toEqual([
        { type: 'hidden', top: 90, left: 40, bottom: 390, right: 340 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a stale frame is masked whole, not twice: its old fine areas are skipped', () => {
    const { el, win } = crossOrigin();
    const { c } = compose();
    bubble(win, [{ type: 'text', top: 1, left: 2, bottom: 3, right: 4 }], 'doc-1', 1);
    expect(c.snapshot()).toHaveLength(1);
    el.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
  });

  it('a load of a frame that never reported changes nothing (it is silent already)', () => {
    const { el } = crossOrigin();
    const { c, pushed } = compose();
    const before = pushed.length;
    el.dispatchEvent(new Event('load'));
    expect(pushed.length).toBe(before);
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
  });

  it('a load of a frame in an open shadow root is heard too', () => {
    const root = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    const { el, win } = crossOrigin(root);
    const { c } = compose();
    bubble(win, [], 'doc-1', 1);
    el.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
  });

  it('the load listener of a shadow root whose host was DISCONNECTED meanwhile is removed at stop too, and one failing removal costs only itself', () => {
    const host = document.body.appendChild(document.createElement('div'));
    const root = host.attachShadow({ mode: 'open' });
    crossOrigin(root);
    const host2 = document.body.appendChild(document.createElement('div'));
    const root2 = host2.attachShadow({ mode: 'open' });
    crossOrigin(root2);
    const removed: string[] = [];
    const errors: unknown[] = [];
    const original = root.removeEventListener.bind(root);
    root.removeEventListener = ((t: string, ...rest: unknown[]) => {
      removed.push(t);
      return (original as (...a: unknown[]) => void)(t, ...rest);
    }) as never;
    const original2 = root2.removeEventListener.bind(root2);
    root2.removeEventListener = ((t: string, ...rest: unknown[]) => {
      if (t === 'load') {
        throw new Error('page-patched');
      }
      return (original2 as (...a: unknown[]) => void)(t, ...rest);
    }) as never;
    const host3 = document.body.appendChild(document.createElement('div'));
    const root3 = host3.attachShadow({ mode: 'open' });
    crossOrigin(root3);
    const removed3: string[] = [];
    const original3 = root3.removeEventListener.bind(root3);
    root3.removeEventListener = ((t: string, ...rest: unknown[]) => {
      removed3.push(t);
      return (original3 as (...a: unknown[]) => void)(t, ...rest);
    }) as never;
    const { c } = compose({ onError: (e: unknown) => errors.push(e) });
    host.remove(); // disconnected: `roots()` no longer lists it, `all()` still does
    c.stop();
    expect(removed).toContain('load');
    expect(errors).toHaveLength(1); // root2's failure, reported, did not skip the rest
    expect(removed3).toContain('load'); // a root AFTER the failing one is still cleaned
  });

  it('a shadow tracker that cannot list its roots at stop is reported, never thrown', () => {
    const errors: unknown[] = [];
    const real = getShadowTracker();
    let broken = false;
    const shadow = new Proxy(real, {
      get(target, prop) {
        if (prop === 'all' && broken) {
          broken = false; // only the composer's own listing fails (the source's own stop is not under test)
          return () => {
            throw new Error('tracker gone');
          };
        }
        const v = (target as never)[prop];
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const { c } = compose({ shadow, onError: (e: unknown) => errors.push(e) });
    broken = true;
    expect(() => c.stop()).not.toThrow();
    expect(errors).toHaveLength(1);
  });

  it('the shadow-root load listeners are removed at stop', () => {
    const root = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    crossOrigin(root);
    const removed: string[] = [];
    const original = root.removeEventListener.bind(root);
    root.removeEventListener = ((t: string, ...rest: unknown[]) => {
      removed.push(t);
      return (original as (...a: unknown[]) => void)(t, ...rest);
    }) as never;
    const { c } = compose();
    c.stop();
    expect(removed).toContain('load');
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

  it('a frame whose TOP edge alone moves is pushed (#907)', async () => {
    const { el } = crossOrigin();
    const { pushed } = compose();
    const change = async () => {
      document.body.appendChild(document.createElement('div'));
      await new Promise((r) => setTimeout(r, 30));
    };
    await change(); // the first check after a start posts anyway: it is the baseline
    (el as HTMLElement).getBoundingClientRect = () =>
      ({ top: 20, left: 40, bottom: 350, right: 340 }) as DOMRect;
    await change();
    expect(pushed.at(-1)).toEqual([{ type: 'hidden', top: 20, left: 40, bottom: 350, right: 340 }]);
  });

  it('a page that replaced window.scrollX does not move the masks (#907)', () => {
    crossOrigin();
    const { c } = compose();
    const native = Object.getOwnPropertyDescriptor(window, 'scrollX') as PropertyDescriptor;
    try {
      Object.defineProperty(window, 'scrollX', { configurable: true, value: 500 });
      expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
    } finally {
      Object.defineProperty(window, 'scrollX', native);
    }
  });

  it('a throwing Array.prototype.some does not stop the push (#907)', async () => {
    const { el } = crossOrigin();
    const { pushed } = compose();
    const some = Array.prototype.some;
    const before = pushed.length;
    try {
      Array.prototype.some = () => {
        throw new Error('page');
      };
      (el as HTMLElement).getBoundingClientRect = () =>
        ({ top: 80, left: 40, bottom: 380, right: 340 }) as DOMRect;
      document.body.appendChild(document.createElement('div'));
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      Array.prototype.some = some;
    }
    expect(pushed.slice(before).at(-1)).toEqual([
      { type: 'hidden', top: 80, left: 40, bottom: 380, right: 340 },
    ]);
  });

  it('a page that shadows Map and Set after the SDK loaded loses and over-masks nothing (#907)', async () => {
    const [NativeMap, NativeSet] = [Map, Set];
    const { el } = crossOrigin();
    const gone = class {
      constructor() {
        throw new Error('page');
      }
    };
    let pushed: ReturnType<typeof compose>['pushed'] = [];
    let areas: SecureArea[] = [];
    try {
      globalThis.Map = gone as never;
      globalThis.Set = gone as never;
      const made = compose();
      pushed = made.pushed;
      await new Promise((r) => setTimeout(r, 30));
      areas = made.c.snapshot();
    } finally {
      globalThis.Map = NativeMap;
      globalThis.Set = NativeSet;
    }
    expect(el).toBeDefined();
    expect(areas).toHaveLength(1);
    expect(areas[0]?.right).toBeLessThan(10_000);
    expect(pushed.at(-1)).toEqual(areas);
  });

  it('drops every closed child in one pass, deleting while it walks them (#907)', async () => {
    const children = [crossOrigin(), crossOrigin(), crossOrigin()];
    const { c } = compose();
    for (const [i, { win }] of children.entries()) {
      bubble(win, [{ type: 'text', top: 10 + i, left: 10, bottom: 30, right: 100 }], 'n', 1);
    }
    expect(c.snapshot()).toHaveLength(3);
    for (const { el, win } of [children[0], children[1]] as typeof children) {
      Object.assign(win, { closed: true });
      el.remove();
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(c.snapshot()).toEqual([expect.objectContaining({ top: 64 })]);
    // forgotten, not only skipped: a window that reads as open again brings nothing back
    for (const { win } of children) {
      Object.assign(win, { closed: false });
    }
    expect(c.snapshot()).toEqual([expect.objectContaining({ top: 64 })]);
  });

  it('a same-origin frame holding a cross-origin one is masked whole (the parent does not attach under maskSilentFrames), covering the nested one (#893)', () => {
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
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
  });

  /** A frame script on a fake window that records its listeners and posts. */
  const scriptWindow = () => {
    const posts: Array<Record<string, unknown>> = [];
    const listeners: Record<string, Array<(e?: unknown) => void>> = {};
    const win = {
      parent: { postMessage: (m: Record<string, unknown>) => posts.push(m) },
      addEventListener: (t: string, l: (e?: unknown) => void) => {
        listeners[t] = [...(listeners[t] ?? []), l];
      },
      removeEventListener: (t: string, l: (e?: unknown) => void) => {
        listeners[t] = (listeners[t] ?? []).filter((x) => x !== l);
      },
    };
    return { win, posts, listeners };
  };

  it('a frame script that started while loading posts once more at its window load, with a higher counter (a parent that masked at the frame load lifts on it)', () => {
    const { win, posts, listeners } = scriptWindow();
    const doc = document.implementation.createHTMLDocument('x');
    let state = 'loading';
    Object.defineProperty(doc, 'readyState', { get: () => state });
    const c = createObscuringComposer({
      document: doc as never,
      window: win as never,
      isTopFrame: false,
    });
    made.push(c);
    c.start();
    state = 'interactive';
    for (const l of listeners.DOMContentLoaded ?? []) l(); // the first report (#926)
    const first = posts.length;
    const base = scriptWindow();
    const done = document.implementation.createHTMLDocument('z');
    Object.defineProperty(done, 'readyState', { value: 'complete' });
    const cb = createObscuringComposer({
      document: done as never,
      window: base.win as never,
      isTopFrame: false,
    });
    made.push(cb);
    cb.start();
    expect(listeners.load).toHaveLength((base.listeners.load ?? []).length + 1); // exactly the one extra post
    listeners.load?.[listeners.load.length - 1]?.(); // the extra one is the last registered
    expect(posts.length).toBe(first + 1);
    const last = posts[posts.length - 1] as { q: number; n: string };
    expect(last.q).toBeGreaterThan((posts[first - 1] as { q: number }).q);
    expect(last.n).toBe((posts[0] as { n: string }).n);
    c.stop();
    expect(listeners.load ?? []).toHaveLength(0); // all undone
  });

  it('a restart is harmless, and an extra listener that cannot be removed is reported, never thrown', () => {
    const { win } = scriptWindow();
    const errors: unknown[] = [];
    const doc = document.implementation.createHTMLDocument('x');
    Object.defineProperty(doc, 'readyState', { value: 'loading' });
    const c = createObscuringComposer({
      document: doc as never,
      window: win as never,
      isTopFrame: false,
      onError: (e) => errors.push(e),
    });
    made.push(c);
    c.start();
    c.start();
    win.removeEventListener = () => {
      throw new Error('patched');
    };
    c.stop();
    expect(errors.length).toBeGreaterThan(0);
  });

  it('a frame script says goodbye on pagehide (its own message key, the same instance) and speaks again when restored from the bfcache', () => {
    const { win, posts, listeners } = scriptWindow();
    const doc = document.implementation.createHTMLDocument('x');
    Object.defineProperty(doc, 'readyState', { value: 'complete' });
    const c = createObscuringComposer({
      document: doc as never,
      window: win as never,
      isTopFrame: false,
    });
    made.push(c);
    c.start();
    const first = posts[0] as { n: string; q: number };
    for (const l of listeners.pagehide ?? []) l();
    const bye = posts[posts.length - 1] as Record<string, unknown>;
    // its own key, no bubble key and no areas: an OLDER parent's acceptance rule (`bubble key === 1 && areas is an array`) must reject it,
    // or it would read the farewell as an empty report and clear the frame's areas
    const oldParserAccepts = (d: Record<string, unknown>): boolean =>
      d.__bugsee_secure_bubble === 1 && Array.isArray(d.areas);
    expect(bye).toEqual({ __bugsee_secure_bubble_bye: 1, n: first.n });
    expect(oldParserAccepts(bye)).toBe(false);
    expect(oldParserAccepts(first as unknown as Record<string, unknown>)).toBe(true); // the rule itself accepts a real report
    const count = posts.length;
    for (const l of listeners.pageshow ?? []) l({ persisted: false });
    expect(posts.length).toBe(count); // a plain show says nothing
    for (const l of listeners.pageshow ?? []) l({ persisted: true });
    expect(posts.length).toBe(count + 1);
    c.stop();
    expect(listeners.pagehide ?? []).toHaveLength(0);
    expect(listeners.pageshow ?? []).toHaveLength(0);
  });

  it('a farewell that cannot be posted is reported, never thrown', () => {
    const { win, listeners } = scriptWindow();
    const errors: unknown[] = [];
    const doc = document.implementation.createHTMLDocument('x');
    Object.defineProperty(doc, 'readyState', { value: 'complete' });
    const c = createObscuringComposer({
      document: doc as never,
      window: win as never,
      isTopFrame: false,
      onError: (e) => errors.push(e),
    });
    made.push(c);
    c.start();
    win.parent.postMessage = () => {
      throw new Error('detached');
    };
    expect(() => listeners.pagehide?.[0]?.()).not.toThrow();
    expect(errors.length).toBeGreaterThan(0);
  });

  it('a restart replaces the extra listeners: exactly one pagehide and one load-post listener stay registered', () => {
    const { win, listeners } = scriptWindow();
    const doc = document.implementation.createHTMLDocument('x');
    Object.defineProperty(doc, 'readyState', { value: 'loading' });
    const c = createObscuringComposer({
      document: doc as never,
      window: win as never,
      isTopFrame: false,
    });
    made.push(c);
    c.start();
    c.start();
    expect(listeners.pagehide).toHaveLength(1);
    expect(listeners.pageshow).toHaveLength(1);
  });

  it('a frame script on a complete document adds no window load listener, and an unreadable readyState counts as complete', () => {
    const a = scriptWindow();
    const complete = document.implementation.createHTMLDocument('x');
    Object.defineProperty(complete, 'readyState', { value: 'complete' });
    const c = createObscuringComposer({
      document: complete as never,
      window: a.win as never,
      isTopFrame: false,
    });
    made.push(c);
    c.start();
    expect(a.listeners.load).toHaveLength(1); // the source's own listener only
    const b = scriptWindow();
    const broken = document.implementation.createHTMLDocument('y');
    Object.defineProperty(broken, 'readyState', {
      get() {
        throw new Error('hostile');
      },
    });
    const c2 = createObscuringComposer({
      document: broken as never,
      window: b.win as never,
      isTopFrame: false,
    });
    made.push(c2);
    c2.start();
    expect(b.listeners.load).toHaveLength(1);
    expect(b.posts[0]).toBeDefined(); // the start itself is unharmed
  });

  it('focus moving into a silent frame (a blur on the top window) is PUSHED with the focused flag, with no event on the document', async () => {
    const { el } = crossOrigin();
    (el as HTMLElement).tabIndex = 0;
    const { pushed } = compose();
    const before = pushed.length;
    (el as HTMLElement).focus();
    window.dispatchEvent(new Event('blur'));
    await new Promise((r) => setTimeout(r, 20));
    expect(pushed.length).toBeGreaterThan(before);
    expect(pushed[pushed.length - 1]).toEqual([{ type: 'text', ...rect, focused: true }]);
  });

  it('a frame that already holds the focus at launch: leaving it is pushed with the focused flag cleared (the baseline is seeded at start)', async () => {
    const { el } = crossOrigin();
    Object.defineProperty(document, 'activeElement', { value: el, configurable: true }); // focused BEFORE the composer starts
    try {
      const { pushed } = compose();
      expect(pushed[pushed.length - 1]).toEqual([{ type: 'text', ...rect, focused: true }]);
      const before = pushed.length;
      Object.defineProperty(document, 'activeElement', {
        value: document.body,
        configurable: true,
      });
      window.dispatchEvent(new Event('blur')); // only the window hears focus leaving a cross-origin frame
      await new Promise((r) => setTimeout(r, 20));
      expect(pushed.length).toBeGreaterThan(before);
      expect(pushed[pushed.length - 1]).toEqual([{ type: 'hidden', ...rect }]);
    } finally {
      delete (document as unknown as Record<string, unknown>).activeElement;
    }
  });

  it('a throwing focus read at start is reported once and leaves the baseline unknown (the first focus event after it works still pushes)', async () => {
    crossOrigin();
    const errors: unknown[] = [];
    const spy = vi.spyOn(document, 'querySelectorAll').mockImplementation(() => {
      throw new Error('patched');
    });
    const { pushed } = compose({ onError: (e: unknown) => errors.push(e) });
    spy.mockRestore(); // the page works again: the scan now answers '' (nothing focused)
    expect(errors.length).toBeGreaterThan(0);
    const before = pushed.length;
    window.dispatchEvent(new Event('blur'));
    await new Promise((r) => setTimeout(r, 20));
    expect(pushed.length).toBeGreaterThan(before); // '' is not the unknown baseline
  });

  it('focus moving between ordinary page fields (blur/focus events, no frame involved) pushes nothing; leaving the frame pushes again', async () => {
    const { el } = crossOrigin();
    (el as HTMLElement).tabIndex = 0;
    const input = document.body.appendChild(document.createElement('input'));
    const { pushed } = compose();
    (el as HTMLElement).focus();
    window.dispatchEvent(new Event('blur'));
    await new Promise((r) => setTimeout(r, 20));
    const afterFrame = pushed.length;
    expect(pushed[afterFrame - 1]).toEqual([{ type: 'text', ...rect, focused: true }]);
    window.dispatchEvent(new Event('focus')); // the same holder: nothing changed
    await new Promise((r) => setTimeout(r, 20));
    expect(pushed.length).toBe(afterFrame);
    input.focus();
    window.dispatchEvent(new Event('blur'));
    await new Promise((r) => setTimeout(r, 20));
    expect(pushed.length).toBeGreaterThan(afterFrame);
    const settle = async () => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('blur'));
      await new Promise((r) => setTimeout(r, 20));
    };
    await settle(); // the source's own listener may re-post once (its baseline was forgotten by the push above)
    const settled = pushed.length;
    await settle();
    await settle();
    expect(pushed.length).toBe(settled); // ordinary field focus: no push per event
  });

  it('listens for BOTH blur and focus on the window (focus moving into a frame fires the blur of the top window)', () => {
    crossOrigin();
    const types: string[] = [];
    const original = window.addEventListener.bind(window);
    const spy = vi.spyOn(window, 'addEventListener').mockImplementation(((
      t: string,
      ...rest: unknown[]
    ) => {
      types.push(t);
      return (original as (...a: unknown[]) => void)(t, ...rest);
    }) as never);
    compose();
    spy.mockRestore();
    expect(types).toEqual(expect.arrayContaining(['blur', 'focus']));
  });

  it('the silent-frame focus listeners are removed at stop, and a push queued before the stop is dropped', async () => {
    crossOrigin();
    const { c, pushed } = compose();
    window.dispatchEvent(new Event('focus'));
    c.stop();
    const after = pushed.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(pushed.length).toBe(after);
    window.dispatchEvent(new Event('blur'));
    await new Promise((r) => setTimeout(r, 20));
    expect(pushed.length).toBe(after);
  });

  const motion = () => {
    document.dispatchEvent(new Event('transitionrun'));
    vi.advanceTimersByTime(150);
    document.dispatchEvent(new Event('transitionend'));
    vi.advanceTimersByTime(300);
  };

  it('a layout-only move of a silent frame (a CSS motion sample, no DOM change) is re-posted by the layout check', () => {
    vi.useFakeTimers();
    try {
      const { el } = crossOrigin();
      const { pushed } = compose();
      vi.advanceTimersByTime(1000);
      const base = pushed.length;
      (el as HTMLElement).getBoundingClientRect = () =>
        ({ top: 90, left: 40, bottom: 390, right: 340 }) as DOMRect;
      motion();
      expect(pushed.length).toBeGreaterThan(base);
      expect(pushed[pushed.length - 1]).toEqual([
        { type: 'hidden', top: 90, left: 40, bottom: 390, right: 340 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('focus landing on a silent frame alone (no event on the document) is re-posted by the layout check', () => {
    vi.useFakeTimers();
    try {
      const { el } = crossOrigin();
      const { pushed } = compose();
      vi.advanceTimersByTime(1000);
      const base = pushed.length;
      Object.defineProperty(document, 'activeElement', { value: el, configurable: true });
      motion();
      delete (document as unknown as Record<string, unknown>).activeElement;
      expect(pushed.length).toBeGreaterThan(base);
      expect(pushed[pushed.length - 1]).toEqual([{ type: 'text', ...rect, focused: true }]);
    } finally {
      vi.useRealTimers();
    }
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
    expect(posts[0]).toMatchObject({
      __bugsee_secure_bubble: 1,
      areas: [],
      n: expect.any(String),
      q: expect.any(Number),
    });
  });

  it('a same-origin frame with no script is masked whole, and its loads change nothing (an attachment is no report, #893)', () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    box(frame);
    const { c } = compose();
    frame.dispatchEvent(new Event('load'));
    frame.dispatchEvent(new Event('load'));
    expect(c.snapshot()).toEqual([{ type: 'hidden', ...rect }]);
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
