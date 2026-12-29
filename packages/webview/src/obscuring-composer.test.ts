import { describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { FAIL_CLOSED_AREA, SECURE_INPUT_SELECTOR } from './obscuring-source';
import type { SecureArea } from './protocol';

const secureEl = (top: number) => ({
  getBoundingClientRect: () => ({ top, left: top + 1, bottom: top + 2, right: top + 3 }),
});
const iframeEl = (contentWindow: unknown, top: number, left: number) => ({
  contentWindow,
  getBoundingClientRect: () => ({ top, left, bottom: top + 100, right: left + 100 }),
});

const SECURE_INPUT = SECURE_INPUT_SELECTOR;
const HIDE = '.bugsee-hide';

// A fake DOM document: querySelectorAll by selector (secure selectors + 'iframe') + an event registry + body.
function fakeDoc(bySelector: Record<string, unknown[]> = {}) {
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  return {
    querySelectorAll: (sel: string) => (bySelector[sel] ?? []) as never,
    addEventListener: (type: string, l: (e: unknown) => void) => {
      (listeners.get(type) ?? listeners.set(type, new Set()).get(type))?.add(l);
    },
    removeEventListener: (type: string, l: (e: unknown) => void) => listeners.get(type)?.delete(l),
    body: {},
    fire: (type: string, e?: unknown) => {
      for (const l of [...(listeners.get(type) ?? [])]) l(e);
    },
  };
}
// A fake window: event registry (scroll/resize/orientation from the source + 'message' from the composer) +
// scroll offset + a parent.postMessage sink.
function fakeWin(scroll: { scrollX?: number; scrollY?: number } = {}) {
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const postMessage = vi.fn();
  return {
    ...scroll,
    parent: { postMessage },
    addEventListener: (type: string, l: (e: unknown) => void) => {
      (listeners.get(type) ?? listeners.set(type, new Set()).get(type))?.add(l);
    },
    removeEventListener: (type: string, l: (e: unknown) => void) => listeners.get(type)?.delete(l),
    fire: (type: string, e?: unknown) => {
      for (const l of [...(listeners.get(type) ?? [])]) l(e);
    },
    postMessage,
  };
}
const BUBBLE = (areas: SecureArea[]) => ({ __bugsee_secure_bubble: 1, areas });

describe('createObscuringComposer — top frame', () => {
  it('composes own VIEWPORT areas + the page scroll into DOCUMENT-ABSOLUTE rects, on change', () => {
    const doc = fakeDoc({ [SECURE_INPUT]: [secureEl(10)] });
    const win = fakeWin({ scrollX: 100.9, scrollY: 200.1 });
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    doc.fire('focus'); // a change recomputes + emits
    // viewport {top:10,left:11,bottom:12,right:13} + floored scroll {x:100,y:200} (x→left/right, y→top/bottom)
    expect(onCompose).toHaveBeenLastCalledWith([
      { type: 'text', top: 210, left: 111, bottom: 212, right: 113 },
    ]);
    c.stop();
  });

  it('snapshot() returns the current composed + scrolled areas (the native pull)', () => {
    const doc = fakeDoc({ [HIDE]: [secureEl(0)] });
    const win = fakeWin({ scrollX: 5, scrollY: 9 });
    const c = createObscuringComposer({ document: doc, window: win, isTopFrame: true });
    expect(c.snapshot()).toEqual([{ type: 'hidden', top: 9, left: 6, bottom: 11, right: 8 }]);
  });

  it('POSTS the initial rects on start — the push is what makes native look at all', () => {
    const doc = fakeDoc({ [HIDE]: [secureEl(0)] });
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: fakeWin(),
      isTopFrame: true,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    // Previously this asserted the opposite, and was wrong about the product: with no initial push, native
    // stood its legacy masking down and then masked NOTHING until the first mutation/scroll/focus — and a
    // static page injected after `load` never pushed at all.
    //
    // That still holds under the current Android receiver, by a different route. It no longer masks from
    // the pushed payload (discards it) — it re-pulls `__bugsee_bridge.snapshot()` on receipt. So the
    // push is the trigger rather than the data, and no initial push is still no initial mask.
    expect(onCompose).toHaveBeenCalledTimes(1);
    expect(onCompose.mock.calls[0]?.[0]).toHaveLength(1);
    c.stop();
  });

  it('fails CLOSED when composing a child frame throws — never posts an empty set', () => {
    // compose() reads every child iframe's LIVE rect on each emit, so a detached or hostile iframe throws
    // here — below the source's own guard. Posting [] clears the mask on a receiver that masks from the
    // payload, and on a current one wastes the only signal that would have re-pulled the real rects.
    const childWin: { parent?: unknown } = {};
    let broken = false;
    const iframe = {
      contentWindow: childWin,
      getBoundingClientRect: () => {
        if (broken) throw new Error('iframe detached mid-compose');
        return { top: 30, left: 40, bottom: 31, right: 41 };
      },
    };
    const doc = fakeDoc({ iframe: [iframe] });
    const win = fakeWin({ scrollX: 0, scrollY: 0 });
    childWin.parent = win;
    const onCompose = vi.fn();
    const onError = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose,
      onError,
      mutationObserver: undefined,
    });
    c.start();
    win.fire('message', {
      data: BUBBLE([{ type: 'text', top: 5, left: 6, bottom: 7, right: 8 }]),
      source: childWin,
    });
    broken = true;
    c.refresh();
    expect(onCompose).toHaveBeenLastCalledWith([FAIL_CLOSED_AREA]);
    expect(onError).toHaveBeenCalled();
    c.stop();
  });

  it('accepts BOTH secure-area types from a child frame, not just text', () => {
    // `hidden` is the type a `.bugsee-hide` element produces — content the user explicitly marked
    // secret. Every existing child-frame test bubbled only `text` areas, so narrowing the accepted set
    // to exclude `hidden` changed nothing any test could see: a `.bugsee-hide` element inside an iframe
    // would have stopped being masked, silently, which is the worst way for masking to fail.
    const childWin: { parent?: unknown } = {};
    const iframe = iframeEl(childWin, 10, 20);
    const doc = fakeDoc({ iframe: [iframe] });
    const win = fakeWin({ scrollX: 0, scrollY: 0 });
    childWin.parent = win;
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    win.fire('message', {
      data: BUBBLE([
        { type: 'text', top: 1, left: 1, bottom: 2, right: 2 },
        { type: 'hidden', top: 3, left: 3, bottom: 4, right: 4 },
      ]),
      source: childWin,
    });

    const emitted = onCompose.mock.calls.at(-1)?.[0] as SecureArea[];
    expect(emitted.map((a) => a.type).sort()).toEqual(['hidden', 'text']);
    // And each is re-mapped by the iframe's offset, so the mask lands where the field actually is.
    expect(emitted).toContainEqual({ type: 'hidden', top: 13, left: 23, bottom: 14, right: 24 });
    c.stop();
  });

  it('includes a child frame: a bubble from a child iframe is re-mapped by the iframe offset', () => {
    const childWin: { parent?: unknown } = {};
    const iframe = iframeEl(childWin, 30, 40); // the <iframe> element sits at (left:40, top:30) in this frame
    const doc = fakeDoc({ iframe: [iframe] }); // no own secure areas; one iframe
    const win = fakeWin({ scrollX: 1, scrollY: 2 });
    childWin.parent = win;
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    // the child bubbles a viewport rect {top:5,left:6,...}; parent adds iframe offset (40,30) then scroll (1,2)
    win.fire('message', {
      data: BUBBLE([{ type: 'text', top: 5, left: 6, bottom: 7, right: 8 }]),
      source: childWin,
    });
    expect(onCompose).toHaveBeenLastCalledWith([
      { type: 'text', top: 5 + 30 + 2, left: 6 + 40 + 1, bottom: 7 + 30 + 2, right: 8 + 40 + 1 },
    ]);
    c.stop();
  });

  it('re-maps child rects with the iframe FRESH offset when this frame scrolls (no stale offset)', () => {
    const childWin: { parent?: unknown } = {};
    let iframeTop = 30;
    const iframe = {
      contentWindow: childWin,
      getBoundingClientRect: () => ({
        top: iframeTop,
        left: 0,
        bottom: iframeTop + 100,
        right: 100,
      }),
    };
    const doc = fakeDoc({ iframe: [iframe] });
    const win = fakeWin({ scrollX: 0, scrollY: 0 });
    childWin.parent = win;
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    win.fire('message', {
      data: BUBBLE([{ type: 'text', top: 0, left: 0, bottom: 1, right: 1 }]),
      source: childWin,
    });
    expect(onCompose).toHaveBeenLastCalledWith([
      { type: 'text', top: 30, left: 0, bottom: 31, right: 1 },
    ]);
    iframeTop = 50; // the iframe moved (this frame scrolled / layout changed)
    doc.fire('focus'); // a recompute must re-read the iframe's CURRENT rect
    expect(onCompose).toHaveBeenLastCalledWith([
      { type: 'text', top: 50, left: 0, bottom: 51, right: 1 },
    ]);
    c.stop();
  });

  it('drops a child whose iframe was removed (stale-frame GC on compose)', () => {
    const childWin: { parent?: unknown; closed?: boolean } = {};
    const iframe = iframeEl(childWin, 0, 0);
    const present: { iframe: unknown[] } = { iframe: [iframe] };
    const doc = {
      querySelectorAll: (sel: string) =>
        ((present as Record<string, unknown[]>)[sel] ?? []) as never,
      addEventListener: () => {},
      removeEventListener: () => {},
      body: {},
    };
    const win = fakeWin();
    childWin.parent = win;
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    win.fire('message', {
      data: BUBBLE([{ type: 'text', top: 1, left: 1, bottom: 2, right: 2 }]),
      source: childWin,
    });
    expect(onCompose).toHaveBeenLastCalledWith([
      { type: 'text', top: 1, left: 1, bottom: 2, right: 2 },
    ]);
    present.iframe = []; // the iframe was removed from the DOM
    childWin.closed = true; // a removed iframe's window is closed (otherwise it is an unplaced direct child: masked whole)
    c.refresh();
    expect(onCompose).toHaveBeenLastCalledWith([]); // the stale child is gone
    c.stop();
  });

  it('ignores a message from a window that is NOT a child iframe (security)', () => {
    const doc = fakeDoc({ iframe: [iframeEl({}, 0, 0)] }); // one known child (a DIFFERENT window)
    const win = fakeWin();
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    win.fire('message', {
      data: BUBBLE([{ type: 'text', top: 1, left: 1, bottom: 2, right: 2 }]),
      source: {}, // a foreign window, not the known iframe's contentWindow
    });
    expect(onCompose).toHaveBeenCalledTimes(1); // only start()'s initial push — the foreign bubble was ignored
    c.stop();
  });

  it('ignores a non-bubble message (no marker / wrong shape)', () => {
    const childWin: { parent?: unknown } = {};
    const doc = fakeDoc({ iframe: [iframeEl(childWin, 0, 0)] });
    const win = fakeWin();
    childWin.parent = win;
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    win.fire('message', { data: 'hello', source: childWin });
    win.fire('message', { data: { foo: 1 }, source: childWin });
    win.fire('message', { data: { __bugsee_secure_bubble: 99, areas: [] }, source: childWin }); // wrong version
    win.fire('message', { data: null, source: childWin });
    expect(onCompose).toHaveBeenCalledTimes(1); // only start()'s initial push
    c.stop();
  });

  it('sanitizes a received bubble — drops malformed / non-finite rects (robustness/security)', () => {
    const childWin: { parent?: unknown } = {};
    const doc = fakeDoc({ iframe: [iframeEl(childWin, 0, 0)] });
    const win = fakeWin();
    childWin.parent = win;
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    win.fire('message', {
      data: {
        __bugsee_secure_bubble: 1,
        areas: [
          { type: 'text', top: 1, left: 2, bottom: 3, right: 4 }, // valid → kept
          { type: 'text', top: 'evil', left: 0, bottom: 0, right: 0 }, // non-numeric → dropped
          { type: 'hidden', top: Number.NaN, left: 0, bottom: 0, right: 0 }, // NaN → dropped
          { type: 'hidden', top: Number.POSITIVE_INFINITY, left: 0, bottom: 0, right: 0 }, // Infinity → dropped
          { type: 'bad', top: 0, left: 0, bottom: 0, right: 0 }, // bad type → dropped
          { top: 0, left: 0, bottom: 0, right: 0 }, // no type → dropped
        ],
      },
      source: childWin,
    });
    expect(onCompose).toHaveBeenLastCalledWith([
      { type: 'text', top: 1, left: 2, bottom: 3, right: 4 },
    ]);
    c.stop();
  });

  it('rounds the iframe offset OUTWARD (a sub-pixel iframe position)', () => {
    const childWin: { parent?: unknown } = {};
    const iframe = {
      contentWindow: childWin,
      getBoundingClientRect: () => ({ top: 30.9, left: 40.9, bottom: 130, right: 140 }),
    };
    const doc = fakeDoc({ iframe: [iframe] });
    const win = fakeWin({ scrollX: 0, scrollY: 0 });
    childWin.parent = win;
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    win.fire('message', {
      data: BUBBLE([{ type: 'text', top: 0, left: 0, bottom: 1, right: 1 }]),
      source: childWin,
    });
    // 30.9/40.9 + the child's 0..1 → top/left FLOOR (30/40), bottom/right CEIL (32/42): the mask only ever grows (#783)
    expect(onCompose).toHaveBeenLastCalledWith([
      { type: 'text', top: 30, left: 40, bottom: 32, right: 42 },
    ]);
    c.stop();
  });
});

