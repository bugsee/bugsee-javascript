import { describe, expect, it, vi } from 'vitest';
import {
  createObscuringComposer,
  MAX_CHILD_AREAS,
  MAX_COMPOSED_AREAS,
  MAX_SNAPSHOT_CHARS,
} from './obscuring-composer';
import { FAIL_CLOSED_AREA, SECURE_INPUT_SELECTOR } from './obscuring-source';
import type { SecureArea } from './protocol';

// #767: a hostile or buggy sub-frame must not be able to push the composed snapshot past the native limits
// (Android and iOS: 4,096 areas; 1,048,576 chars for the evaluateJavascript result AS RECEIVED, i.e. the
// JSON-escaped string). Over a cap, the offender collapses to its own iframe rect; the total fails closed.

const iframeEl = (contentWindow: unknown, top: number, left: number) => ({
  contentWindow,
  getBoundingClientRect: () => ({ top, left, bottom: top + 100, right: left + 100 }),
});
function fakeDoc(bySelector: Record<string, unknown[]> = {}) {
  return {
    querySelectorAll: (sel: string) => (bySelector[sel] ?? []) as never,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    body: {},
  };
}
// Real frame windows have `parent === the embedding window`; fake child windows are created before
// their embedding window, so they are adopted by the next fakeWin() (which becomes their parent).
let pendingChildren: { parent?: unknown }[] = [];
const childWindow = () => {
  const w: { parent?: unknown } = {};
  pendingChildren.push(w);
  return w;
};
function fakeWin(scroll: { scrollX?: number; scrollY?: number } = {}) {
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const self = {
    ...scroll,
    parent: { postMessage: vi.fn() },
    addEventListener: (type: string, l: (e: unknown) => void) => {
      (listeners.get(type) ?? listeners.set(type, new Set()).get(type))?.add(l);
    },
    removeEventListener: (type: string, l: (e: unknown) => void) => listeners.get(type)?.delete(l),
    fire: (type: string, e?: unknown) => {
      for (const l of [...(listeners.get(type) ?? [])]) l(e);
    },
  };
  for (const w of pendingChildren) w.parent = self;
  pendingChildren = [];
  return self;
}
// placed child areas are clipped to the (100 x 100) frame (#793), so a fixture index wraps to stay inside it
const area = (i: number): SecureArea => ({
  type: 'text',
  top: i % 50,
  left: i % 50,
  bottom: (i % 50) + 1,
  right: (i % 50) + 1,
});
const many = (n: number): SecureArea[] => Array.from({ length: n }, (_, i) => area(i));
const bubble = (areas: unknown[]) => ({ __bugsee_secure_bubble: 1, areas });

function topWith(children: number, own: unknown[] = [], at0 = false) {
  const wins = Array.from({ length: children }, () => childWindow());
  const doc = fakeDoc({
    iframe: wins.map((w, i) => iframeEl(w, at0 ? 0 : 10 * (i + 1), at0 ? 0 : 20 * (i + 1))),
    [SECURE_INPUT_SELECTOR]: own,
  });
  const win = fakeWin();
  const c = createObscuringComposer({ document: doc, window: win, isTopFrame: true });
  c.start();
  const send = (i: number, areas: unknown[]) =>
    win.fire('message', { data: bubble(areas), source: wins[i] });
  return { c, send };
}

describe('the published limits', () => {
  it('are the Android / iOS native limits', () => {
    expect(MAX_COMPOSED_AREAS).toBe(4096);
    expect(MAX_SNAPSHOT_CHARS).toBe(1_048_576);
    expect(MAX_CHILD_AREAS).toBe(1024);
  });
});

