import { describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { FAIL_CLOSED_AREA } from './obscuring-source';
import type { SecureArea } from './protocol';

// #768: a bubble must be placed through EVERY frame element a page can hold — `<iframe>` AND `<frame>`, in the
// document AND in every shadow root (open, closed, nested) — and a bubble from a direct child frame that still
// cannot be placed must fail CLOSED (mask this frame whole), never be dropped.

type FakeFrame = {
  tag: string;
  contentWindow: unknown;
  getBoundingClientRect: () => { top: number; left: number; bottom: number; right: number };
};
const frameEl = (tag: string, win: unknown, top: number, left: number): FakeFrame => ({
  tag,
  contentWindow: win,
  getBoundingClientRect: () => ({ top, left, bottom: top + 100, right: left + 100 }),
});
/** A query root answering by TAG, whatever list a selector names: so the test does not pin the selector's spelling. */
const root = (els: FakeFrame[]) => ({
  querySelectorAll: (sel: string) => {
    const tags = sel.split(',').map((t) => t.trim());
    return els.filter((e) => tags.includes(e.tag)) as never;
  },
});
const fakeShadow = (roots: unknown[]) =>
  ({
    roots: () => roots,
    all: () => roots,
    subscribe: () => () => undefined,
    discover: () => undefined,
    ensure: () => undefined,
  }) as never;

function setup(opts: { doc?: FakeFrame[]; roots?: FakeFrame[][]; isTopFrame?: boolean }) {
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const win: Record<string, unknown> = {
    parent: { postMessage: vi.fn() },
    addEventListener: (t: string, l: (e: unknown) => void) => {
      (listeners.get(t) ?? listeners.set(t, new Set()).get(t))?.add(l);
    },
    removeEventListener: (t: string, l: (e: unknown) => void) => listeners.get(t)?.delete(l),
  };
  // A real frame element's `contentWindow` is a direct child of the window that holds it: model that here
  for (const el of [...(opts.doc ?? []), ...(opts.roots ?? []).flat()]) {
    const child = el.contentWindow as { parent?: unknown } | null;
    if (child != null && typeof child === 'object' && child.parent === undefined)
      child.parent = win;
  }
  const onCompose = vi.fn();
  const c = createObscuringComposer({
    document: {
      ...root(opts.doc ?? []),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      body: {},
    } as never,
    window: win as never,
    isTopFrame: opts.isTopFrame ?? true,
    onCompose,
    shadow: fakeShadow((opts.roots ?? []).map(root)),
  });
  c.start();
  const send = (source: unknown, areas: SecureArea[]) => {
    for (const l of [...(listeners.get('message') ?? [])]) {
      l({ data: { __bugsee_secure_bubble: 1, areas }, source });
    }
  };
  return { c, send, win, onCompose };
}
const A: SecureArea = { type: 'text', top: 5, left: 6, bottom: 7, right: 8 };
const placed = (top: number, left: number) => ({
  type: 'text',
  top: 5 + top,
  left: 6 + left,
  bottom: 7 + top,
  right: 8 + left,
});

describe('placing a child bubble', () => {
  it('through a <frame> element (a frameset page)', () => {
    const child = {};
    const { c, send } = setup({ doc: [frameEl('frame', child, 30, 40)] });
    send(child, [A]);
    expect(c.snapshot()).toEqual([placed(30, 40)]);
  });

  it('through an <iframe> in a shadow root, open or closed alike (the tracker lists both)', () => {
    const child = {};
    const { c, send } = setup({ roots: [[frameEl('iframe', child, 10, 20)]] });
    send(child, [A]);
    expect(c.snapshot()).toEqual([placed(10, 20)]);
  });

  it('through a <frame> in a NESTED shadow root (the tracker lists nested roots too)', () => {
    const child = {};
    const { c, send } = setup({ roots: [[], [frameEl('frame', child, 1, 2)]] });
    send(child, [A]);
    expect(c.snapshot()).toEqual([placed(1, 2)]);
  });

  it('documents, shadow roots and both tags together, each child at its own offset', () => {
    const a = {};
    const b = {};
    const d = {};
    const { c, send } = setup({
      doc: [frameEl('iframe', a, 1, 1), frameEl('frame', b, 2, 2)],
      roots: [[frameEl('iframe', d, 3, 3)]],
    });
    send(a, [A]);
    send(b, [A]);
    send(d, [A]);
    expect(c.snapshot()).toEqual([placed(1, 1), placed(2, 2), placed(3, 3)]);
  });

  it('re-reads the shadow-root frame offset fresh', () => {
    const child = {};
    let top = 10;
    const el: FakeFrame = {
      tag: 'iframe',
      contentWindow: child,
      getBoundingClientRect: () => ({ top, left: 0, bottom: top + 100, right: 100 }),
    };
    const { c, send } = setup({ roots: [[el]] });
    send(child, [A]);
    top = 50;
    expect(c.snapshot()).toEqual([placed(50, 0)]);
  });

  it('still ignores a message from a window that is no child of this frame (security)', () => {
    const { c, send } = setup({ doc: [frameEl('iframe', {}, 0, 0)] });
    send({ parent: {} }, [A]); // a foreign window: its parent is not this window
    send({}, [A]);
    send(null, [A]);
    expect(c.snapshot()).toEqual([]);
  });
});

describe('a direct child that cannot be placed fails CLOSED', () => {
  it('masks this frame whole instead of dropping the bubble, then resolves when the frame appears', () => {
    const els: FakeFrame[] = [];
    const { c, send, win, onCompose } = setup({ doc: els });
    const child: { parent: unknown; closed?: boolean } = { parent: win };
    send(child, [A]);
    expect(onCompose).toHaveBeenLastCalledWith([FAIL_CLOSED_AREA]);
    expect(c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
    els.push(frameEl('frame', child, 30, 40)); // the frame element shows up (a late-inserted <frame>)
    expect(c.snapshot()).toEqual([placed(30, 40)]);
    // once placed it is an ordinary child; a removed frame's window closes, and it is GC'd with it
    els.length = 0;
    expect(c.snapshot()).toEqual([FAIL_CLOSED_AREA]); // still open: not dropped
    (child as { closed?: boolean }).closed = true;
    expect(c.snapshot()).toEqual([]);
  });

  it('keeps masking whole while the child stays unplaceable, alongside the placeable ones', () => {
    const ok = {};
    const { c, send, win } = setup({ doc: [frameEl('iframe', ok, 10, 20)] });
    send(ok, [A]);
    send({ parent: win }, [A]);
    expect(c.snapshot()).toEqual([placed(10, 20), FAIL_CLOSED_AREA]);
  });

  it('drops an unplaceable child whose window has closed (a removed frame), so it cannot mask forever', () => {
    const { c, send, win } = setup({});
    const child = { parent: win, closed: false };
    send(child, [A]);
    expect(c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
    child.closed = true;
    expect(c.snapshot()).toEqual([]);
  });

  it('a grandchild bubble (its parent is another frame) is not this frame to mask', () => {
    const { c, send } = setup({});
    send({ parent: {} }, [A]);
    expect(c.snapshot()).toEqual([]);
  });

  it('a CHILD frame bubbles the whole-frame rect up for an unplaceable direct child', () => {
    const { send, win } = setup({ isTopFrame: false });
    send({ parent: win }, [A]);
    const sent = (
      win.parent as { postMessage: ReturnType<typeof vi.fn> }
    ).postMessage.mock.calls.at(-1)?.[0] as {
      areas: unknown[];
    };
    expect(sent.areas).toEqual([FAIL_CLOSED_AREA]);
  });

  it('the layout gate tells apart WHICH child is placed (a swap keeps the numbers but not the areas)', () => {
    const els: FakeFrame[] = [];
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    const win: Record<string, unknown> = {
      parent: { postMessage: vi.fn() },
      addEventListener: (t: string, l: (e: unknown) => void) => {
        (listeners.get(t) ?? listeners.set(t, new Set()).get(t))?.add(l);
      },
      removeEventListener: () => undefined,
    };
    let mutate: () => void = () => undefined;
    class MO {
      constructor(cb: () => void) {
        mutate = cb;
      }
      observe = vi.fn();
      disconnect = vi.fn();
    }
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: {
        ...root(els),
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        body: {},
      } as never,
      window: win as never,
      isTopFrame: true,
      onCompose,
      mutationObserver: MO as never,
      shadow: fakeShadow([]),
    });
    c.start();
    const a = { parent: win };
    const b = { parent: win };
    const send = (source: unknown, areas: SecureArea[]) => {
      for (const l of [...(listeners.get('message') ?? [])]) {
        l({ data: { __bugsee_secure_bubble: 1, areas }, source });
      }
    };
    const X: SecureArea = { type: 'text', top: 1, left: 1, bottom: 2, right: 2 };
    const Y: SecureArea = { type: 'text', top: 9, left: 9, bottom: 10, right: 10 };
    send(a, [X]);
    send(b, [Y]);
    els.push(frameEl('iframe', a, 7, 7)); // a placed, b not
    mutate(); // baseline
    onCompose.mockClear();
    els.length = 0;
    els.push(frameEl('iframe', b, 7, 7)); // now b placed, a not: the same numbers "7,7", different areas
    mutate();
    expect(onCompose).toHaveBeenCalledTimes(1);
    c.stop();
  });

  it('a message from THIS window itself (the top frame is its own parent) is ignored, never a permanent whole-frame mask', () => {
    const { c, send, win } = setup({});
    win.parent = win; // a real top window: window.parent === window
    send(win, [A]);
    expect(c.snapshot()).toEqual([]);
  });

  it('a closing unplaced child lifts the whole-frame mask on the PUSH path too (the gate sees it)', () => {
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    const win: Record<string, unknown> = {
      parent: { postMessage: vi.fn() },
      addEventListener: (t: string, l: (e: unknown) => void) => {
        (listeners.get(t) ?? listeners.set(t, new Set()).get(t))?.add(l);
      },
      removeEventListener: () => undefined,
    };
    let mutate: () => void = () => undefined;
    class MO {
      constructor(cb: () => void) {
        mutate = cb;
      }
      observe = vi.fn();
      disconnect = vi.fn();
    }
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: {
        ...root([]),
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        body: {},
      } as never,
      window: win as never,
      isTopFrame: true,
      onCompose,
      mutationObserver: MO as never,
      shadow: fakeShadow([]),
    });
    c.start();
    const child = { parent: win, closed: false };
    for (const l of [...(listeners.get('message') ?? [])]) {
      l({ data: { __bugsee_secure_bubble: 1, areas: [A] }, source: child });
    }
    mutate(); // baseline
    expect(onCompose).toHaveBeenLastCalledWith([FAIL_CLOSED_AREA]);
    onCompose.mockClear();
    child.closed = true;
    mutate();
    expect(onCompose).toHaveBeenCalledTimes(1);
    expect(onCompose).toHaveBeenLastCalledWith([]);
    c.stop();
  });

  it('places a child through an <object> element too (it holds a framed window)', () => {
    const child = {};
    const { c, send } = setup({ doc: [frameEl('object', child, 30, 40)] });
    send(child, [A]);
    expect(c.snapshot()).toEqual([placed(30, 40)]);
  });

  it('queries no frame elements at all while no child has bubbled (the common page)', () => {
    const q = vi.fn(() => [] as never);
    const win: Record<string, unknown> = {
      parent: { postMessage: vi.fn() },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    const c = createObscuringComposer({
      document: {
        querySelectorAll: q,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        body: {},
      } as never,
      window: win as never,
      isTopFrame: true,
      shadow: fakeShadow([]),
    });
    c.start();
    q.mockClear();
    c.snapshot();
    c.refresh();
    const asked = (q.mock.calls as unknown as string[][]).map((x) => x[0]);
    expect(asked.some((sel) => ['iframe', 'frame', 'object'].includes(sel as string))).toBe(false);
  });

  it('a source-less message never matches an <object> that has no window (contentWindow null)', () => {
    const { c, send } = setup({ doc: [frameEl('object', null, 100, 100)] });
    send(null, [A]);
    send(undefined, [A]);
    expect(c.snapshot()).toEqual([]);
  });

  it('a window with no frame element is placed once its element is found; if the element is lost while the window is open the frame is masked whole, and that ends with the window', () => {
    const els: FakeFrame[] = [];
    const { c, send, win } = setup({ doc: els });
    const child = { parent: win, closed: false };
    send(child, [A]);
    els.push(frameEl('iframe', child, 0, 0)); // found: an ordinary child
    expect(c.snapshot()).toEqual([placed(0, 0)]);
    els.length = 0; // lost while its window is still open (a state-preserving move): masked whole, never dropped
    expect(c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
    child.closed = true; // and it goes with the window
    expect(c.snapshot()).toEqual([]);
  });
});

describe('an unplaced direct child keeps the keyboard signal (#768, over-mask never under-mask)', () => {
  const FOCUSED: SecureArea = { ...A, focused: true };
  const WHOLE_FOCUSED = { ...FAIL_CLOSED_AREA, type: 'text', focused: true };

  it('a focused area in an unplaced child: the whole-frame rect is `text` + focused', () => {
    const { c, send, win } = setup({});
    send({ parent: win }, [FOCUSED]);
    expect(c.snapshot()).toEqual([WHOLE_FOCUSED]);
  });

  it('an unplaced child with no focused area stays plain `hidden`', () => {
    const { c, send, win } = setup({});
    send({ parent: win }, [A]);
    expect(c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
  });

  it('an unplaced over-cap child was never read: its focus is CLAIMED', () => {
    const { c, send, win } = setup({});
    send(
      { parent: win },
      Array.from({ length: 1025 }, () => A),
    );
    expect(c.snapshot()).toEqual([WHOLE_FOCUSED]);
  });

  it('placed children keep their own flags next to the focused whole-frame rect', () => {
    const ok = {};
    const { c, send, win } = setup({ doc: [frameEl('iframe', ok, 10, 20)] });
    send(ok, [A]);
    send({ parent: win }, [FOCUSED]);
    expect(c.snapshot()).toEqual([placed(10, 20), WHOLE_FOCUSED]);
  });

  // The cap is on areas, whoever they come from, and what cannot collapse is this frame's own fields and one-area children. Most of
  // the bulk here is own fields (`.bugsee-hide` elements): a child costs a frame lookup, so thousands of them are quadratic (18 s a
  // case on the CI runner). `CHILDREN` of them are enough to show that every child is composed, and past 1,024. Each bubble composes
  // a push of its own too: while they arrive the frame list cannot be read, so each of those composes ends at once.
  const CHILDREN = 1100;
  const full = (extra: SecureArea[], areas = 4096) => {
    const els = Array.from({ length: areas - 1 - CHILDREN }, (_, i) =>
      frameEl('.bugsee-hide', undefined, i, 0),
    );
    const { c, send, win } = setup({ doc: els });
    els.filter = () => {
      throw new Error('not yet');
    };
    const children = Array.from({ length: CHILDREN }, () => ({ parent: win }));
    for (const child of children) {
      send(child, [A]);
    }
    send({ parent: win }, extra); // never placed
    els.filter = Array.prototype.filter;
    children.forEach((child, i) => {
      els.push(frameEl('iframe', child, i, 0));
    });
    return c;
  };

  it('exactly at the cap (own fields, one-area children and the whole-frame rect = 4096) the list is kept, every child in it', () => {
    const out = full([A]).snapshot();
    expect(out).toHaveLength(4096);
    expect(out.at(-1)).toEqual(FAIL_CLOSED_AREA);
    expect(out.at(-2)).toEqual(placed(CHILDREN - 1, 0));
  });

  it('the total-cap fallback keeps it too (one over the cap, a focused unplaced child)', () => {
    expect(full([FOCUSED], 4097).snapshot()).toEqual([WHOLE_FOCUSED]);
  });

  it('the whole-frame rect counts toward the cap (one over the cap, a plain unplaced child -> one rect)', () => {
    expect(full([A], 4097).snapshot()).toEqual([FAIL_CLOSED_AREA]);
  });
});

describe('a frame scan that throws (a hostile or broken shadow root) cannot lose a direct child (#779 review)', () => {
  // throws ONLY for the frame lookup, so the own-area scan works and nothing else fails closed on its behalf
  let rootQueries = 0;
  const throwingRoot = {
    querySelectorAll: (sel: string) => {
      if (['iframe', 'frame', 'object'].includes(sel)) {
        rootQueries++;
        throw new Error('scan failed');
      }
      return [];
    },
  };
  const setupThrowing = () => {
    const onError = vi.fn();
    const listeners = new Set<(e: unknown) => void>();
    const win: Record<string, unknown> = {
      parent: { postMessage: vi.fn() },
      addEventListener: (t: string, l: (e: unknown) => void) => {
        if (t === 'message') listeners.add(l);
      },
      removeEventListener: () => undefined,
    };
    const onCompose = vi.fn();
    const c = createObscuringComposer({
      document: {
        ...root([]),
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        body: {},
      } as never,
      window: win as never,
      isTopFrame: true,
      onCompose,
      onError,
      shadow: fakeShadow([throwingRoot]),
    });
    c.start();
    const send = (source: unknown) => {
      for (const l of listeners) l({ data: { __bugsee_secure_bubble: 1, areas: [A] }, source });
    };
    return { c, send, win, onError, onCompose };
  };

  it('a DIRECT child is kept (not lost) and the frame masks WHOLE, with the failure reported', () => {
    const { c, send, win, onError } = setupThrowing();
    expect(c.snapshot()).toEqual([]); // nothing registered yet, so nothing to mask
    expect(() => send({ parent: win })).not.toThrow();
    expect(onError).toHaveBeenCalled();
    expect(c.snapshot()).toEqual([FAIL_CLOSED_AREA]); // the child was kept: without it this stays []
  });

  it('a foreign window costs at most ONE (failing) lookup scan, then no scan at all, and never publishes', () => {
    const { send, win, onError, onCompose } = setupThrowing();
    send({ parent: win }); // a real direct child is stored first, so a scan is no longer short-circuited by an empty child map
    onCompose.mockClear();
    rootQueries = 0;
    send({ parent: {} }); // the cache is dirty: this lookup may scan (and fail, reported)
    expect(rootQueries).toBeLessThanOrEqual(1); // one failing scan stops at the throwing root's first query
    onError.mockClear();
    rootQueries = 0;
    for (let i = 0; i < 20; i++) send({ parent: {} });
    expect(rootQueries).toBe(0); // the failure does not become a scan per message
    expect(onError).not.toHaveBeenCalled();
    expect(onCompose).not.toHaveBeenCalled();
  });
});