describe('createObscuringComposer — fail-closed', () => {
  /**
   * The composer's own fallback, distinct from the collector's underneath it. Composition does more than
   * query the DOM — it reads page scroll to convert viewport rects to document-absolute ones — and that
   * read can throw on an exotic or torn-down window. When it does, the frame must be reported as fully
   * covered rather than as having no secure areas at all.
   *
   * Mutation testing found this uncovered: replacing `[FAIL_CLOSED_AREA]` with `[]` here changed nothing
   * any test could see, because every case that reached fail-closed did so through the COLLECTOR, whose
   * own fallback then supplied the area.
   */
  /**
   * Composition throws where it reaches back into the DOM: resolving each registered child frame to its
   * `<iframe>` so the child's rects can be re-mapped by the iframe's current offset. A document whose
   * `iframe` query throws is the reachable shape (a torn-down or exotic document), and it only bites once
   * a child has actually bubbled — which is exactly the sub-frame masking case.
   */
  const setupThrowingCompose = () => {
    const win = fakeWin();
    const childWin: { parent?: unknown; name?: string } = { name: 'child' };
    childWin.parent = win;
    // Throwing from the very start is not the case under test (the child would register, and compose would fail closed
    // at once). The failure being exercised is composition breaking LATER — the document changing under
    // a child that is already known — so the query starts healthy and is broken afterwards.
    let broken = false;
    const doc = {
      ...fakeDoc(),
      querySelectorAll: (sel: string) => {
        if (sel === 'iframe') {
          if (broken) {
            throw new Error('iframe query exploded');
          }
          return [iframeEl(childWin, 5, 5)] as never;
        }
        return (sel === SECURE_INPUT ? [secureEl(10)] : []) as never;
      },
    };
    const composed: SecureArea[][] = [];
    const errors: unknown[] = [];
    const composer = createObscuringComposer({
      document: doc as never,
      window: win as never,
      isTopFrame: true,
      onCompose: (areas) => composed.push([...areas]),
      onError: (e) => errors.push(e),
    });
    composer.start();
    win.fire('message', {
      data: BUBBLE([{ type: 'text', top: 1, left: 1, bottom: 2, right: 2 }]),
      source: childWin,
    });
    broken = true;
    return { composer, composed, errors };
  };

  it('snapshots the whole frame when composition itself throws', () => {
    const { composer, errors } = setupThrowingCompose();
    expect(composer.snapshot()).toEqual([FAIL_CLOSED_AREA]);
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('createObscuringComposer — child frame (bubbles to parent)', () => {
  it('bubbles its composed VIEWPORT areas to window.parent on start AND on change (no native post)', () => {
    const doc = fakeDoc({ [SECURE_INPUT]: [secureEl(10)] });
    const win = fakeWin({ scrollX: 100, scrollY: 200 }); // child scroll is NOT applied (only the top adds scroll)
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: false,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    // initial bubble on start (so static child content reaches the parent)
    expect(win.postMessage).toHaveBeenCalledWith(
      {
        __bugsee_secure_bubble: 1,
        n: expect.any(String),
        q: expect.any(Number),
        areas: [{ type: 'text', top: 10, left: 11, bottom: 12, right: 13 }],
      },
      '*',
    );
    expect(onCompose).not.toHaveBeenCalled(); // a child NEVER posts to native
    win.postMessage.mockClear();
    doc.fire('focus');
    expect(win.postMessage).toHaveBeenCalledTimes(1); // re-bubbles on change
    c.stop();
  });

  it('a child with no parent does not throw (defensive)', () => {
    const doc = fakeDoc({ [HIDE]: [secureEl(0)] });
    const win = { ...fakeWin(), parent: undefined };
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: false,
      mutationObserver: undefined,
    });
    expect(() => c.start()).not.toThrow();
    c.stop();
  });

  it('snapshot() of a child returns composed VIEWPORT areas (no scroll, no document-absolute mapping)', () => {
    const doc = fakeDoc({ [HIDE]: [secureEl(7)] });
    const c = createObscuringComposer({
      document: doc,
      window: fakeWin({ scrollX: 100, scrollY: 200 }), // child scroll must NOT be applied
      isTopFrame: false,
    });
    expect(c.snapshot()).toEqual([{ type: 'hidden', top: 7, left: 8, bottom: 9, right: 10 }]);
  });
});

describe('createObscuringComposer — MutationObserver', () => {
  it('forwards an injected MutationObserver to the source (a DOM mutation drives a compose)', () => {
    const doc = fakeDoc({ [HIDE]: [secureEl(0)] });
    let mutate: () => void = () => {};
    class MO {
      constructor(cb: () => void) {
        mutate = cb;
      }
      observe() {}
      disconnect() {}
    }
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: fakeWin(),
      isTopFrame: true,
      onCompose,
      mutationObserver: MO as never,
    });
    c.start();
    mutate(); // a DOM mutation observed via the injected observer
    expect(onCompose).toHaveBeenLastCalledWith([
      { type: 'hidden', top: 0, left: 1, bottom: 2, right: 3 },
    ]);
    c.stop();
  });
});