describe('a child frame over the per-child cap', () => {
  it('keeps a child exactly AT the cap, in full', () => {
    const { c, send } = topWith(1);
    send(0, many(MAX_CHILD_AREAS));
    const snap = c.snapshot();
    expect(snap).toHaveLength(MAX_CHILD_AREAS);
    expect(snap[0]).toEqual({ type: 'text', top: 10, left: 20, bottom: 11, right: 21 });
  });

  it('collapses a child at cap + 1 to its OWN iframe rect, not its areas; the child was never read, so the rect claims the focus (over-masks the keyboard signal, never under-masks)', () => {
    const { c, send } = topWith(1);
    send(0, many(MAX_CHILD_AREAS + 1));
    expect(c.snapshot()).toEqual([
      { type: 'text', top: 10, left: 20, bottom: 110, right: 120, focused: true },
    ]);
  });

  it('collapses without reading the oversize array (malformed entries included)', () => {
    const { c, send } = topWith(1);
    const hostile = new Array(MAX_CHILD_AREAS + 1);
    Object.defineProperty(hostile, 0, {
      get() {
        throw new Error('the oversize array must not be read');
      },
    });
    send(0, hostile);
    expect(c.snapshot()).toHaveLength(1);
  });

  it('one hostile child does not degrade its well-behaved sibling or the parent own areas', () => {
    const { c, send } = topWith(2, [
      { getBoundingClientRect: () => ({ top: 1, left: 2, bottom: 3, right: 4 }) },
    ]);
    send(0, many(MAX_CHILD_AREAS + 5));
    send(1, [area(7)]);
    expect(c.snapshot()).toEqual([
      { type: 'text', top: 1, left: 2, bottom: 3, right: 4 },
      { type: 'text', top: 10, left: 20, bottom: 110, right: 120, focused: true },
      { type: 'text', top: 27, left: 47, bottom: 28, right: 48 },
    ]);
  });

  it('re-maps the collapsed rect with the iframe FRESH position', () => {
    const w = childWindow();
    let top = 10;
    const doc = fakeDoc({
      iframe: [
        {
          contentWindow: w,
          getBoundingClientRect: () => ({ top, left: 0, bottom: top + 5, right: 5 }),
        },
      ],
    });
    const win = fakeWin();
    const c = createObscuringComposer({ document: doc, window: win, isTopFrame: true });
    c.start();
    win.fire('message', { data: bubble(many(MAX_CHILD_AREAS + 1)), source: w });
    top = 50;
    expect(c.snapshot()).toEqual([
      { type: 'text', top: 50, left: 0, bottom: 55, right: 5, focused: true },
    ]);
  });

  it('a later well-formed bubble from the same child replaces the collapse', () => {
    const { c, send } = topWith(1);
    send(0, many(MAX_CHILD_AREAS + 1));
    send(0, [area(1)]);
    expect(c.snapshot()).toEqual([{ type: 'text', top: 11, left: 21, bottom: 12, right: 22 }]);
  });
});

describe('the composed total', () => {
  it('many children: the largest are collapsed until the total fits the cap', () => {
    const { c, send } = topWith(5);
    for (let i = 0; i < 5; i++) send(i, many(MAX_CHILD_AREAS));
    const snap = c.snapshot();
    expect(snap.length).toBeLessThanOrEqual(MAX_COMPOSED_AREAS);
    // 5 x 1024 = 5120 > 4096: two collapse (3 x 1024 + 2 = 3074 fits; one collapse alone gives 4097)
    expect(snap).toHaveLength(3 * MAX_CHILD_AREAS + 2);
    expect(snap.filter((a) => a.type === 'hidden')).toHaveLength(2);
  });

  it('collapses the LARGEST child first, leaving a small well-behaved one intact', () => {
    const { c, send } = topWith(5);
    for (let i = 0; i < 4; i++) send(i, many(MAX_CHILD_AREAS));
    send(4, many(100));
    const snap = c.snapshot();
    // 4196 > 4096: one 1024-area child collapses (-> 3173), the 100-area one is untouched
    expect(snap.filter((a) => a.type === 'hidden')).toHaveLength(1);
    expect(snap).toHaveLength(3 * MAX_CHILD_AREAS + 1 + 100);
  });

  it('counts an already-collapsed child as ONE area toward the total', () => {
    const { c, send } = topWith(5);
    for (let i = 0; i < 4; i++) send(i, many(MAX_CHILD_AREAS)); // 4096: exactly full
    send(4, many(MAX_CHILD_AREAS + 1)); // collapsed: its iframe rect is a 4097th area
    const snap = c.snapshot();
    expect(snap.length).toBeLessThanOrEqual(MAX_COMPOSED_AREAS);
    expect(snap).toHaveLength(3 * MAX_CHILD_AREAS + 2);
  });

  it('stops collapsing as soon as the total fits (no extra child is collapsed)', () => {
    const { c, send } = topWith(5);
    for (let i = 0; i < 4; i++) send(i, many(MAX_CHILD_AREAS));
    send(4, many(MAX_CHILD_AREAS - 1)); // 5119: one collapse (-1023) lands exactly on 4096
    const snap = c.snapshot();
    expect(snap).toHaveLength(MAX_COMPOSED_AREAS);
    expect(snap.filter((a) => a.type === 'hidden')).toHaveLength(1);
  });

  it('a total-cap collapse keeps the child focused flag when it held the focused field, and none when it did not', () => {
    const { c, send } = topWith(5);
    const kids = [
      many(MAX_CHILD_AREAS),
      many(MAX_CHILD_AREAS),
      many(MAX_CHILD_AREAS),
      many(MAX_CHILD_AREAS),
      many(MAX_CHILD_AREAS),
    ];
    kids[0] = (kids[0] as SecureArea[]).map((a, i) =>
      i === 3 ? { ...a, focused: true as const } : a,
    );
    for (let i = 0; i < 5; i++) send(i, kids[i] as SecureArea[]);
    const snap = c.snapshot();
    const rects = snap.filter((a) => a.bottom - a.top === 100); // the collapsed iframe rects (100 px tall)
    expect(rects).toHaveLength(2);
    // the largest-first, first-on-tie order collapses children 0 and 1; only child 0 held the focus
    expect(rects[0]).toMatchObject({ type: 'text', focused: true, top: 10 });
    expect(rects[1]).toEqual({ type: 'hidden', top: 20, left: 40, bottom: 120, right: 140 });
    expect(snap.filter((a) => a.focused === true)).toHaveLength(1);
  });

  it('exactly at the cap is kept', () => {
    const { c, send } = topWith(4);
    for (let i = 0; i < 4; i++) send(i, many(MAX_CHILD_AREAS));
    expect(c.snapshot()).toHaveLength(MAX_COMPOSED_AREAS);
  });

  it('own areas over the cap fail the whole frame closed', () => {
    const els = Array.from({ length: MAX_COMPOSED_AREAS + 1 }, () => ({
      getBoundingClientRect: () => ({ top: 0, left: 0, bottom: 1, right: 1 }),
    }));
    const { c } = topWith(0, els);
    expect(c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
  });

  it.each([
    'top',
    'left',
    'bottom',
    'right',
  ] as const)('a non-finite %s (a huge child coordinate + a huge iframe offset) fails closed, never ships null', (field) => {
    const w = childWindow();
    const rect = { top: 0, left: 0, bottom: 0, right: 0 };
    // the offset applied by compose is floor(rect.left) / floor(rect.top): left and top overflow through it, bottom
    // and right through the child's own huge coordinate plus the same offset
    const doc = fakeDoc({
      iframe: [
        {
          contentWindow: w,
          getBoundingClientRect: () => ({
            ...rect,
            top: 1.7e308,
            left: 1.7e308,
            bottom: 0,
            right: 0,
          }),
        },
      ],
    });
    const win = fakeWin();
    const c = createObscuringComposer({ document: doc, window: win, isTopFrame: true });
    c.start();
    const bad = { type: 'text', top: 0, left: 0, bottom: 0, right: 0 } as Record<string, unknown>;
    bad[field] = 1.7e308;
    win.fire('message', { data: bubble([bad]), source: w });
    expect(c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
  });

  it('the push path (emit) is bounded the same way', () => {
    const w = childWindow();
    const onCompose = vi.fn();
    const doc = fakeDoc({ iframe: [iframeEl(w, 0, 0)] });
    const win = fakeWin();
    const c = createObscuringComposer({ document: doc, window: win, isTopFrame: true, onCompose });
    c.start();
    win.fire('message', { data: bubble(many(MAX_CHILD_AREAS + 1)), source: w });
    expect(onCompose).toHaveBeenLastCalledWith([
      { type: 'text', top: 0, left: 0, bottom: 100, right: 100, focused: true },
    ]);
  });

  it('the top-frame PUSH fails closed on a non-finite coordinate too', () => {
    const w = childWindow();
    const onCompose = vi.fn();
    const doc = fakeDoc({
      iframe: [
        {
          contentWindow: w,
          getBoundingClientRect: () => ({ top: 1.7e308, left: 0, bottom: 0, right: 0 }),
        },
      ],
    });
    const win = fakeWin();
    const c = createObscuringComposer({ document: doc, window: win, isTopFrame: true, onCompose });
    c.start();
    win.fire('message', {
      data: bubble([
        { type: 'text', top: 1.7e308, left: 1.7e308, bottom: 1.7e308, right: 1.7e308 },
      ]),
      source: w,
    });
    expect(onCompose).toHaveBeenLastCalledWith([FAIL_CLOSED_AREA]);
  });

  it('a CHILD frame fails closed on a non-finite coordinate: the bubble is the whole-frame rect, not a dropped area', () => {
    const w = childWindow();
    const doc = fakeDoc({
      iframe: [
        {
          contentWindow: w,
          getBoundingClientRect: () => ({ top: 1.7e308, left: 0, bottom: 0, right: 0 }),
        },
      ],
    });
    const win = fakeWin();
    const c = createObscuringComposer({ document: doc, window: win, isTopFrame: false });
    c.start();
    win.fire('message', {
      data: bubble([
        { type: 'text', top: 1.7e308, left: 1.7e308, bottom: 1.7e308, right: 1.7e308 },
      ]),
      source: w,
    });
    const sent = win.parent.postMessage.mock.calls.at(-1)?.[0] as { areas: unknown[] };
    expect(sent.areas).toEqual([FAIL_CLOSED_AREA]);
    expect(c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
  });

  it('a CHILD frame bounds what it bubbles up too', () => {
    const w = childWindow();
    const doc = fakeDoc({ iframe: [iframeEl(w, 0, 0)] });
    const win = fakeWin();
    const c = createObscuringComposer({ document: doc, window: win, isTopFrame: false });
    c.start();
    win.fire('message', { data: bubble(many(MAX_CHILD_AREAS + 1)), source: w });
    expect(c.snapshot()).toEqual([
      { type: 'text', top: 0, left: 0, bottom: 100, right: 100, focused: true },
    ]);
    const sent = win.parent.postMessage.mock.calls.at(-1)?.[0] as { areas: unknown[] };
    expect(sent.areas).toHaveLength(1);
  });
});

describe('a frame masked whole for its transform counts as ONE area toward the total (#792)', () => {
  it('four full children plus a scaled one with 1,024 areas: only one child collapses', () => {
    const wins = Array.from({ length: 5 }, () => childWindow());
    const els = wins.map((w, i) => ({
      ...iframeEl(w, 0, 0),
      // the last frame is scaled: its layout size is twice the bounding size
      ...(i === 4 ? { offsetWidth: 200, offsetHeight: 200 } : {}),
    }));
    const doc = fakeDoc({ iframe: els });
    const win = fakeWin();
    const c = createObscuringComposer({ document: doc, window: win, isTopFrame: true });
    c.start();
    for (let i = 0; i < 5; i++) {
      win.fire('message', { data: bubble(many(MAX_CHILD_AREAS)), source: wins[i] });
    }
    // 4 x 1,024 + 1 (the scaled frame, whole) = 4,097 > 4,096: the first child collapses to its rect (1,023 fewer), nothing else does
    expect(c.snapshot()).toHaveLength(4 * MAX_CHILD_AREAS + 1 - (MAX_CHILD_AREAS - 1));
  });
});

describe('worst-case composed size stays under the native 1 MiB, after JSON escaping', () => {
  // The largest legal area: a focused `text` area (the longest keys + flag) with the longest finite doubles
  // (25 chars). `__bugsee_bridge.snapshot()` returns JSONStringify(areas); native receives THAT string
  // JSON-escaped (every `"` becomes `\"`), so the measure is JSON.stringify of the stringified snapshot.
  const WORST = -0.0000012345678901234567;
  it('a full composed snapshot of worst-case areas is under 1 MiB as received, and at the area cap', () => {
    // Placed CHILD areas round to whole pixels (#783), so the worst case is the page's OWN areas, which keep their doubles.
    const els = Array.from({ length: MAX_COMPOSED_AREAS }, () => ({
      type: 'text',
      getBoundingClientRect: () => ({
        top: WORST,
        left: WORST,
        bottom: WORST,
        right: WORST,
        width: 1,
        height: 1,
      }),
      getRootNode: () => doc,
      matches: () => true,
      tagName: 'INPUT',
      isConnected: true,
    }));
    const doc: { activeElement: unknown } & Record<string, unknown> = {
      querySelectorAll: (sel: string) => (sel === SECURE_INPUT_SELECTOR ? els : []),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      body: {},
      activeElement: els[0],
    };
    const win = {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      scrollX: 0,
      scrollY: 0,
    };
    const c = createObscuringComposer({
      document: doc as never,
      window: win as never,
      isTopFrame: true,
      onCompose: () => undefined,
    });
    const snap = c.snapshot();
    expect(snap).toHaveLength(MAX_COMPOSED_AREAS);
    // sanity: the fixture really is worst-case (25-char doubles kept unrounded, focused flag on the active one)
    expect(JSON.stringify(snap[0])).toContain('"focused":true');
    expect(String(WORST)).toHaveLength(25);
    expect(snap.some((a) => a.top === WORST)).toBe(true);
    const received = JSON.stringify(JSON.stringify(snap)).length;
    expect(received).toBeLessThan(MAX_SNAPSHOT_CHARS);
    expect(received).toBe(663_572); // 4096 own areas, one focused: 4095 x 162 + 178 + commas + quotes
  });
});

describe('the layout signature and the whole-frame fallback keep the freshness and keyboard signals', () => {
  it.each([
    'right',
    'bottom',
  ] as const)('growing a collapsed child iframe IN PLACE (same left/top), by a FRACTION of a pixel in %s, posts a fresh set', (edge) => {
    const w = childWindow();
    const rect = { top: 10, left: 20, bottom: 110, right: 120 };
    const doc = fakeDoc({
      iframe: [
        {
          contentWindow: w,
          getBoundingClientRect: () => ({ ...rect }),
        },
      ],
    });
    const win = fakeWin();
    const onCompose = vi.fn();
    let mutate: () => void = () => undefined;
    class MO {
      constructor(cb: () => void) {
        mutate = cb;
      }
      observe = vi.fn();
      disconnect = vi.fn();
    }
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose,
      mutationObserver: MO as never,
    });
    c.start();
    win.fire('message', { data: bubble(many(MAX_CHILD_AREAS + 1)), source: w });
    mutate(); // the freshness gate takes its baseline
    onCompose.mockClear();
    rect[edge] += 0.9; // the iframe grows by under a pixel; neither its left nor its top moved
    mutate();
    expect(onCompose).toHaveBeenCalledTimes(1);
    expect(onCompose.mock.calls[0]?.[0]?.[0]).toMatchObject({ [edge]: rect[edge] });
  });

  it.each([
    'left',
    'top',
  ] as const)('moving a collapsed child iframe by a FRACTION of a pixel in %s (same integer) posts a fresh set', (edge) => {
    const w = childWindow();
    const rect = { top: 10.7, left: 20.7, bottom: 110.7, right: 120.7 };
    const doc = fakeDoc({
      iframe: [{ contentWindow: w, getBoundingClientRect: () => ({ ...rect }) }],
    });
    const win = fakeWin();
    const onCompose = vi.fn();
    let mutate: () => void = () => undefined;
    class MO {
      constructor(cb: () => void) {
        mutate = cb;
      }
      observe = vi.fn();
      disconnect = vi.fn();
    }
    const c = createObscuringComposer({
      document: doc,
      window: win,
      isTopFrame: true,
      onCompose,
      mutationObserver: MO as never,
    });
    c.start();
    win.fire('message', { data: bubble(many(MAX_CHILD_AREAS + 1)), source: w });
    mutate(); // baseline
    onCompose.mockClear();
    rect[edge] -= 0.6; // 20.7 -> 20.1 / 10.7 -> 10.1: the same floor
    mutate();
    expect(onCompose).toHaveBeenCalledTimes(1);
    expect(onCompose.mock.calls[0]?.[0]?.[0]).toMatchObject({ [edge]: rect[edge] });
  });

  it('a non-finite coordinate keeps the keyboard signal when an input area held the focus', () => {
    const w = childWindow();
    const field = { getBoundingClientRect: () => ({ top: 0, left: 0, bottom: 1, right: 1 }) };
    const doc = {
      ...fakeDoc({
        [SECURE_INPUT_SELECTOR]: [field],
        iframe: [
          {
            contentWindow: w,
            getBoundingClientRect: () => ({ top: Number.NaN, left: 0, bottom: 0, right: 0 }),
          },
        ],
      }),
      activeElement: field,
    };
    const win = fakeWin();
    const c = createObscuringComposer({ document: doc as never, window: win, isTopFrame: true });
    c.start();
    win.fire('message', { data: bubble(many(MAX_CHILD_AREAS + 1)), source: w });
    expect(c.snapshot()).toEqual([{ ...FAIL_CLOSED_AREA, type: 'text', focused: true }]);
  });

  it('a non-finite coordinate keeps the keyboard signal when the ONLY focused area is in the middle of the list', () => {
    const w = childWindow();
    const doc = fakeDoc({
      iframe: [
        {
          contentWindow: w,
          getBoundingClientRect: () => ({ top: Number.NaN, left: 0, bottom: 0, right: 0 }),
        },
      ],
    });
    const win = fakeWin();
    const c = createObscuringComposer({ document: doc, window: win, isTopFrame: true });
    c.start();
    win.fire('message', {
      data: bubble([area(1), { ...area(2), focused: true }, area(3)]),
      source: w,
    });
    expect(c.snapshot()).toEqual([{ ...FAIL_CLOSED_AREA, type: 'text', focused: true }]);
  });

  const fullOwn = () =>
    Array.from({ length: MAX_COMPOSED_AREAS }, () => ({
      getBoundingClientRect: () => ({ top: 0, left: 0, bottom: 1, right: 1 }),
    }));

  it('the whole-frame fallback carries focused:true when a child area held the focus', () => {
    const { c, send } = topWith(1, fullOwn());
    send(0, [{ ...area(1), focused: true }]);
    expect(c.snapshot()).toEqual([{ ...FAIL_CLOSED_AREA, type: 'text', focused: true }]);
  });

  it('the whole-frame fallback carries focused:true when a collapsed (never read) child claimed it', () => {
    const { c, send } = topWith(1, fullOwn());
    send(0, many(MAX_CHILD_AREAS + 1));
    expect(c.snapshot()).toEqual([{ ...FAIL_CLOSED_AREA, type: 'text', focused: true }]);
  });

  it('the whole-frame fallback carries focused:true when one of the page own areas held the focus', () => {
    const els = [...fullOwn(), ...fullOwn().slice(0, 1)]; // 4097 own areas: over the cap
    const doc = { ...fakeDoc({ [SECURE_INPUT_SELECTOR]: els }), activeElement: els[0] };
    const c = createObscuringComposer({
      document: doc as never,
      window: fakeWin(),
      isTopFrame: true,
    });
    expect(c.snapshot()).toEqual([{ ...FAIL_CLOSED_AREA, type: 'text', focused: true }]);
  });

  it('a 2-area child under pressure still collapses to its rect (not the whole frame)', () => {
    const own = fullOwn().slice(0, MAX_COMPOSED_AREAS - 1); // 4095 own areas
    const { c, send } = topWith(1, own);
    send(0, [area(1), area(2)]); // 4097 in all: the only collapsible child has exactly 2 areas
    const snap = c.snapshot();
    expect(snap).toHaveLength(MAX_COMPOSED_AREAS);
    expect(snap.at(-1)).toEqual({ type: 'hidden', top: 10, left: 20, bottom: 110, right: 120 });
  });

  it('the whole-frame fallback stays plain `hidden` when no focus is known or claimed', () => {
    const { c, send } = topWith(1, fullOwn());
    send(0, [area(1)]);
    expect(c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
  });
});