describe('createObscuringComposer — no window (document-only)', () => {
  it('works without a window: focus drives compose with scroll 0; no message listener attached', () => {
    const doc = fakeDoc({ [HIDE]: [secureEl(3)] });
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      isTopFrame: true,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    expect(c.snapshot()).toEqual([{ type: 'hidden', top: 3, left: 4, bottom: 5, right: 6 }]); // scroll 0
    doc.fire('focus');
    expect(onCompose).toHaveBeenLastCalledWith([
      { type: 'hidden', top: 3, left: 4, bottom: 5, right: 6 },
    ]);
    c.stop();
  });
});

describe('createObscuringComposer — lifecycle', () => {
  it('refresh() re-emits the current composed set (the snapshot control command)', () => {
    const doc = fakeDoc({ [HIDE]: [secureEl(0)] });
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: fakeWin(),
      isTopFrame: true,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    c.refresh();
    expect(onCompose).toHaveBeenLastCalledWith([
      { type: 'hidden', top: 0, left: 1, bottom: 2, right: 3 },
    ]);
    c.stop();
  });

  it('a native snapshot push is the new baseline: layout reverting to the old set then a mutation still posts it', () => {
    const sets: Record<string, unknown[]> = { [HIDE]: [secureEl(0)] };
    const doc = fakeDoc(sets);
    const cbs: Array<() => void> = [];
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: fakeWin(),
      isTopFrame: true,
      onCompose,
      mutationObserver: class {
        constructor(cb: () => void) {
          cbs.push(cb);
        }
        observe(): void {}
        disconnect(): void {}
      } as never,
    });
    c.start();
    cbs[0]?.(); // posts set X (the change gate's baseline)
    sets[HIDE] = [secureEl(50)];
    c.refresh(); // the native push posts set Z without the gate seeing it
    sets[HIDE] = [secureEl(0)]; // layout reverts to X
    onCompose.mockClear();
    cbs[0]?.();
    expect(onCompose).toHaveBeenLastCalledWith([
      { type: 'hidden', top: 0, left: 1, bottom: 2, right: 3 },
    ]);
    c.stop();
  });

  it('stop() detaches the message listener + the source (no emits after stop)', () => {
    const childWin: { parent?: unknown } = {};
    const doc = fakeDoc({ iframe: [iframeEl(childWin, 0, 0)] });
    const win = fakeWin();
    childWin.parent = win;
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    c.stop();
    win.fire('message', {
      data: BUBBLE([{ type: 'text', top: 1, left: 1, bottom: 2, right: 2 }]),
      source: childWin,
    });
    doc.fire('focus');
    expect(onCompose).toHaveBeenCalledTimes(1); // only start()'s initial push
  });
});

// #744: a stop() whose listener cleanup throws (a page-patched `removeEventListener`) must still end all publishing.
describe('createObscuringComposer — stop() that fails to detach still stops publishing', () => {
  const secureArea = { type: 'text', top: 1, left: 1, bottom: 2, right: 2 } as const;
  const throwingWindow = () => {
    const win = fakeWin();
    const real = win.removeEventListener;
    let broken = false;
    win.removeEventListener = (t: string, l: (e: unknown) => void) => {
      if (broken) throw new Error('page-patched removeEventListener');
      real(t, l);
    };
    return { win, breakRemoval: () => (broken = true) };
  };

  it.each([
    ['a bubble from a child frame (top)', true],
    ['a bubble from a child frame (child)', false],
  ])('%s is not published after stop() when the message listener cannot be removed', (_name, isTopFrame) => {
    const childWin: { parent?: unknown } = {};
    const doc = fakeDoc({ iframe: [iframeEl(childWin, 0, 0)] });
    const { win, breakRemoval } = throwingWindow();
    childWin.parent = win;
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    // areas published: a stopping sub-frame's farewell carries none
    const posted = (mock: { calls: unknown[][] }): number =>
      mock.calls.filter(([data]) => !('__bugsee_secure_bubble_bye' in (data as object))).length;
    const published = (): number =>
      (isTopFrame ? onCompose.mock.calls.length : posted(win.postMessage.mock)) +
      posted(win.parent.postMessage.mock);
    const before = published();
    breakRemoval();
    expect(() => c.stop()).not.toThrow(); // stop() itself must not leak the page's failure
    win.fire('message', { data: BUBBLE([secureArea]), source: childWin });
    expect(published()).toBe(before);
  });

  // Only the composer's own `message` listener removal fails here (the source's listeners detach fine), so what onError gets IS the composer's report.
  const messageOnlyThrowingWindow = () => {
    const win = fakeWin();
    const real = win.removeEventListener;
    let broken = false;
    win.removeEventListener = (t: string, l: (e: unknown) => void) => {
      if (broken && t === 'message') throw new Error('message listener is stuck');
      real(t, l);
    };
    return { win, breakRemoval: () => (broken = true) };
  };

  it('reports the failed message-listener removal through onError, once, and stop() does not throw', () => {
    const { win, breakRemoval } = messageOnlyThrowingWindow();
    const onError = vi.fn();
    const c = createObscuringComposer({
      document: fakeDoc(),
      window: win,
      isTopFrame: true,
      onCompose: vi.fn(),
      onError,
      mutationObserver: undefined,
    });
    c.start();
    breakRemoval();
    expect(() => c.stop()).not.toThrow();
    expect(onError.mock.calls.map((x) => (x[0] as Error).message)).toEqual([
      'message listener is stuck',
    ]);
  });

  it('still detaches the source (its document listeners) when the message listener cannot be removed', () => {
    const added: string[] = [];
    const removed: string[] = [];
    const doc = fakeDoc();
    const addDoc = doc.addEventListener;
    const removeDoc = doc.removeEventListener;
    doc.addEventListener = (t: string, l: (e: unknown) => void) => {
      added.push(t);
      addDoc(t, l);
    };
    doc.removeEventListener = (t: string, l: (e: unknown) => void) => {
      removed.push(t);
      return removeDoc(t, l);
    };
    const { win, breakRemoval } = messageOnlyThrowingWindow();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose: vi.fn(),
      onError: vi.fn(),
      mutationObserver: undefined,
    });
    c.start();
    expect(added.length).toBeGreaterThan(0);
    breakRemoval();
    c.stop();
    expect(removed.sort()).toEqual(expect.arrayContaining([...new Set(added)].sort()));
  });

  it('is stopped from the first moment: an onError that re-enters refresh() during stop() publishes nothing', () => {
    const { win, breakRemoval } = messageOnlyThrowingWindow();
    const onCompose = vi.fn();
    let composer: ReturnType<typeof createObscuringComposer> | undefined;
    const onError = vi.fn(() => composer?.refresh());
    composer = createObscuringComposer({
      document: fakeDoc({ [SECURE_INPUT]: [secureEl(10)] }),
      window: win,
      isTopFrame: true,
      onCompose,
      onError,
      mutationObserver: undefined,
    });
    composer.start();
    const before = onCompose.mock.calls.length;
    breakRemoval();
    composer.stop();
    expect(onError).toHaveBeenCalled();
    expect(onCompose).toHaveBeenCalledTimes(before);
  });

  it('a child bubble after a failed stop() does no work: no iframe lookup, nothing retained', () => {
    const childWin: { parent?: unknown } = {};
    const doc = fakeDoc({ iframe: [iframeEl(childWin, 0, 0)] });
    const query = vi.spyOn(doc, 'querySelectorAll');
    const { win, breakRemoval } = messageOnlyThrowingWindow();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose: vi.fn(),
      onError: vi.fn(),
      mutationObserver: undefined,
    });
    childWin.parent = win; // a real direct child: only the stopped guard can turn it away
    c.start();
    breakRemoval();
    c.stop();
    query.mockClear();
    win.fire('message', { data: BUBBLE([secureArea]), source: childWin });
    expect(query).not.toHaveBeenCalled();
    expect(c.snapshot()).toEqual([]); // nothing retained: a stored child would be placed here
  });

  it('own-area changes and refresh() publish nothing after stop(), listeners attached or not', () => {
    const doc = fakeDoc({ [SECURE_INPUT]: [secureEl(10)] });
    const { win, breakRemoval } = throwingWindow();
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose,
      mutationObserver: undefined,
    });
    c.start();
    const before = onCompose.mock.calls.length;
    breakRemoval();
    c.stop();
    c.refresh();
    doc.fire('focus');
    win.fire('scroll');
    expect(onCompose).toHaveBeenCalledTimes(before);
  });
});

describe('createObscuringComposer — the secure-field focus flag', () => {
  const focusedEl = (top: number) => ({
    ...secureEl(top),
    localName: 'input',
  });

  it('survives the page-scroll offset into the document-absolute rects', () => {
    const el = focusedEl(10);
    const doc = { ...fakeDoc({ [SECURE_INPUT]: [el] }), activeElement: el };
    const c = createObscuringComposer({
      document: doc,
      window: fakeWin({ scrollY: 100 }),
      isTopFrame: true,
    });
    expect(c.snapshot()).toEqual([
      { type: 'text', top: 110, left: 11, bottom: 112, right: 13, focused: true },
    ]);
  });

  it('is carried by a child bubble and re-mapped by the iframe offset, still focused', () => {
    const childWin: { parent?: unknown } = {};
    const doc = fakeDoc({ iframe: [iframeEl(childWin, 50, 20)] });
    const win = fakeWin();
    childWin.parent = win;
    const onCompose = vi.fn();
    const c = createObscuringComposer({ document: doc, window: win, isTopFrame: true, onCompose });
    c.start();
    win.fire('message', {
      source: childWin,
      data: BUBBLE([{ type: 'text', top: 1, left: 2, bottom: 3, right: 4, focused: true }]),
    });
    expect(onCompose).toHaveBeenLastCalledWith([
      { type: 'text', top: 51, left: 22, bottom: 53, right: 24, focused: true },
    ]);
    c.stop();
  });

  it.each([
    ['the string "true"', { type: 'text', focused: 'true' }],
    ['1', { type: 'text', focused: 1 }],
    ['false', { type: 'text', focused: false }],
    ['a hidden area', { type: 'hidden', focused: true }],
  ])('drops a forged flag from a bubble: %s', (_n, extra) => {
    const childWin: { parent?: unknown } = {};
    const doc = fakeDoc({ iframe: [iframeEl(childWin, 0, 0)] });
    const win = fakeWin();
    childWin.parent = win;
    const onCompose = vi.fn();
    const c = createObscuringComposer({ document: doc, window: win, isTopFrame: true, onCompose });
    c.start();
    win.fire('message', {
      source: childWin,
      data: BUBBLE([{ top: 1, left: 2, bottom: 3, right: 4, ...extra } as never]),
    });
    const last = onCompose.mock.calls.at(-1)?.[0] as SecureArea[];
    expect(last).toHaveLength(1);
    expect(last[0]).not.toHaveProperty('focused');
    c.stop();
  });

  it('a child frame bubbles its own focused field to the parent', () => {
    const el = focusedEl(1);
    const doc = { ...fakeDoc({ [SECURE_INPUT]: [el] }), activeElement: el };
    const win = fakeWin();
    const c = createObscuringComposer({ document: doc, window: win, isTopFrame: false });
    c.start();
    expect(win.postMessage).toHaveBeenLastCalledWith(
      {
        __bugsee_secure_bubble: 1,
        n: expect.any(String),
        q: expect.any(Number),
        areas: [{ type: 'text', top: 1, left: 2, bottom: 3, right: 4, focused: true }],
      },
      '*',
    );
    c.stop();
  });
});

describe('createObscuringComposer — the change gate sees sub-frame movement', () => {
  it('a layout-only move of a child iframe is posted although this frame own rects did not change', () => {
    vi.useFakeTimers();
    try {
      const childWin: { parent?: unknown } = {};
      let top = 50;
      const iframe = {
        contentWindow: childWin,
        getBoundingClientRect: () => ({ top, left: 0, bottom: top + 100, right: 100 }),
      };
      const doc = fakeDoc({ iframe: [iframe] });
      const win = fakeWin();
      childWin.parent = win;
      const onCompose = vi.fn();
      let resize: () => void = () => undefined;
      const c = createObscuringComposer({
        document: doc,
        window: win,
        isTopFrame: true,
        onCompose,
        resizeObserver: class {
          constructor(cb: () => void) {
            resize = cb;
          }
          observe(): void {}
          disconnect(): void {}
        } as never,
      });
      c.start();
      win.fire('message', {
        source: childWin,
        data: BUBBLE([{ type: 'text', top: 1, left: 2, bottom: 3, right: 4 }]),
      });
      resize();
      vi.advanceTimersByTime(100); // baseline
      onCompose.mockClear();
      resize();
      vi.advanceTimersByTime(100);
      expect(onCompose).not.toHaveBeenCalled(); // nothing moved
      top = 80; // a banner above the iframe grew
      resize();
      vi.advanceTimersByTime(100);
      expect(onCompose).toHaveBeenCalledTimes(1);
      expect(onCompose.mock.calls[0]?.[0]).toEqual([
        { type: 'text', top: 81, left: 2, bottom: 83, right: 4 },
      ]);
      c.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createObscuringComposer — a child bubble resets the change-gate baseline', () => {
  it('after a bubble posts, the next freshness check posts again even if nothing moved since the last one', () => {
    vi.useFakeTimers();
    try {
      const childWin: { parent?: unknown } = {};
      const iframe = {
        contentWindow: childWin,
        getBoundingClientRect: () => ({ top: 50, left: 0, bottom: 150, right: 100 }),
      };
      const doc = fakeDoc({ iframe: [iframe] });
      const win = fakeWin();
      childWin.parent = win;
      const onCompose = vi.fn();
      let resize: () => void = () => undefined;
      const c = createObscuringComposer({
        document: doc,
        window: win,
        isTopFrame: true,
        onCompose,
        resizeObserver: class {
          constructor(cb: () => void) {
            resize = cb;
          }
          observe(): void {}
          disconnect(): void {}
        } as never,
      });
      c.start();
      const bubble = () =>
        win.fire('message', {
          source: childWin,
          data: BUBBLE([{ type: 'text', top: 1, left: 2, bottom: 3, right: 4 }]),
        });
      bubble();
      resize();
      vi.advanceTimersByTime(100); // the gate's baseline now includes the child
      resize();
      vi.advanceTimersByTime(100);
      onCompose.mockClear();
      resize();
      vi.advanceTimersByTime(100);
      expect(onCompose).not.toHaveBeenCalled(); // nothing moved: gated
      bubble();
      expect(onCompose).toHaveBeenCalledTimes(1); // the bubble's own post
      onCompose.mockClear();
      resize();
      vi.advanceTimersByTime(100);
      expect(onCompose).toHaveBeenCalledTimes(1); // the bubble made the old baseline stale
      c.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
